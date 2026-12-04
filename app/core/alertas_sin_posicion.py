"""
Alertas que salen sin posición (v1.9.13, punto B). Transversal.

POR QUÉ EXISTE

Un evento sin coordenadas va a RC con latitud y longitud "0" (contrato D-TI-15:
el campo es obligatorio). RC responde OK, devuelve idJob, y después lo descarta:
nunca llega a SIMON. Medido con trackers el 01/12 (posiciones con Location en null) y con el
corte de sello del 01/12. Para una posición da igual; para una ALERTA es
una alerta perdida, y nadie se enteraba. Esto la hace visible: en consola al
encolarla y al confirmarse el envío, y en el panel.

QUÉ ES UNA ALERTA SIN POSICIÓN

Un evento que sale sin coordenadas (sin posición propia y sin la de un equipo
vinculado, app/core/posicion_vinculada.py) y cuyo código NO es el de posición
de su integración:

  · Schmitz: "Standard".
  · Módulo dedicado: el que declara (CODIGO_POSICION; Tive "1").
  · Integration Studio: el de su regla base; sin declaración, "1".

Un evento sin código se envía con "1" (rc_soap.construir_evento_rc): se lo
trata igual.

Leer y mostrar no cambia nada de lo que se envía.
"""
import logging
import threading
import time
from datetime import datetime, timedelta, timezone

logger = logging.getLogger(__name__)

CODIGO_POSICION_SCHMITZ = "Standard"
CODIGO_SIN_DECLARAR = "1"
HORAS_POR_DEFECTO = 24

_CACHE_SEG = 60
_cache_codigos: dict[tuple[str, str], tuple[float, set[str]]] = {}
_lock = threading.Lock()


def codigos_de_posicion(provider_name: str | None, mapping_schema=None) -> set[str]:
    """Los códigos que significan "reporte de posición" para una integración."""
    from app.core.state_dedup import get_base_code
    from app.providers import registry

    if (provider_name or "").lower() == "schmitz":
        return {CODIGO_POSICION_SCHMITZ}
    modulo = registry.modulo_dedicado(provider_name)
    if modulo is not None:
        return {str(getattr(modulo, "CODIGO_POSICION", CODIGO_SIN_DECLARAR))}
    esquema = mapping_schema if isinstance(mapping_schema, dict) else {}
    return {get_base_code(esquema)}


def codigos_para(provider: str, env: str) -> set[str]:
    """Los códigos de posición de la integración, leyendo su esquema (caché de 60 s)."""
    clave = ((provider or "").lower(), (env or "").lower())
    ahora = time.monotonic()
    with _lock:
        guardado = _cache_codigos.get(clave)
        if guardado and ahora - guardado[0] < _CACHE_SEG:
            return guardado[1]
    esquema = None
    try:
        from app.providers import registry
        if clave[0] != "schmitz" and not registry.es_dedicado(clave[0]):
            from app.database import get_session
            from app.models.config_models import ProviderConfig
            db = get_session("system_config", "global")
            try:
                conf = db.query(ProviderConfig).filter(
                    ProviderConfig.provider_name.ilike(provider), ProviderConfig.env == env).first()
                esquema = getattr(conf, "mapping_schema", None) if conf else None
            finally:
                db.close()
    except Exception as e:
        logger.warning(f"No se pudo leer el esquema de {provider}/{env} para clasificar alertas sin "
                       f"posición; se usa el código {CODIGO_SIN_DECLARAR}: {e}")
    codigos = codigos_de_posicion(provider, esquema)
    with _lock:
        _cache_codigos[clave] = (ahora, codigos)
    return codigos


def invalidar_cache() -> None:
    with _lock:
        _cache_codigos.clear()


def sin_coordenadas(fila) -> bool:
    return getattr(fila, "latitude", None) is None and getattr(fila, "longitude", None) is None


def codigo_enviado(fila) -> str:
    """El código que viaja a RC (sin código va "1", como en construir_evento_rc)."""
    return str(getattr(fila, "code", None) or CODIGO_SIN_DECLARAR)


def es_alerta_sin_posicion(fila, codigos_posicion: set[str]) -> bool:
    """Un evento (canónico o fila de la cola) sin coordenadas cuyo código no es de posición."""
    return sin_coordenadas(fila) and codigo_enviado(fila) not in codigos_posicion


def _fecha_utc(fecha) -> datetime | None:
    if not isinstance(fecha, datetime):
        return None
    if fecha.tzinfo is None:
        return fecha.replace(tzinfo=timezone.utc)
    return fecha.astimezone(timezone.utc)


