from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker, declarative_base
from contextlib import contextmanager
import os
import logging
import threading
logger = logging.getLogger(__name__)


Base = declarative_base()

_engines = {}
_sessions = {}
# v1.9.13: protege la creación de motores (ver get_engine).
_engines_lock = threading.RLock()

def get_db_url(provider: str, env: str) -> str:
    """Retorna la URL de conexión de SQLite según proveedor y entorno.
    
    Estructura de carpetas:
      db/system_config_global.db          ← archivo maestro, siempre en raíz
      db/{provider}/{env}.db              ← colas operativas por AVL
    """
    if provider == "system_config":
        os.makedirs("./db", exist_ok=True)
        return "sqlite:///./db/system_config_global.db"
    os.makedirs(f"./db/{provider}", exist_ok=True)
    return f"sqlite:///./db/{provider}/{env}.db"

def check_and_migrate_db():
    """Ejecuta una migración automática para agregar campos que falten en sqlite."""
    import sqlite3
    db_path = "./db/system_config_global.db"
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.cursor()
        
        # 1. Migración para provider_config
        cursor.execute("PRAGMA table_info(provider_config)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns:
            if "run_interval_sec" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN run_interval_sec INTEGER DEFAULT 5")
                conn.commit()

            # Corrección del tipo de Schmitz. Tiene endpoint e ingesta propios
            # (/Json/Data con mapper dedicado), así que es PUSH por definición:
            # el Hub nunca sale a consultarlo.
            #
            # Quedó registrado como "pull" —el valor por defecto de la columna—
            # y eso arrastraba tres efectos: se lanzaban tareas de sondeo que no
            # tienen a dónde ir, la columna de API key aparecía como "N/A (Es
            # PULL)" impidiendo configurar la clave, y el anti-repetición
            # quedaba activo cuando para PUSH corresponde apagado.
            try:
                cursor.execute("""
                    UPDATE provider_config
                       SET provider_type = 'push',
                           enable_state_dedup = 0
                     WHERE lower(provider_name) = 'schmitz'
                       AND (provider_type IS NULL OR lower(provider_type) != 'push')
                """)
                if cursor.rowcount:
                    conn.commit()
                    logger.info(
                        f"Migración: {cursor.rowcount} configuración(es) de Schmitz "
                        f"reclasificadas como PUSH."
                    )
            except Exception as e:
                logger.warning(f"No se pudo corregir el tipo de Schmitz: {e}")

            # Parámetros de comportamiento ante fallas de RC
            cursor.execute("PRAGMA table_info(system_settings)")
            cols_settings = [row[1] for row in cursor.fetchall()]
            if cols_settings:
                from app.models.config_models import RC_VALORES_POR_DEFECTO
                for columna, defecto in (
                    *RC_VALORES_POR_DEFECTO.items(),
                    ("retencion_horas_db", 2),
                    ("export_max_days", 7),
                ):
                    if columna not in cols_settings:
                        cursor.execute(
                            f"ALTER TABLE system_settings ADD COLUMN {columna} INTEGER DEFAULT {defecto}"
                        )
                        conn.commit()

            # Opciones de un módulo dedicado (los interruptores de Tive). NULL
            # por defecto: sin valor, el módulo usa los suyos. Solo agrega.
            if "module_options" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN module_options JSON")
                conn.commit()
            # v1.9.11: opción de coordenadas 0,0 por integración. NULL = enviar,
            # como hasta ahora: ninguna integración cambia al migrar.
            if "coordenadas_cero" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN coordenadas_cero TEXT")
                conn.commit()

            # Techo de peticiones por minuto configurable por proveedor desde el panel
            if "rate_limit_per_min" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN rate_limit_per_min INTEGER")
                conn.commit()
            if "queue_backend" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN queue_backend TEXT DEFAULT 'sqlite'")
                conn.commit()
            if "use_mock" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN use_mock BOOLEAN DEFAULT 1")
                conn.commit()
            if "mapping_schema" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN mapping_schema JSON DEFAULT '{}'")
                conn.commit()
            if "fetch_config" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN fetch_config TEXT DEFAULT '{}'")
                conn.commit()
            if "enrichment_config" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN enrichment_config TEXT DEFAULT '{}'")
                conn.commit()
            if "webhook_auth_config" not in columns:
                # NULL por defecto a propósito: sin valor, el webhook se
                # autentica como siempre (secreto fijo en un header). Solo
                # agrega; no toca ninguna integración existente.
                cursor.execute("ALTER TABLE provider_config ADD COLUMN webhook_auth_config JSON")
                conn.commit()
                logger.info(
                    "Migración: columna webhook_auth_config agregada en provider_config. "
                    "Las integraciones existentes quedan en modo de clave fija, como antes."
                )
            
            # Nuevas columnas Envelope Encryption
            if "rc_password_enc" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN rc_password_enc TEXT")
                conn.commit()
            if "fetch_config_enc" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN fetch_config_enc TEXT")
                conn.commit()
            if "webhook_auth_secret_enc" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN webhook_auth_secret_enc TEXT")
                conn.commit()
            if "webhook_auth_header" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN webhook_auth_header TEXT DEFAULT 'x-api-key'")
                conn.commit()

            # Migración: enable_state_dedup (Anti-State Flooding para PULL)
            if "enable_state_dedup" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN enable_state_dedup BOOLEAN DEFAULT 1")
                conn.commit()

            # Migración: provider_type (push | pull)
            if "provider_type" not in columns:
                cursor.execute("ALTER TABLE provider_config ADD COLUMN provider_type TEXT DEFAULT 'pull'")
                # Setear tipos conocidos
                cursor.execute("UPDATE provider_config SET provider_type='push' WHERE provider_name='schmitz'")
                cursor.execute("UPDATE provider_config SET provider_type='pull' WHERE provider_name='protrack'")
                # PUSH: dedup OFF por defecto (el mapper de Schmitz ya tiene dedup interno)
                # PULL: dedup ON por defecto (filtra alarmas repetidas)
                cursor.execute("UPDATE provider_config SET enable_state_dedup=0 WHERE provider_type='push'")
                cursor.execute("UPDATE provider_config SET enable_state_dedup=1 WHERE provider_type='pull'")
                conn.commit()
                logger.info("Migración: provider_type añadido. Schmitz=push (dedup off), Protrack=pull (dedup on).")
                
            # Migración: cifrar campos legacy plaintext
            cursor.execute("PRAGMA table_info(provider_config)")
            updated_columns = [row[1] for row in cursor.fetchall()]
            
            if all(col in updated_columns for col in ["rc_password_enc", "fetch_config_enc", "webhook_auth_secret_enc"]):
                from app.core.crypto import encrypt, is_encrypted
                
                rows = cursor.execute("""
                    SELECT id, rc_password, rc_password_enc, fetch_config, fetch_config_enc, provider_name, env
                    FROM provider_config
                """).fetchall()

                # v1.9.7. La columna fetch_config es JSON: al asignarle None,
                # SQLAlchemy guardaba el TEXTO 'null', no un NULL de SQL (lo
                # hacía cada guardado del panel y la importación). Esta
                # migración lo tomaba como credencial en texto plano y lo
                # cifraba ENCIMA de fetch_config_enc: el siguiente reinicio
                # dejaba a Protrack sin URL ni credenciales (auditoría, B-2).
                #   - 'null', 'none', '' y '{}' son vacío: se normalizan a NULL
                #     sin tocar la credencial cifrada.
                #   - Lo cifrado nunca se pisa: si ya hay valor en *_enc, el
                #     texto plano queda donde está y se avisa.
                def _vacio_legado(texto) -> bool:
                    return str(texto).strip().lower() in ("", "null", "none", "{}")

                migrated = 0
                cifrados = normalizados = 0
                for row_id, rc_pass, rc_enc, fetch_cfg, fetch_enc, p_name, p_env in rows:
                    updates = {}
                    if rc_pass and not is_encrypted(rc_pass):
                        if rc_enc:
                            logger.warning(
                                f"Migración de cifrado: {p_name}/{p_env} tiene contraseña de RC "
                                f"cifrada y además una en texto plano. No se pisa la cifrada; "
                                f"revisar la configuración desde el panel."
                            )
                        else:
                            updates["rc_password_enc"] = encrypt(rc_pass)
                            updates["rc_password"] = None  # borrar plaintext
                            cifrados += 1
                    if fetch_cfg is not None and _vacio_legado(fetch_cfg):
                        updates["fetch_config"] = None
                        normalizados += 1
                    elif fetch_cfg and not is_encrypted(fetch_cfg):
                        if fetch_enc:
                            logger.warning(
                                f"Migración de cifrado: {p_name}/{p_env} tiene configuración de "
                                f"extracción cifrada y además una en texto plano. No se pisa la "
                                f"cifrada; revisar la configuración desde el panel."
                            )
                        else:
                            updates["fetch_config_enc"] = encrypt(fetch_cfg)
                            updates["fetch_config"] = None
                            cifrados += 1
                    
                    if updates:
                        set_clauses = ", ".join([f"{k} = ?" for k in updates])
                        values = list(updates.values()) + [row_id]
                        cursor.execute(
                            f"UPDATE provider_config SET {set_clauses} WHERE id = ?",
                            values
                        )
                        migrated += 1
                
                if migrated:
                    logger.info(
                        f"Migración de cifrado: {cifrados} credencial(es) cifrada(s), "
                        f"{normalizados} configuración(es) vacía(s) normalizada(s) a NULL."
                    )
                    conn.commit()

                _cifrar_credenciales_de_diccionario(cursor, conn)
                    
                # Migración legacy Schmitz (.env -> DB)
                schmitz_key = os.getenv("SCHMITZ_API_KEY")
                if schmitz_key:
                    row = cursor.execute(
                        "SELECT id, webhook_auth_secret_enc FROM provider_config WHERE provider_name = 'schmitz'"
                    ).fetchone()
                    if row and not row[1]:
                        cursor.execute(
                            "UPDATE provider_config SET webhook_auth_secret_enc = ? WHERE id = ?",
                            (encrypt(schmitz_key), row[0])
                        )
                        logger.info("Schmitz: SCHMITZ_API_KEY migrada a DB cifrada.")
                        conn.commit()
                        
                # Migración: añadir enable_state_dedup a provider_config
                cursor.execute("PRAGMA table_info(provider_config)")
                columns_prov = [row[1] for row in cursor.fetchall()]
                if "enable_state_dedup" not in columns_prov:
                    cursor.execute("ALTER TABLE provider_config ADD COLUMN enable_state_dedup BOOLEAN DEFAULT 1")
                    conn.commit()
            
            cursor.execute("CREATE TABLE IF NOT EXISTS provider_dictionary (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_name TEXT, env TEXT, dict_key TEXT, dict_value TEXT)")
            cursor.execute("CREATE INDEX IF NOT EXISTS ix_provider_dictionary_provider_name ON provider_dictionary (provider_name)")
            cursor.execute("CREATE INDEX IF NOT EXISTS ix_provider_dictionary_env ON provider_dictionary (env)")
            cursor.execute("CREATE INDEX IF NOT EXISTS ix_provider_dictionary_dict_key ON provider_dictionary (dict_key)")
            conn.commit()
            
        # 2. Migración para daily_stats
        cursor.execute("PRAGMA table_info(daily_stats)")
        columns_stats = [row[1] for row in cursor.fetchall()]
        if columns_stats:
            if "avg_transmission_latency_sec" not in columns_stats:
                cursor.execute("ALTER TABLE daily_stats ADD COLUMN avg_transmission_latency_sec REAL")
                conn.commit()
            if "avg_hub_latency_sec" not in columns_stats:
                cursor.execute("ALTER TABLE daily_stats ADD COLUMN avg_hub_latency_sec REAL")
                conn.commit()
            if "avg_rc_latency_sec" not in columns_stats:
                cursor.execute("ALTER TABLE daily_stats ADD COLUMN avg_rc_latency_sec REAL")
                conn.commit()
            if "avg_push_latency_ms" not in columns_stats:
                cursor.execute("ALTER TABLE daily_stats ADD COLUMN avg_push_latency_ms REAL")
                conn.commit()
            if "recovered_count" not in columns_stats:
                # v1.9.10: recuperados con el reintento manual. 0 en las filas viejas.
                cursor.execute("ALTER TABLE daily_stats ADD COLUMN recovered_count INTEGER DEFAULT 0")
                conn.commit()
            # v1.9.11: fusiona los duplicados del mismo día y recién después
            # crea el índice único. Idempotente; informa en consola qué fusionó.
            try:
                from app.core.estadisticas_diarias import fusionar_duplicados
                fusionar_duplicados(conn)
            except Exception as e:
                logger.warning(f"Migración daily_stats: no se pudieron fusionar los duplicados "
                               f"ni crear el índice único ({e}). Se reintenta al escribir.")

        # 3. Migración para system_settings
        cursor.execute("PRAGMA table_info(system_settings)")
        columns_sys = [row[1] for row in cursor.fetchall()]
        if columns_sys:
            if "audit_retention_days" not in columns_sys:
                cursor.execute("ALTER TABLE system_settings ADD COLUMN audit_retention_days INTEGER DEFAULT 30")
                conn.commit()
            if "processed_retention_days" not in columns_sys:
                cursor.execute("ALTER TABLE system_settings ADD COLUMN processed_retention_days INTEGER DEFAULT 30")
                conn.commit()
            if "processed_logs_enabled" not in columns_sys:
                cursor.execute("ALTER TABLE system_settings ADD COLUMN processed_logs_enabled BOOLEAN DEFAULT 1")
                conn.commit()
            # v1.9.10: retención de descartes desde el panel. Sin valor (NULL)
            # rige la de siempre: la base existente no cambia de comportamiento.
            for columna in ("descartes_retencion_dias", "descartes_max_filas"):
                if columna not in columns_sys:
                    cursor.execute(f"ALTER TABLE system_settings ADD COLUMN {columna} INTEGER")
                    conn.commit()

            cursor.execute("SELECT COUNT(*) FROM system_settings")
            if cursor.fetchone()[0] == 0:
                cursor.execute("""
                    INSERT INTO system_settings 
                    (audit_retention_days, processed_retention_days, processed_logs_enabled)
                    VALUES (30, 30, 1)
                """)
                conn.commit()
    except Exception as e:
        logger.debug(f"Migración idempotente omitida o error esperado BD: {e}")

def check_and_migrate_provider_db(provider: str, env: str):
    """Ejecuta una migración automática para agregar campos faltantes en normalized_rc_events."""
    import sqlite3
    url = get_db_url(provider, env)
    db_path = url.replace("sqlite:///./", "./")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.cursor()
        cursor.execute("PRAGMA table_info(normalized_rc_events)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns:
            if "rc_latency_sec" not in columns:
                cursor.execute("ALTER TABLE normalized_rc_events ADD COLUMN rc_latency_sec REAL")
                conn.commit()
            if "retry_count" not in columns:
                cursor.execute("ALTER TABLE normalized_rc_events ADD COLUMN retry_count INTEGER DEFAULT 0")
                conn.commit()
            if "next_retry_at" not in columns:
                cursor.execute("ALTER TABLE normalized_rc_events ADD COLUMN next_retry_at DATETIME")
                conn.commit()
            if "velocidad_detalle" not in columns:
                # v1.9.10: detalle de la velocidad estimada de Tive. NULL en las
                # filas existentes y en todo proveedor que no la estime.
                cursor.execute("ALTER TABLE normalized_rc_events ADD COLUMN velocidad_detalle TEXT")
                conn.commit()
            if "rc_payload" not in columns:
                # v1.9.11: lo entregado a zeep al enviar. Solo agrega: las filas
                # existentes quedan en NULL ("evento anterior a v1.9.11").
                cursor.execute("ALTER TABLE normalized_rc_events ADD COLUMN rc_payload TEXT")
                conn.commit()
            if "posicion_origen" not in columns:
                # v1.9.13: de dónde salió la posición de un sello que tomó la de
                # su tracker. Solo agrega: las filas existentes quedan en NULL, y
                # una imagen anterior ignora la columna.
                cursor.execute("ALTER TABLE normalized_rc_events ADD COLUMN posicion_origen TEXT")
                conn.commit()
            if "ingest_id" not in columns:
                # Sin backfill: las filas viejas quedan en NULL y SQLite admite
                # múltiples NULL en un índice único. Ver db_models.py.
                cursor.execute("ALTER TABLE normalized_rc_events ADD COLUMN ingest_id TEXT")
                conn.commit()
                logger.info(
                    f"Migración: columna ingest_id agregada en {provider}/{env}. "
                    f"Las filas existentes quedan sin identificador, que es lo esperado."
                )
            
            # Crear índices optimizados para selección rápida de lotes y búsquedas
            cursor.execute("CREATE INDEX IF NOT EXISTS idx_pending_retry ON normalized_rc_events(status, next_retry_at, id)")
            cursor.execute("CREATE INDEX IF NOT EXISTS idx_chassis_status ON normalized_rc_events(chassis_number, status)")
            cursor.execute("CREATE INDEX IF NOT EXISTS idx_updated_processing ON normalized_rc_events(status, updated_at)")
            # Índice ÚNICO: es la garantía de que un reintento no duplique.
            # El INSERT del reintentador usa ON CONFLICT DO NOTHING contra este
            # índice, así que reinsertar algo ya persistido no hace nada en vez
            # de crear una copia que terminaría viajando a RC.
            cursor.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_ingest_id_unico "
                "ON normalized_rc_events(ingest_id)"
            )
            conn.commit()
    except Exception as e:
        logger.warning(f"Migracion idempotente omitida: {e}")

def _cifrar_credenciales_de_diccionario(cursor, conn) -> int:
    """
    2.4 (v1.9.9): la contraseña (y el bearer token) del sincronizador de
    diccionario, de CUALQUIER integración, se guardaban en texto plano dentro
    de enrichment_config. Se cifran en su lugar, sin perderlas.

    Idempotente: lo que ya está cifrado no se toca. Sin MASTER_ENC_KEY no hay
    con qué cifrar: no se escribe nada y se avisa (el sincronizador sigue
    leyendo el valor en claro, como hasta ahora).
    """
    import json as _json
    from app.core.crypto import encrypt, get_master_key, is_encrypted
    from app.core.secretos import SECRETOS_DICCIONARIO

    filas = cursor.execute(
        "SELECT id, provider_name, env, enrichment_config FROM provider_config"
    ).fetchall()
    cifrados = 0
    for fila_id, nombre, entorno, texto in filas:
        try:
            datos = _json.loads(texto) if texto else None
        except (TypeError, ValueError):
            continue
        if not isinstance(datos, dict):
            continue
        en_claro = [c for c in SECRETOS_DICCIONARIO if datos.get(c) and not is_encrypted(datos[c])]
        if not en_claro:
            continue
        if not get_master_key():
            logger.warning(
                f"Migración de cifrado: {nombre}/{entorno} tiene credenciales del "
                f"sincronizador de diccionario en texto plano, pero no hay MASTER_ENC_KEY "
                f"para cifrarlas. Quedan como están."
            )
            continue
        for clave in en_claro:
            datos[clave] = encrypt(datos[clave])
        cursor.execute("UPDATE provider_config SET enrichment_config = ? WHERE id = ?",
                       (_json.dumps(datos, ensure_ascii=False), fila_id))
        cifrados += 1
    if cifrados:
        conn.commit()
        logger.info(f"Migración de cifrado: credenciales del diccionario cifradas en "
                    f"{cifrados} integración(es).")
    return cifrados


def get_engine(provider: str, env: str = "prod"):
    """Devuelve (y crea si no existe) el motor SQLite para el proveedor y entorno dados."""
    key = f"{provider}_{env}"

    # v1.9.13: un solo hilo crea el motor de cada base. Sin el candado, dos
    # hilos que pedían la misma base nueva a la vez corrían create_all en
    # paralelo y el segundo fallaba con "table ... already exists".
    engine = _engines.get(key)
    if engine is not None:
        return engine
    with _engines_lock:
        if key not in _engines:
            url = get_db_url(provider, env)
            engine = create_engine(url, connect_args={"check_same_thread": False})
        
            # Habilitar SQLite WAL Mode (Write-Ahead Logging) nativo por conexión
            @event.listens_for(engine, "connect")
            def set_sqlite_pragma(dbapi_connection, connection_record):
                cursor = dbapi_connection.cursor()
                # WAL mode es persistente — no necesita setearse en cada conexión.
                # Solo setear si no está ya en WAL (evita race condition bajo carga en Docker).
                try:
                    cursor.execute("PRAGMA journal_mode=WAL")
                except Exception:
                    pass  # Ya está en WAL o transient lock — ignorar
                cursor.execute("PRAGMA synchronous=NORMAL")
                # 30 segundos, no 3. SQLite en WAL admite UN SOLO escritor por
                # archivo: el consumidor del webhook insertando y el worker
                # actualizando estados compiten permanentemente. Con 3 segundos, el
                # que perdía la carrera FALLABA en vez de esperar, y en el camino
                # PUSH ese fallo descartaba el lote (ver safety_net.py).
                # Es mitigación, no solución: reduce la frecuencia del choque pero
                # no elimina la posibilidad. La red de seguridad es lo que cierra
                # el agujero.
                cursor.execute("PRAGMA busy_timeout=30000")
                cursor.close()
        
            # Asegurar que los modelos estén registrados en Base.metadata
            if provider == "system_config":
                from app.models.config_models import (ProviderConfig, DailyStat, SystemSettings, ProviderDictionary,
                                                      SeguridadDosPasos, CodigoRecuperacion)
                target_tables = [ProviderConfig.__table__, DailyStat.__table__, SystemSettings.__table__, ProviderDictionary.__table__,
                                 # v1.9.12: verificación en dos pasos (tablas nuevas, solo agregan)
                                 SeguridadDosPasos.__table__, CodigoRecuperacion.__table__]
            else:
                from app.models.db_models import NormalizedRCEvent
                target_tables = [NormalizedRCEvent.__table__]
            
            # Crear tablas
            Base.metadata.create_all(bind=engine, tables=target_tables)

            # Índice para purga y estadísticas en bases creadas antes de su
            # incorporación al modelo. CREATE INDEX IF NOT EXISTS es idempotente.
            if provider != "system_config":
                try:
                    with engine.connect() as conn:
                        conn.exec_driver_sql(
                            "CREATE INDEX IF NOT EXISTS idx_status_created "
                            "ON normalized_rc_events (status, created_at)"
                        )
                        conn.commit()
                except Exception as e:
                    logger.warning(f"No se pudo crear idx_status_created en {provider}/{env}: {e}")
        
            # Migración automática
            if provider == "system_config":
                check_and_migrate_db()
            else:
                check_and_migrate_provider_db(provider, env)
            
            fabrica = sessionmaker(autocommit=False, autoflush=False, bind=engine)
            if provider == "system_config":
                # Todo cambio de modo simulado queda en la consola, venga de donde
                # venga (v1.9.5). Ver app/core/modo_simulado.py.
                from app.core import modo_simulado
                modo_simulado.instalar(fabrica)
            # v1.9.13: el motor se publica último. Otro hilo que lo encuentre en
            # _engines (sin pasar por el candado) ya tiene su sesión lista.
            _sessions[key] = fabrica
            _engines[key] = engine
        else:
            engine = _engines[key]

    return engine

def get_session(provider: str, env: str = "prod"):
    """Devuelve una nueva sesión para la BD del proveedor/entorno."""
    key = f"{provider}_{env}"
    get_engine(provider, env)
    session = _sessions[key]()
    # Forzar el reinicio de la transacción para evitar snapshots viejos en SQLite WAL
    session.rollback()
    return session

@contextmanager
def session_context(provider: str, env: str = "prod"):
    """
    Gestiona el ciclo de vida de una sesión de base de datos de forma atómica.
    Efectúa commit() automáticamente si no hay excepciones.
    Efectúa rollback() ante cualquier excepción.
    Siempre ejecuta close() liberando la conexión.
    """
    db = get_session(provider, env)
    try:
        yield db
        db.commit()
    except Exception as e:
        logger.warning(f"Migracion idempotente omitida: {e}")
        db.rollback()
        raise
    finally:
        db.close()

# Tablas propias de una base de cola. SQLite agrega las suyas (sqlite_*).
TABLAS_DE_COLA = frozenset({"normalized_rc_events"})


def es_base_de_cola(ruta: str) -> bool:
    """
    True si el archivo es una cola de eventos hacia RC (v1.9.8).

    Una cola tiene normalized_rc_events y ninguna otra tabla propia. Mirar solo
    que exista normalized_rc_events no alcanza: hasta v1.9.7 el listado de
    almacenamiento abría toda base de db/*/ con get_session(), que crea esa
    tabla, y así la base de estado de Tive (prod_estado.db) recibió una vacía
    sin dejar de ser una base de estado.

    Se abre en solo lectura: mirar nunca crea ni modifica nada. Un archivo que
    no existe o no se puede leer no es una cola.
    """
    import sqlite3
    if not os.path.isfile(ruta):
        return False
    try:
        from pathlib import Path
        con = sqlite3.connect(Path(os.path.abspath(ruta)).as_uri() + "?mode=ro", uri=True, timeout=5)
        try:
            tablas = {
                nombre for (nombre,) in con.execute("SELECT name FROM sqlite_master WHERE type='table'")
                if not nombre.startswith("sqlite_")
            }
        finally:
            con.close()
    except sqlite3.Error:
        return False
    return tablas == TABLAS_DE_COLA


