import re
import os
import json
import logging
import secrets
from typing import List
from datetime import datetime, timezone, timedelta
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.security import HTTPBasicCredentials
from sqlalchemy import null as sql_null
from pydantic import BaseModel

from app.core.auth import verify_dashboard_auth, get_dashboard_password
from app.database import get_session
from app.models.config_models import ProviderConfig, SystemSettings, RC_VALORES_POR_DEFECTO
from app.core import config_cache
from app.core.auditor import log_admin_action
from app.core import webhook_auth
from app.core import modo_simulado
from app.core import contrato
from app.core.crypto import decrypt, cifrar_credencial, CredencialSinCifrar
from app.core.secretos import cifrar_diccionario, diccionario_para_el_panel
from app.providers import registry

logger = logging.getLogger(__name__)
router = APIRouter(tags=["Admin Config"])

# =====================================================================
# MODELOS PYDANTIC
# =====================================================================
class ConfigUpdate(BaseModel):
    id: int
    is_active: bool
    rc_user: str
    rc_password: str | None = None
    use_mock: bool
    purge_interval_min: int
    run_interval_sec: int
    queue_backend: str
    webhook_auth_secret: str | None = None
    webhook_auth_header: str | None = None
    # Esquema de autenticación del webhook entrante (ver app/core/webhook_auth.py).
    # None = no tocar lo guardado. {} o {"modo": "header"} = secreto fijo, el
    # comportamiento histórico. {"modo": "hmac", "preset": "tive"} = firma.
    webhook_auth_config: dict | None = None
    fetch_config: str | None = None
    enable_state_dedup: bool = True
    # Techo de peticiones por minuto del webhook. None = usar el límite global.
    rate_limit_per_min: int | None = None
    # Interruptores de un módulo dedicado (Tive). None = no tocar lo guardado.
    module_options: dict | None = None
    # v1.9.11: "enviar" | "filtrar" para coordenadas 0,0. None = no tocar.
    coordenadas_cero: str | None = None
    # Credenciales de la API del proveedor de un módulo dedicado (Tive):
    # {"client_id": "...", "client_secret": "..."}. None o vacío = no tocar.
    module_credentials: dict | None = None
    # Contraseña de administrador, requerida solo al ACTIVAR el modo simulado.
    # No se envía en operaciones que no lo activan.
    admin_password: str | None = None

class RetentionUpdateModel(BaseModel):
    audit_retention_days: int
    processed_retention_days: int
    # Tope de días por descarga en las exportaciones. Opcional para no romper a
    # ningún cliente que ya mande solo los dos campos anteriores.
    export_max_days: int | None = None

class ProcessedLogsToggleModel(BaseModel):
    enabled: bool

# Días mínimos de retención de crudos y procesados, y de la purga manual de
# logs: un solo valor para los dos (B-22, v1.9.9).
MINIMO_DIAS_RETENCION = 1


class PurgeLogsModel(BaseModel):
    category: str  # "crudos" | "procesados" | "ambos"
    days: int
    confirm_text: str
    admin_password: str

# =====================================================================
# ENDPOINTS DE PROVEEDORES Y MAPEOS
# =====================================================================

@router.get("/api/config/providers")
def get_providers(_: None = Depends(verify_dashboard_auth)):
    config_db = get_session("system_config", "global")
    try:
        providers = config_db.query(ProviderConfig).all()
        # modulo_dedicado: el Integration Studio no los lista. Su lógica vive en
        # app/providers/<proveedor>/ y un esquema guardado desde el Studio no
        # tendría ningún efecto, o peor, confundiría a quien lo edita.
        return [{"id": p.id, "provider_name": p.provider_name, "env": p.env,
                 "modulo_dedicado": registry.es_dedicado(p.provider_name)} for p in providers]
    finally:
        config_db.close()

@router.post("/api/config/providers")
def create_provider(payload: dict, _: None = Depends(verify_dashboard_auth)):
    provider_name = payload.get("provider_name")
    if not provider_name:
        return {"status": "error", "message": "Falta el nombre del proveedor."}
        
    config_db = get_session("system_config", "global")
    try:
        provider_name = provider_name.lower().strip()
        # Verificar si ya existe en algun entorno
        exists = config_db.query(ProviderConfig).filter(
            ProviderConfig.provider_name == provider_name
        ).first()
        
        if exists:
            return {"status": "error", "message": f"El proveedor {provider_name} ya existe."}
        
        # PUSH: dedup off por defecto (ya tienen dedup interno o no lo necesitan)
        # PULL: dedup on por defecto (filtra alarmas repetidas cada ciclo)
        p_type = payload.get("provider_type", "pull").lower()
        if p_type not in ("push", "pull"):
            p_type = "pull"
        dedup_default = (p_type == "pull")
            
        new_prod = ProviderConfig(
            provider_name=provider_name,
            env="prod",
            is_active=False,
            use_mock=True,
            queue_backend="sqlite",
            mapping_schema={},
            provider_type=p_type,
            enable_state_dedup=dedup_default
        )
        new_test = ProviderConfig(
            provider_name=provider_name,
            env="test",
            is_active=True,
            use_mock=True,
            queue_backend="sqlite",
            mapping_schema={},
            provider_type=p_type,
            enable_state_dedup=dedup_default
        )
        
        config_db.add_all([new_prod, new_test])
        config_db.commit()
        return {"status": "success", "message": "Proveedor creado exitosamente en prod y test."}
    except Exception as e:
        logger.warning(f"Excepción capturada en admin_config: {e}")
        config_db.rollback()
        return {"status": "error", "message": str(e)}
    finally:
        config_db.close()