def texto_evento(fila) -> str:
    """'A2A2A2000001 SealTampered 2026-12-01 17:00:39 UTC'."""
    fecha = _fecha_utc(getattr(fila, "date", None))
    return (f"{getattr(fila, 'chassis_number', None) or 'sin patente'} {codigo_enviado(fila)} "
            f"{fecha.strftime('%Y-%m-%d %H:%M:%S UTC') if fecha else 'sin fecha'}")


def _prefijo(provider: str, env: str) -> str:
    return f"[{(provider or '?').upper()}-{env or '?'}]"


def avisar_encoladas(provider: str, env: str, eventos) -> int:
    """
    Al encolar: una línea WARNING por cada alerta que sale sin posición.
    Devuelve cuántas. Nunca falla: es solo aviso.
    """
    try:
        candidatos = [e for e in eventos or [] if sin_coordenadas(e)]
        if not candidatos:
            return 0
        codigos = codigos_para(provider, env)
        cuantas = 0
        for ev in candidatos:
            if es_alerta_sin_posicion(ev, codigos):
                cuantas += 1
                logger.warning(f"{_prefijo(provider, env)} Alerta SIN POSICIÓN: {texto_evento(ev)} — "
                               f"sale sin posición: RC la descarta")
        return cuantas
    except Exception as e:
        logger.warning(f"No se pudo revisar si hay alertas sin posición en {provider}/{env}: {e}")
        return 0


def avisar_enviadas(provider: str, env: str, filas, job_ids: dict) -> int:
    """
    Al confirmarse el envío: una línea WARNING con el idJob por cada alerta sin
    posición. `filas` son filas de la cola; `job_ids`, id de fila -> (idJob, estado).
    """
    try:
        if not filas:
            return 0
        codigos = codigos_para(provider, env)
        cuantas = 0
        for fila in filas:
            if not es_alerta_sin_posicion(fila, codigos):
                continue
            job_id, estado = job_ids.get(fila.id, (None, None))
            cuantas += 1
            if estado == "simulado":
                logger.warning(f"{_prefijo(provider, env)} Alerta SIN POSICIÓN simulada (modo simulado, no se "
                               f"llamó a RC): {texto_evento(fila)} — idJob falso {job_id}")
            else:
                logger.warning(f"{_prefijo(provider, env)} Alerta SIN POSICIÓN enviada a RC: {texto_evento(fila)} "
                               f"— idJob {job_id}: RC la acepta y la descarta, no llega a SIMON")
        return cuantas
    except Exception as e:
        logger.warning(f"No se pudo informar el envío de alertas sin posición de {provider}/{env}: {e}")
        return 0


# ── Consulta para el panel ───────────────────────────────────────────────────

def _iso(fecha) -> str | None:
    fecha = _fecha_utc(fecha)
    return fecha.isoformat() if fecha else None


def ultimas(horas: int = HORAS_POR_DEFECTO, provider: str | None = None, env: str | None = None) -> list[dict]:
    """
    Las alertas sin posición encoladas en las últimas `horas`, de todas las
    integraciones o de una. Más recientes primero. Lo que ya purgó la retención
    de la cola no aparece.
    """
    from app.database import get_session
    from app.models.config_models import ProviderConfig
    from app.models.db_models import NormalizedRCEvent

    db = get_session("system_config", "global")
    try:
        integraciones = [(c.provider_name, c.env, c.mapping_schema) for c in db.query(ProviderConfig).all()]
    finally:
        db.close()

    corte = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=horas)
    salida = []
    for nombre, entorno, esquema in integraciones:
        if provider and (nombre or "").lower() != provider.lower():
            continue
        if env and (entorno or "").lower() != env.lower():
            continue
        codigos = codigos_de_posicion(nombre, esquema)
        sesion = get_session(nombre, entorno)
        try:
            filas = (sesion.query(NormalizedRCEvent)
                     .filter(NormalizedRCEvent.created_at >= corte,
                             NormalizedRCEvent.latitude.is_(None),
                             NormalizedRCEvent.longitude.is_(None))
                     .order_by(NormalizedRCEvent.id.desc()).all())
        except Exception as e:
            logger.warning(f"No se pudieron leer las alertas sin posición de {nombre}/{entorno}: {e}")
            filas = []
        finally:
            sesion.close()
        for f in filas:
            if not es_alerta_sin_posicion(f, codigos):
                continue
            salida.append({
                "id": f.id,
                "integracion": f"{(nombre or '').lower()}/{(entorno or '').lower()}",
                "provider": (nombre or "").lower(),
                "env": (entorno or "").lower(),
                "patente": f.chassis_number,
                "codigo": codigo_enviado(f),
                "fecha_lectura": _iso(f.date),
                "recibido": _iso(f.created_at),
                "estado": f.status,
                "job_id": f.job_id,
            })
    salida.sort(key=lambda r: r["recibido"] or "", reverse=True)
    return salida