@router.post("/api/config/{provider_name}/{env}/mapping")
def save_mapping(provider_name: str, env: str, payload: dict, _: None = Depends(verify_dashboard_auth)):
    config_db = get_session("system_config", "global")
    try:
        config = config_db.query(ProviderConfig).filter(
            ProviderConfig.provider_name.ilike(provider_name),
            ProviderConfig.env == env
        ).first()
        if not config:
            return {"status": "error", "message": "Provider not found"}
        if registry.es_dedicado(provider_name):
            return {
                "status": "error",
                "message": (f"{provider_name} es una integración dedicada: su lógica no se "
                            f"configura en el Integration Studio. Sus opciones están en la "
                            f"tabla de configuración."),
            }
            
        # Compatibilidad: si el payload tiene la llave 'mapping', extraerla, si no, asumir que todo es mapping
        if 'mapping' in payload:
            config.mapping_schema = payload.get('mapping', {})
            if 'fetch' in payload:
                config.fetch_config_enc = cifrar_credencial(json.dumps(payload.get('fetch', {})))
                config.fetch_config = sql_null()  # NULL de SQL, no el texto 'null' (v1.9.7, B-2)
        else:
            config.mapping_schema = payload
            
        config_db.commit()
        return {"status": "success"}
    except Exception as e:
        logger.warning(f"Excepción capturada en admin_config: {e}")
        config_db.rollback()
        return {"status": "error", "message": str(e)}
    finally:
        config_db.close()
        
@router.get("/api/config/{provider_name}/{env}/mapping")
def get_mapping(provider_name: str, env: str, _: None = Depends(verify_dashboard_auth)):
    config_db = get_session("system_config", "global")
    try:
        config = config_db.query(ProviderConfig).filter(
            ProviderConfig.provider_name.ilike(provider_name),
            ProviderConfig.env == env
        ).first()
        fetch_c = {}
        if config.fetch_config_enc:
            dec_str = decrypt(config.fetch_config_enc)
            if dec_str:
                try:
                    fetch_c = json.loads(dec_str)
                except Exception:
                    pass
        else:
            fetch_c = config.fetch_config or {}

        return {
            "mapping": config.mapping_schema or {},
            "fetch": fetch_c
        }
    finally:
        config_db.close()

@router.post("/api/config/{provider_name}/{env}/enrichment")
def save_enrichment(provider_name: str, env: str, payload: dict, _: None = Depends(verify_dashboard_auth)):
    config_db = get_session("system_config", "global")
    try:
        config = config_db.query(ProviderConfig).filter(
            ProviderConfig.provider_name.ilike(provider_name),
            ProviderConfig.env == env
        ).first()
        if not config:
            return {"status": "error", "message": "Provider not found"}
            
        # 2.4 (v1.9.9): contraseña y bearer token cifrados; vacío conserva el
        # que ya estaba (el panel ya no lo recibe, ver get_enrichment).
        config.enrichment_config = cifrar_diccionario(payload, anterior=config.enrichment_config)
        config_db.commit()
        return {"status": "success"}
    except Exception as e:
        logger.warning(f"Excepción capturada en admin_config: {e}")
        config_db.rollback()
        return {"status": "error", "message": str(e)}
    finally:
        config_db.close()
        
@router.get("/api/config/{provider_name}/{env}/enrichment")
def get_enrichment(provider_name: str, env: str, _: None = Depends(verify_dashboard_auth)):
    config_db = get_session("system_config", "global")
    try:
        config = config_db.query(ProviderConfig).filter(
            ProviderConfig.provider_name.ilike(provider_name),
            ProviderConfig.env == env
        ).first()
        if not config:
            return {}
        # Sin la contraseña: solo si hay una cargada (2.4, v1.9.9).
        return diccionario_para_el_panel(config.enrichment_config)
    finally:
        config_db.close()

def _opciones_de_modulo(c) -> dict:
    """Interruptores de un módulo dedicado, con su descripción para el panel."""
    modulo = registry.modulo_dedicado(c.provider_name)
    if modulo is None:
        return {"modulo_dedicado": False}
    efectivas = modulo.opciones_efectivas(getattr(c, "module_options", None))
    # v1.9.11: grupo, título, ayuda y "duplica RC" de cada interruptor, para el
    # panel "Opciones de <proveedor>" (ver app/providers/registry.py).
    detalle, grupos = registry.detalle_para_panel(modulo)
    salida = {
        "modulo_dedicado": True,
        "module_options": efectivas,
        "module_options_labels": dict(modulo.DESCRIPCION_INTERRUPTORES),
        "module_options_detalle": detalle,
        "module_options_grupos": grupos,
    }
    # v1.9.13: el texto de la marca ⚠, si el módulo lo declara.
    if getattr(modulo, "AVISO_DUPLICA_RC", None):
        salida["module_options_aviso_duplica"] = modulo.AVISO_DUPLICA_RC
    if getattr(modulo, "USA_CREDENCIALES_API", False):
        salida["module_credentials_grupo"] = getattr(modulo, "GRUPO_CREDENCIALES", None) or "API del proveedor"
        # El client_id se muestra (es un nombre, ej. "Envios Assistcargo");
        # del secreto solo se informa si está cargado. Nunca sale del servidor.
        datos = _bloque_fetch(c)
        salida["module_credentials"] = {
            "client_id": datos.get("auth_user") or None,
            "secreto_cargado": bool(datos.get("auth_pass")),
        }
    return salida


def _bloque_fetch(c) -> dict:
    """La configuración de acceso a la API del proveedor, descifrada."""
    if getattr(c, "fetch_config_enc", None):
        try:
            return json.loads(decrypt(c.fetch_config_enc) or "{}")
        except (ValueError, TypeError):
            logger.warning(f"No se pudo leer la configuración de acceso de {c.provider_name}/{c.env}.")
            return {}
    return c.fetch_config if isinstance(getattr(c, "fetch_config", None), dict) else {}


MAX_LARGO_CLIENT_ID = 200
MAX_LARGO_SECRETO = 1000


def _guardar_credenciales_de_modulo(conf, credenciales: dict) -> None:
    """
    Guarda client_id y secreto cifrados, en el mismo bloque que usa el PULL
    (fetch_config_enc), para que el respaldo YAML los trate igual: el
    client_id viaja, el secreto nunca.

    El client_id es texto libre: puede tener espacios ("Envios Assistcargo").
    No se valida como código; solo se recortan los espacios de los extremos.
    Vacío o ausente = conservar el guardado. Nada de esto se escribe en logs.
    """
    from app.providers.tive.resolutor import BASE_URL_POR_DEFECTO, TOKEN_URL_POR_DEFECTO

    modulo = registry.modulo_dedicado(conf.provider_name)
    if modulo is None or not getattr(modulo, "USA_CREDENCIALES_API", False):
        raise HTTPException(
            status_code=400,
            detail=f"{conf.provider_name}/{conf.env} no usa credenciales de API de módulo.",
        )
    client_id = credenciales.get("client_id")
    secreto = credenciales.get("client_secret")
    client_id = client_id.strip() if isinstance(client_id, str) else None
    secreto = secreto if isinstance(secreto, str) and secreto.strip() else None
    if not client_id and not secreto:
        return
    if client_id and len(client_id) > MAX_LARGO_CLIENT_ID:
        raise HTTPException(status_code=400,
                            detail=f"{conf.provider_name}/{conf.env}: el client_id es demasiado largo.")
    if secreto and len(secreto) > MAX_LARGO_SECRETO:
        raise HTTPException(status_code=400,
                            detail=f"{conf.provider_name}/{conf.env}: el secreto es demasiado largo.")

    datos = dict(_bloque_fetch(conf))
    if client_id:
        datos["auth_user"] = client_id
    if secreto:
        datos["auth_pass"] = secreto
    datos.setdefault("auth_type", "oauth2_client_credentials")
    datos.setdefault("token_url", TOKEN_URL_POR_DEFECTO)
    datos.setdefault("token_body_format", "multipart")
    datos.setdefault("url", BASE_URL_POR_DEFECTO)
    conf.fetch_config_enc = cifrar_credencial(json.dumps(datos))
    conf.fetch_config = sql_null()  # NULL de SQL, no el texto 'null' (v1.9.7, B-2)
    logger.warning(
        f"Credenciales de la API de {conf.provider_name}/{conf.env} actualizadas desde el panel"
        f" ({'client_id' if client_id else ''}{' y ' if client_id and secreto else ''}"
        f"{'secreto' if secreto else ''})."
    )


def _validar_opciones_de_modulo(conf, opciones: dict) -> dict:
    """
    Solo interruptores conocidos y booleanos, y parámetros enteros dentro de
    sus límites (v1.9.13): lo demás se rechaza con motivo.
    """
    modulo = registry.modulo_dedicado(conf.provider_name)
    if modulo is None:
        raise HTTPException(
            status_code=400,
            detail=f"{conf.provider_name}/{conf.env} no es una integración dedicada: no tiene interruptores.",
        )
    errores = registry.errores_de_opciones(modulo, opciones)
    if errores.get("desconocidas"):
        raise HTTPException(
            status_code=400,
            detail=f"{conf.provider_name}/{conf.env}: interruptores desconocidos {errores['desconocidas']}.",
        )
    if errores.get("no_booleanas"):
        raise HTTPException(
            status_code=400,
            detail=f"{conf.provider_name}/{conf.env}: {errores['no_booleanas']} tienen que ser true o false.",
        )
    if errores.get("fuera_de_rango"):
        raise HTTPException(
            status_code=400,
            detail=f"{conf.provider_name}/{conf.env}: {errores['fuera_de_rango']} tienen que ser números "
                   f"enteros dentro de su rango.",
        )
    return modulo.opciones_efectivas(opciones)


def _texto_opcion(valor) -> str:
    """Un interruptor como SÍ/NO; un parámetro (v1.9.13), con su valor."""
    if isinstance(valor, bool):
        return "SÍ" if valor else "NO"
    return str(valor)


# Cuántos caracteres de la clave del webhook se muestran en el panel.
CARACTERES_PISTA_CLAVE = 2


def _pista_clave_webhook(c) -> str | None:
    """
    Los DOS primeros caracteres de la clave del webhook, para que el panel
    muestre "d0•••• cargada" y se pueda reconocer cuál es sin revelarla.

    Antes la columna solo decía que había clave, y en una columna angosta
    parecía vacía. Del servidor sale únicamente este recorte, nunca la clave:
    verla completa sigue siendo el botón de revelar, que pide contraseña.

    None si no hay clave, si no se puede descifrar, o si es tan corta que dos
    caracteres serían casi toda la clave.
    """
    if not c.webhook_auth_secret_enc:
        return None
    try:
        clave = decrypt(c.webhook_auth_secret_enc)
    except Exception as e:
        logger.warning(f"No se pudo leer la clave del webhook de {c.provider_name}/{c.env}: {e}")
        return None
    if not clave or len(clave) <= 2 * CARACTERES_PISTA_CLAVE:
        return None
    return clave[:CARACTERES_PISTA_CLAVE]


@router.get("/api/config")
def get_all_configs(_: None = Depends(verify_dashboard_auth)):
    db = get_session("system_config", "global")
    try:
        # Base vacía: las mismas integraciones iniciales que el worker, desde
        # el mismo lugar (v1.9.9, B-21).
        from app.core.integraciones_iniciales import sembrar_si_vacia
        sembrar_si_vacia(db)
        configs = db.query(ProviderConfig).all()
            
        return [{
            "id": c.id,
            "provider_name": c.provider_name.upper(),
            "env": c.env.upper(),
            "is_active": c.is_active,
            "rc_user": c.rc_user,
            "has_rc_password": bool(c.rc_password_enc or c.rc_password),
            "has_webhook_auth": bool(c.webhook_auth_secret_enc),
            "webhook_auth_hint": _pista_clave_webhook(c),
            "has_fetch_config": bool(c.fetch_config_enc or c.fetch_config),
            "webhook_auth_header": c.webhook_auth_header or "x-api-key",
            "webhook_auth_config": getattr(c, "webhook_auth_config", None) or {"modo": "header"},
            "use_mock": c.use_mock,
            "purge_interval_min": c.purge_interval_min,
            "run_interval_sec": c.run_interval_sec,
            "queue_backend": c.queue_backend if hasattr(c, 'queue_backend') and c.queue_backend else "sqlite",
            "provider_type": getattr(c, 'provider_type', 'pull') or 'pull',
            # NULL = usar el límite global; solo aplica a proveedores PUSH
            "rate_limit_per_min": getattr(c, 'rate_limit_per_min', None),
            "enable_state_dedup": bool(getattr(c, 'enable_state_dedup', True)),
            # v1.9.11: sin valor guardado rige "enviar", como siempre.
            "coordenadas_cero": getattr(c, "coordenadas_cero", None) or contrato.CEROS_ENVIAR,
            **_opciones_de_modulo(c),
        } for c in configs]
    finally:
        db.close()

@router.post("/api/config")
def update_configs(updates: List[ConfigUpdate], cred: HTTPBasicCredentials = Depends(verify_dashboard_auth)):
    # El usuario queda en el aviso de cada cambio de modo simulado, que sale
    # después del commit (app/core/modo_simulado.py).
    with modo_simulado.usuario(getattr(cred, "username", None), "panel"):
        try:
            return _aplicar_configs(updates)
        except CredencialSinCifrar as e:
            # B-16 (v1.9.9): nada de la petición se guardó (no hubo commit).
            logger.error(f"Guardado de configuración rechazado: {e}")
            raise HTTPException(status_code=400, detail=str(e))


def _aplicar_configs(updates: List[ConfigUpdate]):
    db = get_session("system_config", "global")
    # Entornos cuya clave de webhook cambió: la caché de Schmitz se invalida
    # después del commit (B-29, v1.9.9).
    claves_de_webhook_cambiadas = []
    try:
        for u in updates:
            conf = db.query(ProviderConfig).filter(ProviderConfig.id == u.id).first()
            if conf:
                conf.is_active = u.is_active
                conf.rc_user = u.rc_user
                
                # Se envían desde un nuevo endpoint o modelo extendido. 
                # El modelo ConfigUpdate necesita soportar estos campos opcionales.
                if hasattr(u, 'rc_password') and u.rc_password and u.rc_password != "••••••••" and u.rc_password.strip() != "":
                    conf.rc_password_enc = cifrar_credencial(u.rc_password)
                    conf.rc_password = None # borrar plaintext si existía
                    
                if hasattr(u, 'webhook_auth_secret') and u.webhook_auth_secret and u.webhook_auth_secret != "••••••••" and u.webhook_auth_secret.strip() != "":
                    conf.webhook_auth_secret_enc = cifrar_credencial(u.webhook_auth_secret)
                    claves_de_webhook_cambiadas.append(conf.env)
                    
                if hasattr(u, 'webhook_auth_header') and u.webhook_auth_header:
                    conf.webhook_auth_header = u.webhook_auth_header

                if getattr(u, 'webhook_auth_config', None) is not None:
                    # Se valida ANTES de guardar: una configuración de firma
                    # rota dejaría el webhook rechazando todo, o peor, sin
                    # verificar nada. Mejor fallar acá, con el motivo, que
                    # descubrirlo cuando el proveedor empiece a recibir 500.
                    try:
                        webhook_auth.resolver_config(u.webhook_auth_config)
                    except ValueError as e:
                        raise HTTPException(
                            status_code=400,
                            detail=f"{u.provider_name}/{u.env}: {e}",
                        )
                    conf.webhook_auth_config = u.webhook_auth_config or None
                    
                if hasattr(u, 'fetch_config') and u.fetch_config and u.fetch_config != "••••••••" and u.fetch_config.strip() != "":
                    conf.fetch_config_enc = cifrar_credencial(u.fetch_config)
                    conf.fetch_config = sql_null()  # borrar plaintext: NULL de SQL, no el texto 'null' (v1.9.7, B-2)
                    
                # ── Modo simulado: activación protegida ──────────────────
                # Con use_mock=True el sistema NO envía a Recurso Confiable:
                # genera job_ids falsos y marca los eventos como enviados. Si eso
                # ocurre sin que nadie lo note, una alarma real (robo, pánico)
                # queda registrada como despachada sin haber salido nunca.
                # Por eso activarlo exige revalidar la contraseña de administrador.
                if u.use_mock and not conf.use_mock:
                    correct_pass = get_dashboard_password()
                    provided = (u.admin_password or "")
                    if not correct_pass or not secrets.compare_digest(
                        provided.encode(), correct_pass.encode()
                    ):
                        raise HTTPException(
                            status_code=403,
                            detail=(
                                f"Activar el modo simulado en {conf.provider_name}/{conf.env} "
                                "requiere la contraseña de administrador. Con el modo simulado "
                                "activo los eventos NO se envían a Recurso Confiable."
                            ),
                        )
                # El aviso del cambio (en los dos sentidos, con usuario) lo
                # emite modo_simulado al confirmar: si otra fila hace fallar
                # este guardado, no queda un aviso de algo que no pasó.

                # Un valor <= 0 se interpreta como "sin límite propio": vuelve al global
                nuevo_limite = u.rate_limit_per_min if (u.rate_limit_per_min or 0) > 0 else None
                if nuevo_limite != getattr(conf, 'rate_limit_per_min', None):
                    conf.rate_limit_per_min = nuevo_limite
                    # El limitador cachea este valor 30s: invalidar para que el
                    # cambio tenga efecto inmediato y no a mitad de una prueba.
                    try:
                        from app.core.rate_limit import invalidate_limit_cache
                        invalidate_limit_cache(conf.provider_name)
                    except Exception as e:
                        logger.warning(f"No se pudo invalidar la caché del limitador: {e}")

                if u.module_options is not None:
                    nuevas = _validar_opciones_de_modulo(conf, u.module_options)
                    anteriores = registry.modulo_dedicado(conf.provider_name).opciones_efectivas(
                        getattr(conf, "module_options", None)
                    )
                    if nuevas != anteriores:
                        cambios = ", ".join(
                            f"{k}: {_texto_opcion(anteriores.get(k))} -> {_texto_opcion(v)}"
                            for k, v in nuevas.items() if anteriores.get(k) != v
                        )
                        logger.warning(f"Interruptores de {conf.provider_name}/{conf.env} cambiados: {cambios}.")
                        # Solo si cambió algo: el panel manda siempre los
                        # efectivos, y escribirlos sin cambios fijaba los
                        # valores por defecto en la fila (v1.9.5).
                        conf.module_options = nuevas

                if u.module_credentials is not None:
                    _guardar_credenciales_de_modulo(conf, u.module_credentials)

                if u.coordenadas_cero is not None:
                    if u.coordenadas_cero not in contrato.OPCIONES_CEROS:
                        raise HTTPException(
                            status_code=400,
                            detail=f"{conf.provider_name}/{conf.env}: 'coordenadas_cero' tiene que ser "
                                   f"{' o '.join(contrato.OPCIONES_CEROS)}.")
                    anterior = getattr(conf, "coordenadas_cero", None) or contrato.CEROS_ENVIAR
                    if u.coordenadas_cero != anterior:
                        logger.warning(f"Coordenadas 0,0 de {conf.provider_name}/{conf.env}: "
                                       f"{anterior} -> {u.coordenadas_cero}.")
                        conf.coordenadas_cero = u.coordenadas_cero

                conf.use_mock = u.use_mock
                conf.purge_interval_min = u.purge_interval_min
                conf.run_interval_sec = u.run_interval_sec
                conf.queue_backend = u.queue_backend.lower()
                # Guardar toggle de deduplicación de estado
                if hasattr(conf, 'enable_state_dedup'):
                    conf.enable_state_dedup = u.enable_state_dedup
        db.commit()
        contrato.invalidar_coordenadas_cero()
        # B-29 (v1.9.9): la clave nueva de Schmitz vale desde ya. Antes la caché
        # de su autenticación tardaba hasta 30 s en releerla.
        if claves_de_webhook_cambiadas:
            from app.api.routers import schmitz
            for entorno in claves_de_webhook_cambiadas:
                schmitz.invalidar_cache_auth(entorno)
        return {"status": "ok"}
    finally:
        db.close()

# =====================================================================
# ENDPOINTS DE CONFIGURACIÓN Y PURGA DE LOGS
# =====================================================================

@router.get("/api/config/retention")
def get_retention_config(request: Request, _auth: HTTPBasicCredentials = Depends(verify_dashboard_auth)):
    settings = config_cache.get_settings()
    return {
        "audit_retention_days": settings.audit_retention_days,
        "processed_retention_days": settings.processed_retention_days,
        "processed_logs_enabled": settings.processed_logs_enabled,
        "export_max_days": getattr(settings, "export_max_days", 7) or 7
    }

@router.put("/api/config/retention")
def update_retention_config(
    body: RetentionUpdateModel,
    request: Request,
    _auth: HTTPBasicCredentials = Depends(verify_dashboard_auth)
):
    # El mínimo bajó de 7 días a 1. Con la certificación a 40 msg/s un solo día
    # de crudos son varios GB, y obligar a guardar una semana llenaba el disco
    # sin que nadie pudiera evitarlo desde el panel. Un día sigue siendo un
    # piso real: nunca se borra lo del día en curso.
    if not (MINIMO_DIAS_RETENCION <= body.audit_retention_days <= 90):
        raise HTTPException(status_code=400, detail="Retención de auditoría debe estar entre 1 y 90 días")
    if not (MINIMO_DIAS_RETENCION <= body.processed_retention_days <= 30):
        raise HTTPException(status_code=400, detail="Retención de procesados debe estar entre 1 y 30 días")
    if body.export_max_days is not None and not (1 <= body.export_max_days <= 31):
        raise HTTPException(status_code=400, detail="El tope de días por descarga debe estar entre 1 y 31")

    db = get_session("system_config", "global")
    try:
        settings = db.query(SystemSettings).first()
        if settings:
            settings.audit_retention_days = body.audit_retention_days
            settings.processed_retention_days = body.processed_retention_days
            if body.export_max_days is not None:
                settings.export_max_days = body.export_max_days
            db.commit()
            config_cache.invalidate()
            log_admin_action("update_retention", body.model_dump(), request, _auth.username)
            return {"ok": True, "message": "Retención actualizada correctamente"}
        raise HTTPException(status_code=500, detail="Configuración no encontrada en base de datos")
    except Exception as e:
        logger.error(f"Error actualizando retención: {e}")
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        db.close()

@router.put("/api/config/processed-logs-toggle")
def toggle_processed_logs(
    body: ProcessedLogsToggleModel,
    request: Request,
    _auth: HTTPBasicCredentials = Depends(verify_dashboard_auth)
):
    db = get_session("system_config", "global")
    try:
        settings = db.query(SystemSettings).first()
        if settings:
            settings.processed_logs_enabled = body.enabled
            db.commit()
            config_cache.invalidate()
            log_admin_action("toggle_processed_logs", body.dict(), request, _auth.username)
            return {"ok": True, "message": f"Backups de procesados {'activados' if body.enabled else 'desactivados'}"}
        raise HTTPException(status_code=500, detail="Configuración no encontrada en base de datos")
    except Exception as e:
        logger.error(f"Error en toggle_processed_logs: {e}")
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        db.close()

@router.post("/api/config/purge-logs")
def manual_purge_logs(
    body: PurgeLogsModel,
    request: Request,
    _auth: HTTPBasicCredentials = Depends(verify_dashboard_auth)
):
    # B-22 (v1.9.9): comparación en tiempo constante, como el resto del panel.
    expected_password = get_dashboard_password()
    if not expected_password or not secrets.compare_digest(
        (body.admin_password or "").encode(), expected_password.encode()
    ):
        raise HTTPException(status_code=401, detail="Contraseña incorrecta")

    # B-22: el mismo mínimo que la retención. Antes la purga exigía 7 días
    # mientras la retención (y el formulario) admitían 1.
    if body.days < MINIMO_DIAS_RETENCION:
        raise HTTPException(status_code=400,
                            detail=f"Mínimo de purga es {MINIMO_DIAS_RETENCION} día(s), igual que la retención")
        
    if body.confirm_text != "PURGAR":
        raise HTTPException(status_code=400, detail="Texto de confirmación inválido")
        
    if body.category not in ("crudos", "procesados", "ambos"):
        raise HTTPException(status_code=400, detail="Categoría inválida")

    now = datetime.now(timezone.utc)
    today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    cutoff = now - timedelta(days=body.days)
    
    today_start_ts = today_start.timestamp()
    cutoff_ts = cutoff.timestamp()
    
    dirs_to_clean = []
    if body.category in ("crudos", "ambos"):
        dirs_to_clean.append("audit")
    if body.category in ("procesados", "ambos"):
        dirs_to_clean.append(os.path.join("db", "backups_diarios"))
        
    deleted_files = 0
    freed_bytes = 0
    
    for d in dirs_to_clean:
        if os.path.exists(d):
            for root, dirs, files in os.walk(d):
                for file in files:
                    if file.endswith(".json") or file.endswith(".jsonl"):
                        filepath = os.path.join(root, file)
                        try:
                            mtime = os.path.getmtime(filepath)
                            if mtime < cutoff_ts and mtime < today_start_ts:
                                size = os.path.getsize(filepath)
                                os.remove(filepath)
                                deleted_files += 1
                                freed_bytes += size
                        except Exception as e:
                            logger.warning(f"No se pudo eliminar {filepath}: {e}")
                            
    log_admin_action(
        "manual_purge", 
        {"category": body.category, "days": body.days, "deleted_files": deleted_files, "freed_bytes": freed_bytes}, 
        request, 
        _auth.username
    )
    
    return {
        "ok": True,
        "deleted_files": deleted_files,
        "freed_bytes": freed_bytes,
        "cutoff_date": cutoff.isoformat()
    }


# ─── Comportamiento ante fallas de Recurso Confiable ────────────────────────

class ComportamientoRCModel(BaseModel):
    """Parámetros que definen cómo reacciona el hub cuando RC falla."""
    rc_liberacion_tanda: int
    rc_max_reintentos: int
    rc_fallos_circuito: int
    rc_recuperacion_umbral_seg: int = RC_VALORES_POR_DEFECTO["rc_recuperacion_umbral_seg"]
    retencion_horas_db: int = 2


@router.get("/api/config/rc-behavior")
def get_rc_behavior(_auth: HTTPBasicCredentials = Depends(verify_dashboard_auth)):
    db = get_session("system_config", "global")
    try:
        cfg = db.query(SystemSettings).first()
        if not cfg:
            raise HTTPException(status_code=500, detail="Configuración no encontrada")
        return {
            **{clave: getattr(cfg, clave, None) or defecto
               for clave, defecto in RC_VALORES_POR_DEFECTO.items()},
            "retencion_horas_db": getattr(cfg, "retencion_horas_db", None) or 2,
        }
    finally:
        db.close()


@router.put("/api/config/rc-behavior")
def update_rc_behavior(
    body: ComportamientoRCModel,
    request: Request,
    _auth: HTTPBasicCredentials = Depends(verify_dashboard_auth),
):
    """
    Ajusta el comportamiento del hub ante fallas de RC sin reiniciar el servicio.

    Los rangos evitan configuraciones que romperían la operación: una tanda
    demasiado grande satura a RC al recuperarse, cero reintentos descarta
    eventos ante el primer tropiezo de red, y un umbral de circuito muy alto
    hace que el hub siga insistiendo sobre un destino caído.
    """
    if not (50 <= body.rc_liberacion_tanda <= 5000):
        raise HTTPException(
            status_code=400,
            detail="La tanda de liberación debe estar entre 50 y 5000 eventos.",
        )
    if not (1 <= body.rc_max_reintentos <= 10):
        raise HTTPException(
            status_code=400,
            detail="Los reintentos por evento deben estar entre 1 y 10.",
        )
    if not (2 <= body.rc_fallos_circuito <= 50):
        raise HTTPException(
            status_code=400,
            detail="Los fallos para abrir el circuito deben estar entre 2 y 50.",
        )
    # El mínimo evita arrebatarle a un worker un lote que sigue en vuelo: el
    # despacho más lento posible ronda los 5 minutos.
    if not (300 <= body.rc_recuperacion_umbral_seg <= 7200):
        raise HTTPException(
            status_code=400,
            detail=(
                "El umbral de rescate debe estar entre 300 y 7200 segundos. "
                "Por debajo de 300 se correría el riesgo de reencolar lotes que "
                "todavía se están enviando."
            ),
        )

    # Un valor muy bajo dejaría sin margen para diagnosticar un incidente
    # reciente; uno muy alto convierte el colchón en un archivo histórico.
    if not (1 <= body.retencion_horas_db <= 72):
        raise HTTPException(
            status_code=400,
            detail="La retención en base debe estar entre 1 y 72 horas.",
        )

    db = get_session("system_config", "global")
    try:
        cfg = db.query(SystemSettings).first()
        if not cfg:
            raise HTTPException(status_code=500, detail="Configuración no encontrada")

        cfg.retencion_horas_db = body.retencion_horas_db
        cfg.rc_liberacion_tanda = body.rc_liberacion_tanda
        cfg.rc_max_reintentos = body.rc_max_reintentos
        cfg.rc_fallos_circuito = body.rc_fallos_circuito
        cfg.rc_recuperacion_umbral_seg = body.rc_recuperacion_umbral_seg
        db.commit()

        # El worker cachea estos valores 30s: invalidar para que el cambio
        # tenga efecto de inmediato, que es lo que se necesita en un incidente.
        try:
            from app.worker.processor import invalidar_parametros_rc, _rc_circuit_breaker
            invalidar_parametros_rc()
            _rc_circuit_breaker.failure_threshold = body.rc_fallos_circuito
        except Exception as e:
            logger.warning(f"No se pudo aplicar la configuración en caliente: {e}")

        log_admin_action("update_rc_behavior", body.dict(), request, _auth.username)
        logger.info(
            f"Comportamiento ante fallas de RC actualizado: "
            f"tanda={body.rc_liberacion_tanda}, reintentos={body.rc_max_reintentos}, "
            f"fallos_circuito={body.rc_fallos_circuito}"
        )
        return {"ok": True, "message": "Comportamiento ante fallas actualizado"}
    finally:
        db.close()


# ─── Revelar la API key de un proveedor ─────────────────────────────────────

class RevelarClaveModel(BaseModel):
    """Pedido para ver una clave guardada. Exige revalidar la contraseña."""
    provider_name: str
    env: str
    password: str


@router.post("/api/config/reveal-key")
def revelar_api_key(
    body: RevelarClaveModel,
    request: Request,
    _auth: HTTPBasicCredentials = Depends(verify_dashboard_auth),
):
    """
    Devuelve en claro la API key de un webhook, previa revalidación.

    Las claves se guardan cifradas y el panel solo mostraba puntos, así que la
    única forma de verificar una era probarla contra el endpoint. Eso hizo
    perder tiempo diagnosticando rechazos que en realidad eran un desajuste
    entre lo cargado acá y lo que enviaba el proveedor.

    Se pide la contraseña de administrador de nuevo —no alcanza con la sesión—
    y queda registrado quién la consultó: ver una credencial es una operación
    sensible aunque sea la propia.
    """
    esperada = get_dashboard_password()
    if not esperada or not secrets.compare_digest(body.password, esperada):
        logger.warning(
            f"Intento fallido de revelar la API key de {body.provider_name}/{body.env} "
            f"por parte de '{_auth.username}': contraseña incorrecta."
        )
        raise HTTPException(status_code=403, detail="Contraseña incorrecta.")

    db = get_session("system_config", "global")
    try:
        cfg = db.query(ProviderConfig).filter_by(
            provider_name=body.provider_name.lower(), env=body.env.lower()
        ).first()

        if not cfg:
            raise HTTPException(
                status_code=404,
                detail=f"No hay configuración para {body.provider_name}/{body.env}.",
            )
        if not cfg.webhook_auth_secret_enc:
            return {
                "provider": body.provider_name,
                "env": body.env,
                "configurada": False,
                "api_key": None,
                "header": cfg.webhook_auth_header or "x-api-key",
            }

        clave = decrypt(cfg.webhook_auth_secret_enc)
        if not clave:
            raise HTTPException(
                status_code=500,
                detail=(
                    "La clave está guardada pero no se pudo descifrar. "
                    "Suele indicar que MASTER_ENC_KEY cambió."
                ),
            )

        logger.warning(
            f"API key de {body.provider_name}/{body.env} revelada en el panel "
            f"por '{_auth.username}'."
        )
        return {
            "provider": body.provider_name,
            "env": body.env,
            "configurada": True,
            "api_key": clave,
            "header": cfg.webhook_auth_header or "x-api-key",
        }
    finally:
        db.close()


# ─── Renovar el token de un proveedor PULL ──────────────────────────────────

@router.post("/api/config/refresh-token/{provider}/{env}")
def renovar_token_proveedor(
    provider: str,
    env: str,
    request: Request,
    _auth: HTTPBasicCredentials = Depends(verify_dashboard_auth),
):
    """
    Descarta el token cacheado para que el próximo ciclo pida uno nuevo.

    Sirve cuando el proveedor invalida el token por su lado —por ejemplo,
    porque otra sesión pidió uno nuevo— y el hub sigue usando el viejo hasta
    que expire. Sin esto había que esperar o reiniciar el servicio.

    No solicita el token en el momento: eso ocurre en el próximo ciclo del
    worker, con el manejo de errores y reintentos que ya tiene.
    """
    if not re.match(r"^[a-zA-Z0-9_]+$", provider) or not re.match(r"^[a-zA-Z0-9_]+$", env):
        raise HTTPException(status_code=400, detail="Proveedor o entorno inválido.")

    try:
        from app.worker.pull_engine import invalidar_token_cacheado

        habia = invalidar_token_cacheado(provider, env)
    except Exception as e:
        logger.error(f"No se pudo invalidar el token de {provider}/{env}: {e}")
        raise HTTPException(status_code=500, detail=f"Error al invalidar el token: {e}")

    logger.info(
        f"Token de {provider}/{env} invalidado manualmente desde el panel por "
        f"'{_auth.username}'. Se solicitará uno nuevo en el próximo ciclo."
    )
    return {
        "ok": True,
        "habia_token": habia,
        "message": (
            "Token descartado. Se pedirá uno nuevo en el próximo ciclo de consulta."
            if habia else
            "No había ningún token guardado; el próximo ciclo pedirá uno igual."
        ),
    }
