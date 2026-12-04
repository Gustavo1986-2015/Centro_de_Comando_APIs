import os
import re
from fastapi import APIRouter, Request, Query, Depends, HTTPException
from fastapi.responses import HTMLResponse, StreamingResponse
import io
from fastapi.templating import Jinja2Templates
import asyncio
import json
import logging

logger = logging.getLogger(__name__)

from app.database import get_session
from app.models.db_models import ESTADO_SIMULADO, ESTADOS_TERMINADOS, NormalizedRCEvent
from app.models.config_models import ProviderConfig, DailyStat
from app.worker.processor import _rc_circuit_breaker
from datetime import datetime, timezone, timedelta
from sqlalchemy import func, case

import time as _time
import threading as _threading



PUSH_SLA_MS   = 250
PUSH_WIN_SECS = 86400  # 24h

# Acumuladores en vez de muestras.
#
# Antes esto era un deque sin tope con 24 horas de muestras: a 40 msg/s son
# 3.456.000 tuplas en memoria, y CADA consulta copiaba la lista entera y la
# recorría dos veces. Medido: 992 ms por consulta contra 1,26 ms acotado. Es lo
# que explica la degradación progresiva de una corrida de alto caudal — la
# latencia arrancaba baja y subía durante el día.
#
# Acotar el deque arreglaba la memoria pero rompía el SIGNIFICADO: diez mil
# muestras son cuatro minutos a 40 msg/s y cien horas a 100 eventos por minuto.
# La ventana cambiaba sola según el caudal, y la tarjeta seguía diciendo "24h".
#
# Para un promedio no hace falta la lista: alcanzan la suma y la cantidad. Para
# el cumplimiento del SLA, contar cuántas quedaron por debajo del umbral. Para
# los percentiles, un histograma de rangos fijos.
#
# Resultado: promedio EXACTO sobre todos los eventos, cumplimiento EXACTO, y
# percentiles aproximados al rango — con memoria constante, entren mil o diez
# millones.

# Bordes de los rangos del histograma, en milisegundos. Más finos alrededor del
# SLA de 250 ms, que es donde interesa distinguir.
BUCKETS_MS = (10, 25, 50, 100, 150, 200, 250, 350, 500, 750, 1000, 2000, 5000)


def _nuevo_acumulador() -> dict:
    return {
        "count": 0,
        "suma_ms": 0.0,
        "min_ms": None,
        "max_ms": 0.0,
        "bajo_sla": 0,
        # Un contador por rango, más uno final para lo que supera el último borde.
        "buckets": [0] * (len(BUCKETS_MS) + 1),
        "desde": _time.time(),
    }


# { "schmitz:prod": {acumulador} }
push_latency_store: dict[str, dict] = {}

# Protege el diccionario y los acumuladores. Sumar es O(1), así que el lock se
# toma y se suelta al instante: ya no se copia nada adentro.
_PUSH_LOCK = _threading.Lock()


def record_push_latency(provider: str, latency: float):
    key = provider.lower()
    ms = latency * 1000.0

    # El rango se calcula fuera del lock: es la parte más costosa y no necesita
    # exclusión.
    indice = len(BUCKETS_MS)
    for i, borde in enumerate(BUCKETS_MS):
        if ms <= borde:
            indice = i
            break

    with _PUSH_LOCK:
        acc = push_latency_store.get(key)
        if acc is None:
            acc = push_latency_store[key] = _nuevo_acumulador()
        acc["count"] += 1
        acc["suma_ms"] += ms
        acc["max_ms"] = max(acc["max_ms"], ms)
        acc["min_ms"] = ms if acc["min_ms"] is None else min(acc["min_ms"], ms)
        if ms <= PUSH_SLA_MS:
            acc["bajo_sla"] += 1
        acc["buckets"][indice] += 1


def _percentil_de_buckets(buckets: list[int], total: int, p: float) -> float:
    """
    Percentil aproximado al borde del rango donde cae.

    Es aproximado por construcción: informa el techo del rango, no el valor
    exacto. Para decidir si hay picos alcanza de sobra, y cuesta memoria
    constante en vez de guardar cada muestra.
    """
    objetivo = total * p
    acumulado = 0
    for i, n in enumerate(buckets):
        acumulado += n
        if acumulado >= objetivo:
            return float(BUCKETS_MS[i]) if i < len(BUCKETS_MS) else float(BUCKETS_MS[-1])
    return 0.0


def reset_push_stats():
    """Descarta los acumuladores. Para empezar a medir una corrida de cero."""
    with _PUSH_LOCK:
        push_latency_store.clear()


def get_push_stats(provider_key: str | None = None) -> dict:
    """Promedio y cumplimiento del SLA. Exactos, no muestreados."""
    with _PUSH_LOCK:
        if provider_key and provider_key.lower() != 'all':
            buscado = provider_key.lower()
            if ":" in buscado:
                claves = [buscado] if buscado in push_latency_store else []
            else:
                claves = [k for k in push_latency_store if k.split(":")[0] == buscado]
        else:
            claves = list(push_latency_store.keys())

        count = suma = bajo_sla = 0
        maximo = 0.0
        minimo = None
        desde = None
        buckets = [0] * (len(BUCKETS_MS) + 1)
        for k in claves:
            acc = push_latency_store[k]
            count += acc["count"]
            suma += acc["suma_ms"]
            bajo_sla += acc["bajo_sla"]
            maximo = max(maximo, acc["max_ms"])
            if acc["min_ms"] is not None:
                minimo = acc["min_ms"] if minimo is None else min(minimo, acc["min_ms"])
            desde = acc["desde"] if desde is None else min(desde, acc["desde"])
            for i, n in enumerate(acc["buckets"]):
                buckets[i] += n

    if not count:
        return {"avg_ms": 0.0, "compliance_pct": 100.0, "count": 0}

    return {
        "avg_ms":         round(suma / count, 3),
        "compliance_pct": round(bajo_sla / count * 100, 1),
        "count":          count,
        "min_ms":         round(minimo, 3) if minimo is not None else 0.0,
        "max_ms":         round(maximo, 3),
        "p50_ms":         _percentil_de_buckets(buckets, count, 0.50),
        "p95_ms":         _percentil_de_buckets(buckets, count, 0.95),
        "p99_ms":         _percentil_de_buckets(buckets, count, 0.99),
        "midiendo_hace_seg": int(_time.time() - desde) if desde else 0,
    }



from app.core.auth import verify_dashboard_auth
from app.core import contrato
from app.core.provider_health import get_health_snapshot
from app.core.resync import request_resync
from app.core.log_stream import read_recent, tail_log
from app.core.logging_config import get_current_levels, set_runtime_level
from app.version import __version__, static_version

router = APIRouter(tags=["Dashboard"])
templates = Jinja2Templates(directory="frontend/templates")



def _formato_rc(ev) -> dict:
    """
    Evento en el formato de Recurso Confiable, idéntico al que se envía.

    Delega en rc_soap.construir_evento_rc, la única fuente de verdad. Si la
    construcción fallara para una fila puntual, se informa el error en vez de
    inventar un payload que no es el real.
    """
    from app.services.rc_soap import construir_evento_rc
    try:
        return construir_evento_rc(ev)
    except Exception as e:
        return {"_error": f"No se pudo armar el evento RC: {e}"}


# v1.9.11: lo que muestran "Enviado RC" y "RC Confirma" cuando no hay hora.
_ETIQUETAS_SIN_HORA = {
    "pending": "Pendiente",
    "processing": "Procesando",
    ESTADO_SIMULADO: "Simulado (no enviado)",
    "failed": "Fallido",
    "sent": "Enviado (sin hora registrada)",
}


def _hora_o_estado(ev, momento) -> str:
    """La hora del envío o de la respuesta de RC (solo sent/failed), o el estado en palabras."""
    if ev.status in ("sent", "failed") and momento:
        return momento.strftime("%Y-%m-%d %H:%M:%S.%f")[:-3] + " (UTC)"
    return _ETIQUETAS_SIN_HORA.get(ev.status, f"Estado {ev.status or 'desconocido'}")


def _payload_enviado(ev):
    """v1.9.11: rc_payload tal como se guardó (JSON), o None."""
    texto = getattr(ev, "rc_payload", None)
    if not texto:
        return None
    try:
        return json.loads(texto)
    except (TypeError, ValueError):
        return {"_error": "rc_payload ilegible", "texto": str(texto)[:500]}


def _posicion_origen(ev) -> dict | None:
    """
    v1.9.13: de dónde salió la posición cuando no es del propio equipo (un
    sello con la de su tracker), o None.
    """
    texto = getattr(ev, "posicion_origen", None)
    if not texto:
        return None
    try:
        origen = json.loads(texto)
    except (TypeError, ValueError):
        return None
    return origen if isinstance(origen, dict) else None


def _detalle_velocidad(ev) -> dict | None:
    """
    v1.9.10: el detalle de la velocidad estimada de Tive (valor, motivo,
    distancia, segundos, método y precisión de las dos lecturas), o None.
    No viaja a RC: es para saber qué tan fiable es el valor.
    """
    texto = getattr(ev, "velocidad_detalle", None)
    if not texto:
        return None
    try:
        return json.loads(texto)
    except (TypeError, ValueError):
        return None


def _dos_pasos_activo() -> bool:
    from app.core import dos_pasos
    return dos_pasos.estado().activo


@router.get("/dashboard", response_class=HTMLResponse)
async def get_dashboard(request: Request, _: None = Depends(verify_dashboard_auth)):
    """Renderiza el Centro de Comando en Vivo."""
    response = templates.TemplateResponse(
        request=request,
        name="index.html",
        context={
            # Cache busting derivado del contenido: el navegador descarga el
            # archivo nuevo solo cuando cambió de verdad.
            "css_v": static_version("dashboard.css"),
            "js_v":  static_version("dashboard.js"),
            "app_version": __version__,
            # v1.9.12: el panel solo sondea la sesión al cortarse un stream
            # si la verificación en dos pasos está activa.
            "dos_pasos_activo": _dos_pasos_activo(),
        },
    )
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response

def _fetch_providers_sync() -> list:
    """Carga proveedores desde la BD de configuración. Sync, para ejecutar en ThreadPool."""
    config_db = get_session("system_config", "global")
    try:
        # Sin integraciones no se inventan filas (v1.9.9, B-21): antes devolvía
        # dos Schmitz que no existían en la base. La siembra es una sola, en
        # app/core/integraciones_iniciales.py.
        return config_db.query(ProviderConfig).all()
    finally:
        config_db.close()

def _totales_del_dia_sync() -> dict:
    """
    Enviados y fallidos de HOY, leídos del acumulado diario.

    Antes esto se contaba sobre `normalized_rc_events` con
    `status='sent' AND created_at >= hoy`. El problema es que esa tabla es un
    colchón de tránsito: la retención borra los eventos ya despachados a las
    pocas horas. O sea que la tarjeta decía "ENVIADOS (HOY)" pero mostraba
    "los que todavía no se purgaron" — con 24.915 eventos despachados en el
    día, la tarjeta marcaba 1.939, que era justo lo que quedaba en disco.

    `daily_stats` es un contador que suma al despachar y nunca se purga: es la
    misma fuente que alimenta el Historial de Envíos Diarios. Leer de acá hace
    que las dos vistas coincidan por construcción, en vez de por casualidad.
    """
    # Fecha LOCAL, no UTC.
    #
    # `daily_stats` se graba con datetime.now().date() (processor.py:787), que
    # es hora local. Consultarlo con la fecha UTC hacía que, entre las 21:00 y
    # las 00:00 de Argentina, la tarjeta buscara el día siguiente, no
    # encontrara la fila y mostrara 0 con el historial marcando miles.
    #
    # Las dos puntas tienen que usar el mismo criterio. Se elige el local
    # porque es el que ya usa el acumulado y el que ve el operador: "hoy" para
    # quien mira el panel es su hoy, no el de UTC.
    hoy = datetime.now().date()
    db = get_session("system_config", "global")
    try:
        fila = db.query(
            func.coalesce(func.sum(DailyStat.sent_count), 0),
            func.coalesce(func.sum(DailyStat.failed_count), 0),
            func.coalesce(func.sum(DailyStat.recovered_count), 0),
        ).filter(DailyStat.date == hoy).first()
        return {"sent": int(fila[0] or 0), "failed": int(fila[1] or 0), "recovered": int(fila[2] or 0)}
    except Exception as e:
        # Que falle el acumulado no puede tumbar el dashboard entero: se
        # devuelve None para que el llamador caiga al conteo sobre la tabla,
        # que subestima pero no miente sobre su propia naturaleza.
        logger.warning(f"No se pudo leer el acumulado diario: {e}")
        return None
    finally:
        db.close()


# Código de posición de Schmitz, medido en sus crudos: "Standard" en 3684 de
# 6975 payloads; el resto son alarmas (DoorAlarm, IgnitionAlarm, ...).
_CODIGO_POSICION_SCHMITZ = "Standard"  # v1.9.13: ver app/core/alertas_sin_posicion.py


def codigos_de_posicion(p) -> set[str]:
    """
    Los códigos que significan "reporte de posición" para una integración.

    Todo lo demás es un evento (alarma, alerta, cambio de estado), y el panel
    lo etiqueta y lo puede filtrar. Cada camino tiene el suyo: Schmitz manda
    "Standard"; un módulo dedicado declara el suyo; una integración del
    Studio usa el código de su regla base.

    v1.9.13: la regla vive en app/core/alertas_sin_posicion.py, que la usa
    también para clasificar las alertas que salen sin posición.
    """
    from app.core.alertas_sin_posicion import codigos_de_posicion as codigos
    return codigos(p.provider_name, p.mapping_schema)


def _fetch_events_for_provider_sync(provider_name, provider_env, status_filter, today_start,
                                    thirty_secs_ago, solo_eventos=False, codigos_posicion=None):
    """Queries SQLite de un proveedor específico. Sync, para ejecutar en ThreadPool."""
    codigos_posicion = codigos_posicion or {"1"}
    db = get_session(provider_name, provider_env)
    try:
        stats = db.query(
            func.sum(case((NormalizedRCEvent.status == "pending", 1), else_=0)).label("pending"),
            func.sum(case((
                (NormalizedRCEvent.status == "pending") & (NormalizedRCEvent.retry_count > 0), 1
            ), else_=0)).label("retries"),
            func.sum(case((
                (NormalizedRCEvent.status == "sent") & (NormalizedRCEvent.created_at >= today_start), 1
            ), else_=0)).label("sent"),
            func.sum(case((
                (NormalizedRCEvent.status == "failed") & (NormalizedRCEvent.created_at >= today_start), 1
            ), else_=0)).label("failed"),
            func.sum(case((
                NormalizedRCEvent.created_at >= thirty_secs_ago, 1
            ), else_=0)).label("throughput"),
            # v1.9.10: fallidos sin resolver AHORA, de cualquier día.
            func.sum(case((NormalizedRCEvent.status == "failed", 1), else_=0)).label("failed_now"),
        ).first()

        query = db.query(NormalizedRCEvent)
        if status_filter and status_filter != 'all':
            query = query.filter(NormalizedRCEvent.status == status_filter)
        if solo_eventos:
            # En la base y no en el navegador: sin filtros la grilla trae los
            # últimos 200, y entre ellos puede no haber ningún evento.
            query = query.filter(
                NormalizedRCEvent.code.isnot(None),
                NormalizedRCEvent.code.notin_(sorted(codigos_posicion)),
            )
        recent = query.order_by(NormalizedRCEvent.id.desc()).limit(200).all()
        for r in recent:
            r.provider_name = provider_name
            r.env = provider_env
            r.es_evento = r.code is not None and r.code not in codigos_posicion
        return stats, recent
    finally:
        db.close()

def _get_mock_providers() -> list[str]:
    """
    Integraciones con el modo simulado activo.

    En ese modo el sistema genera job_ids falsos y marca los eventos como
    enviados sin llamar a Recurso Confiable. El dashboard debe advertirlo de
    forma permanente y visible: un operador que vea "ENVIADO" tiene que poder
    saber si ese envío fue real.
    """
    try:
        from app.models.config_models import ProviderConfig
        db = get_session("system_config", "global")
        try:
            filas = db.query(ProviderConfig).filter_by(use_mock=True).all()
            return [f"{c.provider_name}/{c.env}" for c in filas]
        finally:
            db.close()
    except Exception as e:
        logger.warning(f"No se pudo determinar el estado de modo simulado: {e}")
        return []


async def get_stats_data(
    status_filter: str = None,
    provider_filter: str = None,
    solo_eventos: bool = False,
):
    """
    Retorna las estadísticas en tiempo real sumando los datos de
    TODAS las bases de datos SQLite de los distintos proveedores.
    Las operaciones bloqueantes de SQLite se despachan al ThreadPool vía asyncio.to_thread.
    """
    local_now = datetime.now().astimezone()
    today_start_local = datetime.combine(local_now.date(), datetime.min.time()).replace(tzinfo=local_now.tzinfo)
    today_start = today_start_local.astimezone(timezone.utc).replace(tzinfo=None)
    
    total_pending = 0
    total_sent = 0
    total_failed = 0
    total_failed_now = 0
    total_recovered = 0
    total_retries = 0
    recent_events_global = []
    
    throughput_per_provider = {}
    provider_tz_offsets = {}
    thirty_secs_ago = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(seconds=30)

    # Obtener proveedores desde ThreadPool (operación bloqueante)
    providers = await asyncio.to_thread(_fetch_providers_sync)

    for p in providers:
        provider_name = p.provider_name
        provider_env = p.env
        
        if provider_filter and provider_filter.lower() != 'all' and provider_name.lower() != provider_filter.lower():
            continue
            
        tz_offset = 0
        try:
            if p.enrichment_config:
                enrich_data = p.enrichment_config if isinstance(p.enrichment_config, dict) else json.loads(p.enrichment_config)
                tz_offset = int(enrich_data.get('timezone_offset', 0))
        except Exception as e:
            logger.warning(f"Error al parsear JSON: {e}")
        provider_tz_offsets[f"{provider_name}_{provider_env}"] = tz_offset

        # Query por proveedor en ThreadPool (operación bloqueante)
        stats, recent = await asyncio.to_thread(
            _fetch_events_for_provider_sync,
            provider_name, provider_env, status_filter, today_start, thirty_secs_ago,
            solo_eventos, codigos_de_posicion(p),
        )

        total_pending += int(stats.pending or 0)
        total_retries += int(stats.retries or 0)
        total_sent += int(stats.sent or 0)
        total_failed += int(stats.failed or 0)
        total_failed_now += int(stats.failed_now or 0)
        throughput_count = int(stats.throughput or 0)
        throughput_per_provider[f"{provider_name}_{provider_env}"] = throughput_count
        recent_events_global.extend(recent)

    # El acumulado diario manda sobre el conteo en tabla: la tarjeta dice "HOY"
    # y tiene que decir la verdad aunque la retención ya haya purgado las filas.
    # Si el acumulado no está disponible se usa el conteo sobre la tabla, que
    # subestima, antes que dejar la tarjeta vacía.
    acumulado = await asyncio.to_thread(_totales_del_dia_sync)
    if acumulado is not None:
        total_sent = acumulado["sent"]
        total_failed = acumulado["failed"]
        total_recovered = acumulado.get("recovered", 0)

    # Ordenar los recientes de todas las BDs y quedarnos con los 200 últimos absolutos
    recent_events_global.sort(key=lambda x: x.updated_at or x.created_at, reverse=True)
    recent_events_global = recent_events_global[:200]

    total_latency_seconds = 0
    latency_samples = 0
    total_rc_latency_seconds = 0
    rc_latency_samples = 0
    recent_list = []
    
    for ev in recent_events_global:
        # Tiempos de inicio de envío y recepción a RC
        time_sent_dt = ev.updated_at
        time_received_rc_dt = ev.updated_at
        
        rc_latency_val = getattr(ev, 'rc_latency_sec', None)
        if ev.status in ('sent', 'failed') and ev.updated_at and rc_latency_val is not None:
            # El envío comenzó rc_latency_val segundos antes de completarse (updated_at)
            time_sent_dt = ev.updated_at - timedelta(seconds=rc_latency_val)
            if time_sent_dt < ev.created_at:
                time_sent_dt = ev.created_at
            
        latency_sec = None
        if ev.status in ('sent', 'failed') and time_sent_dt and ev.created_at:
            latency_sec = max(0.0, (time_sent_dt - ev.created_at).total_seconds())
            # Promediar solo si no hubo reintentos (happy path real) y no es un outlier (> 5 min)
            if getattr(ev, 'retry_count', 0) == 0 and latency_sec <= 300.0:
                total_latency_seconds += latency_sec
                latency_samples += 1
            
        if ev.status in ('sent', 'failed') and rc_latency_val is not None:
            total_rc_latency_seconds += rc_latency_val
            rc_latency_samples += 1

        transmission_latency_sec = None
        if ev.date and ev.created_at:
            created_naive = ev.created_at.replace(tzinfo=None)
            transmission_latency_sec = max(0.0, round((created_naive - ev.date).total_seconds(), 2))
            
        # Determinar reintentos directamente desde las columnas de base de datos
        retry_count = ev.retry_count or 0
        next_retry_in_sec = 0
        if ev.next_retry_at:
            now_naive = datetime.now()
            next_retry_naive = ev.next_retry_at.replace(tzinfo=None)
            if next_retry_naive > now_naive:
                next_retry_in_sec = max(0, int((next_retry_naive - now_naive).total_seconds()))
        # Recuperar offset del proveedor
        tz_offset = provider_tz_offsets.get(f"{getattr(ev, 'provider_name', '')}_{getattr(ev, 'env', '')}", 0)
        
        # Calcular fechas locales compensadas
        time_received_local = ev.created_at + timedelta(hours=tz_offset)
        device_date_local = ev.date + timedelta(hours=tz_offset) if getattr(ev, 'date') and ev.date else None
            
        recent_list.append({
            "id": ev.id,
            "chassis": ev.chassis_number,
            "status": ev.status,
            "time": (ev.updated_at or ev.created_at).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3] + " (UTC)",
            "time_received": time_received_local.strftime("%Y-%m-%d %H:%M:%S.%f")[:-3] + (" (Local)" if tz_offset != 0 else " (UTC)"),
            # v1.9.11: cada estado dice lo que pasó; antes un simulado decía "Fallido".
            "time_sent": _hora_o_estado(ev, time_sent_dt),
            "time_received_rc": _hora_o_estado(ev, time_received_rc_dt),
            "latency_sec": round(latency_sec, 3) if latency_sec is not None else None,
            "rc_latency_sec": round(rc_latency_val, 3) if rc_latency_val is not None else None,
            "transmission_latency_sec": transmission_latency_sec,
            "rc_response": getattr(ev, 'rc_response', ""),
            "provider": getattr(ev, 'provider_name', "N/A").upper(),
            "env": getattr(ev, 'env', "N/A").upper(),
            "device_date": device_date_local.strftime("%Y-%m-%d %H:%M:%S") + (" (Local)" if tz_offset != 0 else " (UTC)") if device_date_local else "N/A",
            # None = el proveedor no mide velocidad: el panel muestra N/A. A RC
            # le llega "0", que es lo que pide el contrato.
            "speed": getattr(ev, 'speed', None),
            # v1.9.10: cómo se estimó la velocidad (Tive, con su interruptor).
            "velocidad_detalle": _detalle_velocidad(ev),
            # "is not None": una latitud 0 es un dato real, no "Sin GPS".
            # v1.9.11: sin latitud ni longitud = aceptado sin posición (Tive no
            # pudo ubicar el equipo): a RC fue "0", en la cola quedó NULL.
            "coords": (f"{ev.latitude}, {ev.longitude}"
                       if getattr(ev, 'latitude', None) is not None and getattr(ev, 'longitude', None) is not None
                       else contrato.texto_sin_posicion(getattr(ev, 'provider_name', None))
                       if contrato.es_sin_posicion(ev) else "Sin GPS"),
            "sin_posicion": contrato.es_sin_posicion(ev),
            # v1.9.13: la posición es la de otro equipo (un sello con la de su
            # tracker): de cuál, qué lectura y con cuánta diferencia.
            "posicion_origen": _posicion_origen(ev),
            # Tres estados: un dato que el proveedor no mide no es "apagado".
            "ignition": ("N/A" if getattr(ev, 'ignition', None) is None
                         else "ON" if ev.ignition else "OFF"),
            "code": getattr(ev, 'code', "N/A"),
            # Alarma, alerta o cambio de estado: el panel lo etiqueta.
            "es_evento": bool(getattr(ev, 'es_evento', False)),
            # v1.9.13 (B): alerta que salió sin posición: RC la acepta y la descarta.
            "alerta_sin_posicion": bool(getattr(ev, 'es_evento', False)) and contrato.es_sin_posicion(ev),
            "course": getattr(ev, 'course', None),
            "altitude": getattr(ev, 'altitude', None),
            "temperature": getattr(ev, 'temperature', None),
            "battery": getattr(ev, 'battery', None),
            "odometer": getattr(ev, 'odometer', None),
            "humidity": getattr(ev, 'humidity', None),
            "shipment": getattr(ev, 'shipment', None),
            "serial": getattr(ev, 'serial_number', None),
            "job_id": getattr(ev, 'job_id', None),
            "retry_count": retry_count,
            "next_retry_in_sec": next_retry_in_sec,
            
            # Lo que se manda a RC, armado por la MISMA función que el envío
            # real. Antes este bloque tenía su propia versión y mostraba datos
            # que RC nunca recibía. Ver rc_soap.construir_evento_rc.
            "rc_format": _formato_rc(ev),
            # v1.9.11: lo que el cliente SOAP le ENTREGÓ a zeep, guardado al
            # enviar (en simulado, lo que se habría enviado). None = el evento
            # todavía no se intentó o es de antes de v1.9.11.
            "rc_payload": _payload_enviado(ev),
            "raw_data": ev.raw_data
        })

    avg_latency = round(total_latency_seconds / latency_samples, 3) if latency_samples > 0 else 0
    avg_rc_latency = round(total_rc_latency_seconds / rc_latency_samples, 3) if rc_latency_samples > 0 else 0

    push_stats = get_push_stats(provider_filter)
    # Incluir stats por proveedor para filtrado client-side
    claves_push = list(push_latency_store.keys())
    push_per_provider = {
        # list() sobre las claves: record_push_latency puede insertar una
        # clave nueva mientras esto corre, y ahí saltaba
        # "dictionary changed size during iteration".
        k: get_push_stats(k) for k in claves_push
    }
    # B-17 (v1.9.9): también por integración (sus entornos juntos). El filtro
    # del panel es por integración y buscaba "tive", pero solo existía
    # "tive:prod": nunca la encontraba y mostraba el total global.
    for integracion in {k.split(":")[0] for k in claves_push}:
        push_per_provider.setdefault(integracion, get_push_stats(integracion))

    return {
        "pending": total_pending,
        "sent": total_sent,
        "failed": total_failed,
        # v1.9.10: la tarjeta "Fallidos". El número grande es lo que está en
        # 'failed' ahora (baja al recuperarlos); debajo, los fallos acumulados
        # de hoy y los recuperados hoy con el reintento manual.
        "fallidos_ahora": total_failed_now,
        "fallidos_hoy": total_failed,
        "recuperados_hoy": total_recovered,
        "retries": total_retries,
        "avg_latency_sec": avg_latency,
        "avg_rc_latency_sec": avg_rc_latency,
        "push_stats":              push_stats,
        "push_per_provider":       push_per_provider,
        "push_sla_target_ms":      PUSH_SLA_MS,
        "provider_health":         get_health_snapshot(),
        # Proveedores en modo simulado: el frontend muestra un banner permanente.
        # Sin esto, el dashboard informa "ENVIADO" para eventos que nunca salieron.
        "mock_providers":          _get_mock_providers(),
        "recent": recent_list,
        "throughput": throughput_per_provider,
        "all_providers": list(set([p.provider_name for p in providers])),
        "rc_circuit_state": _rc_circuit_breaker.state,
        "rc_failure_count": _rc_circuit_breaker._failure_count
    }


@router.get("/api/stats")
async def get_stats(
    status_filter: str = Query(None, alias="status"),
    provider_filter: str = Query(None, alias="provider"),
    solo_eventos: bool = Query(False, description="Solo alarmas y alertas, sin reportes de posición"),
    _: None = Depends(verify_dashboard_auth)
):
    return await get_stats_data(status_filter, provider_filter, solo_eventos)

_sse_clients: list[asyncio.Queue] = []

async def broadcast_loop():
    """Corre en background: 1 query/2s → push a todos los clientes SSE."""
    while True:
        await asyncio.sleep(2)
        if not _sse_clients:
            continue
        try:
            data = await get_stats_data()
            payload = f"data: {json.dumps(data)}\n\n"
            for q in _sse_clients:
                await q.put(payload)
        except Exception as e:
            import traceback
            logger.error(f"Error in broadcast_loop: {e}\n{traceback.format_exc()}")

@router.get("/api/stats/stream")
async def stats_stream(request: Request, _=Depends(verify_dashboard_auth)):
    q = asyncio.Queue()
    _sse_clients.append(q)
    async def event_gen():
        try:
            while True:
                if await request.is_disconnected():
                    break
                payload = await asyncio.wait_for(q.get(), timeout=30)
                yield payload
        except Exception as e:
            logger.warning(f"Excepción capturada en dashboard: {e}")
        finally:
            if q in _sse_clients:
                _sse_clients.remove(q)
    return StreamingResponse(event_gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache",
                                      "X-Accel-Buffering": "no"})




@router.post("/api/integrations/{provider}/{env}/resync")
async def force_resync(provider: str, env: str, _=Depends(verify_dashboard_auth)):
    """
    Fuerza la resincronización inmediata del diccionario de una integración.

    Evita tener que esperar el intervalo de reintento (o reiniciar el servicio)
    después de corregir credenciales o URLs desde el panel de configuración.
    Es transversal: sirve para cualquier proveedor con diccionario habilitado.
    """
    ok = request_resync(provider, env)
    if not ok:
        raise HTTPException(
            status_code=404,
            detail=f"No hay un worker activo para {provider}/{env}. "
                   f"Verificá que la integración esté habilitada."
        )
    return {"status": "ok", "message": f"Resincronización solicitada para {provider}/{env}."}


# ─── Consola de logs en vivo ────────────────────────────────────────────────
# Evita tener que entrar por SSH al servidor para diagnosticar. Los valores
# sensibles (tokens, firmas, contraseñas) se enmascaran en log_stream antes de
# salir del backend.

@router.get("/api/logs/recent")
async def logs_recent(
    n: int = Query(200, ge=1, le=2000),
    level: str = Query(None, description="Nivel mínimo: DEBUG, INFO, WARNING, ERROR"),
    _=Depends(verify_dashboard_auth),
):
    """
    Últimas N líneas del log, opcionalmente filtradas por nivel mínimo.

    El filtro se aplica sobre el archivo completo: pedir los últimos errores
    debe encontrarlos aunque hayan ocurrido hace rato y ya no estén entre las
    últimas líneas escritas.
    """
    return {"logs": read_recent(n, min_level=level)}


@router.get("/api/logs/stream")
async def logs_stream(request: Request, _=Depends(verify_dashboard_auth)):
    """Stream SSE de las líneas nuevas del log a medida que se escriben."""

    async def event_generator():
        try:
            async for registro in tail_log():
                if await request.is_disconnected():
                    break
                yield f"data: {json.dumps(registro, ensure_ascii=False)}\n\n"
        except asyncio.CancelledError:
            pass

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ─── Mantenimiento de bases de datos ────────────────────────────────────────
# La cola SQLite crece durante el día y solo se purga en el intervalo
# configurado. Bajo carga sostenida (una prueba de certificación de 24h genera
# millones de eventos) conviene poder ver el tamaño real y forzar la purga sin
# esperar al próximo ciclo.

def _espacio_recuperable_mb(ruta: str) -> float:
    """
    MB que devolvería un VACUUM: páginas marcadas como libres dentro del
    archivo.

    SQLite no encoge al borrar filas: marca las páginas como reutilizables y el
    archivo conserva su tamaño. Por eso una integración puede mostrar 406 MB
    con cero eventos, que sin este dato parece un error de conteo.
    """
    import sqlite3

    try:
        conn = sqlite3.connect(ruta, timeout=5.0)
        try:
            libres = conn.execute("PRAGMA freelist_count").fetchone()[0]
            tam_pagina = conn.execute("PRAGMA page_size").fetchone()[0]
            return round((libres * tam_pagina) / (1024 * 1024), 2)
        finally:
            conn.close()
    except Exception:
        # No poder consultarlo no es un error que deba romper el panel.
        return 0.0


@router.get("/api/maintenance/db-stats")
async def db_stats(_=Depends(verify_dashboard_auth)):
    """
    Tamaño en disco y conteo de eventos por integración.

    Todo el trabajo va a un hilo aparte: abre una conexión por base, cuenta por
    estado, cuenta lo purgable y consulta el espacio libre. Hacerlo en el bucle
    de eventos lo bloqueaba durante toda la consulta, y el panel la pide cada
    60 segundos — con tráfico entrando, eso se traduce en latencia de recepción.
    """
    return await asyncio.to_thread(_db_stats_sync)


def _db_stats_sync():
    import glob
    from app.models.db_models import NormalizedRCEvent

    resultado = []
    # El corte de retención es el mismo que aplica la purga: así lo que el
    # panel promete borrar coincide con lo que el botón borra de verdad.
    try:
        from app.worker.processor import obtener_parametros_rc
        horas_retencion = obtener_parametros_rc()["retencion_horas"]
    except Exception:
        horas_retencion = 2
    corte = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=horas_retencion)

    from app.database import es_base_de_cola

    for ruta in sorted(glob.glob("./db/*/*.db")):
        rel = os.path.relpath(ruta, "./db").replace("\\", "/")
        partes = rel.split("/")
        if len(partes) != 2:
            continue
        # Solo colas (v1.9.8). Una base de estado (la de Tive) no tiene eventos
        # para purgar, y abrirla con get_session() le crearía una tabla de cola.
        if not es_base_de_cola(ruta):
            continue
        provider, archivo = partes[0], partes[1]
        env = archivo.replace(".db", "")

        # Los archivos -wal y -shm también ocupan disco y pueden ser grandes
        tamano = 0
        for sufijo in ("", "-wal", "-shm"):
            try:
                tamano += os.path.getsize(ruta + sufijo)
            except OSError:
                pass

        conteos = {"pending": 0, "processing": 0, "sent": 0, "failed": 0, "simulado": 0}
        total = 0
        try:
            db = get_session(provider, env)
            try:
                filas = (
                    db.query(NormalizedRCEvent.status, func.count(NormalizedRCEvent.id))
                    .group_by(NormalizedRCEvent.status)
                    .all()
                )
                for estado, n in filas:
                    conteos[estado] = n
                    total += n
            finally:
                db.close()
        except Exception as e:
            logger.warning(f"No se pudo contar eventos de {rel}: {e}")

        # Lo purgable es lo ya despachado que ADEMÁS superó la retención. Antes
        # esto contaba todo lo despachado sin mirar la antigüedad: el panel
        # decía "1.945 purgables", se apretaba Purgar y no se borraba casi
        # nada, porque purge_provider_events solo toca lo que pasó el corte.
        # Un número que promete más de lo que cumple es peor que no tenerlo.
        purgables = 0
        try:
            db = get_session(provider, env)
            try:
                purgables = (
                    db.query(func.count(NormalizedRCEvent.id))
                    .filter(
                        NormalizedRCEvent.status.in_(ESTADOS_TERMINADOS),
                        NormalizedRCEvent.updated_at < corte,
                    )
                    .scalar()
                ) or 0
            finally:
                db.close()
        except Exception as e:
            logger.warning(f"No se pudo contar lo purgable de {rel}: {e}")

        # Espacio que devolvería un VACUUM: páginas libres dentro del archivo.
        # Es lo que explica un archivo de 406 MB con cero eventos — SQLite no
        # encoge al borrar. Sin este dato, ese caso parece un misterio.
        recuperable_mb = _espacio_recuperable_mb(ruta)

        resultado.append({
            "provider": provider,
            "env": env,
            "path": rel,
            "size_mb": round(tamano / (1024 * 1024), 2),
            "total_events": total,
            "by_status": conteos,
            "purgeable": purgables,
            "reclaimable_mb": recuperable_mb,
        })

    resultado.sort(key=lambda x: x["size_mb"], reverse=True)
    return {
        "databases": resultado,
        "total_mb": round(sum(d["size_mb"] for d in resultado), 2),
    }


@router.post("/api/maintenance/purge/{provider}/{env}")
async def purge_now(provider: str, env: str, ignorar_retencion: bool = False,
                    _=Depends(verify_dashboard_auth)):
    """
    Purga una integración a pedido, sin esperar el intervalo configurado.

    Solo elimina eventos ya despachados (sent/failed) y respalda a JSONL antes
    de borrar. Los pendientes y los que están en proceso no se tocan nunca.

    Con `ignorar_retencion` alcanza además lo despachado que todavía no cumplió
    el plazo. Es una decisión explícita del operador para liberar disco en el
    momento: como respalda antes y solo toca lo ya enviado, no hay pérdida.
    """
    if not re.match(r"^[a-zA-Z0-9_]+$", provider) or not re.match(r"^[a-zA-Z0-9_]+$", env):
        raise HTTPException(status_code=400, detail="Proveedor o entorno inválido")

    from app.database import es_base_de_cola
    from app.worker.processor import purge_provider_events

    ruta = os.path.join("db", provider, f"{env}.db")
    # Solo se purga una cola (v1.9.8). Una base de estado, o una que no existe
    # (get_session la crearía vacía), se rechaza sin abrirla.
    if not await asyncio.to_thread(es_base_de_cola, ruta):
        logger.warning(f"Purga rechazada: {provider}/{env} no es una base de cola de eventos.")
        raise HTTPException(status_code=400,
                            detail=f"{provider}/{env} no es una base de cola de eventos: no se purga.")
    antes_mb = _tamano_db_mb(ruta)

    logger.info(f"Purga manual solicitada para {provider}/{env} desde el panel.")
    try:
        await purge_provider_events(provider, env, ignorar_retencion=ignorar_retencion)
    except Exception as e:
        logger.error(f"Error en purga manual de {provider}/{env}: {e}")
        raise HTTPException(status_code=500, detail=f"Error durante la purga: {e}")

    # SQLite no devuelve al sistema el espacio de las filas borradas: marca las
    # páginas como reutilizables y el archivo conserva su tamaño. Tras una purga
    # grande eso deja el disco ocupado sin motivo, y en una prueba de 24 horas
    # de carga sostenida esa diferencia son varios GB.
    try:
        await asyncio.to_thread(_vacuum_db, ruta, provider, env)
    except Exception as e:
        # El VACUUM es una optimización: si falla, la purga ya ocurrió igual.
        logger.warning(f"No se pudo compactar {provider}/{env}: {e}")

    despues_mb = _tamano_db_mb(ruta)
    return {
        "status": "ok",
        "message": f"Purga ejecutada para {provider}/{env}.",
        "size_before_mb": antes_mb,
        "size_after_mb": despues_mb,
        "freed_mb": round(max(antes_mb - despues_mb, 0), 2),
    }


def _tamano_db_mb(ruta: str) -> float:
    """Tamaño del archivo más sus auxiliares -wal y -shm."""
    total = 0
    for sufijo in ("", "-wal", "-shm"):
        try:
            total += os.path.getsize(ruta + sufijo)
        except OSError:
            pass
    return round(total / (1024 * 1024), 2)


def _vacuum_db(ruta: str, provider: str, env: str) -> float:
    """
    Compacta el archivo para devolver al sistema el espacio de las filas
    borradas.

    VACUUM necesita acceso exclusivo, y con tráfico continuo ese momento no
    llega nunca: la conexión fallaba de inmediato con "database is locked"
    porque se abría sin timeout. Ahora espera un rato a que el archivo quede
    libre, y si no lo consigue recurre a la compactación incremental, que no
    exige exclusividad aunque libere menos de una vez.

    Que falle no invalida la purga: el borrado ya ocurrió y el espacio queda
    disponible para reutilizarse dentro del mismo archivo.
    """
    import sqlite3

    if not os.path.exists(ruta):
        return 0.0

    antes = _tamano_db_mb(ruta)
    conn = None
    try:
        # 30 s de espera antes de rendirse: suficiente para colarse entre los
        # lotes de escritura sin bloquear la petición del panel demasiado.
        conn = sqlite3.connect(ruta, timeout=30.0)
        conn.execute("PRAGMA busy_timeout=30000")
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            conn.execute("VACUUM")
            conn.commit()
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.OperationalError as e:
            if "locked" not in str(e).lower():
                raise
            # Sin exclusividad: se compacta de a poco, sin bloquear a nadie.
            logger.info(
                f"[{provider}-{env}] La base está en uso; se compacta de forma "
                f"incremental en lugar de esperar a que quede libre."
            )
            conn.execute("PRAGMA auto_vacuum=INCREMENTAL")
            conn.execute("PRAGMA incremental_vacuum")
            conn.commit()
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        if conn is not None:
            conn.close()

    liberado = antes - _tamano_db_mb(ruta)
    if liberado > 0.01:
        logger.info(f"VACUUM en {provider}/{env}: {liberado:.2f} MB liberados en disco.")
    return round(max(liberado, 0), 2)


@router.get("/api/logs/level")
async def logs_level_get(_=Depends(verify_dashboard_auth)):
    """Nivel de logging vigente en el proceso."""
    return get_current_levels()


@router.post("/api/logs/level")
async def logs_level_set(
    level: str = Query(..., description="DEBUG, INFO, WARNING o ERROR"),
    libs: str = Query(None, description="Nivel de librerías de terceros"),
    _=Depends(verify_dashboard_auth),
):
    """
    Cambia el nivel de logging del proceso sin reiniciar el contenedor.

    Permite diagnosticar en producción sin acceso al servidor. El cambio no se
    persiste: al reiniciar vuelve a lo configurado en el entorno, de modo que un
    DEBUG olvidado no quede activo indefinidamente llenando el disco.
    """
    try:
        return set_runtime_level(level, libs)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/api/metrics/queue-wait")
async def queue_wait(_=Depends(verify_dashboard_auth)):
    """
    Espera en la cola de ingesta: el tiempo entre recibir un evento y guardarlo.

    Es lo que revela si el consumidor sigue el ritmo. El tiempo de respuesta del
    endpoint no sirve para eso: responde apenas encola.
    """
    from app.core.queue_metrics import obtener_estadisticas
    from app.core.auth_alerts import resumen_actual

    return {
        "schmitz": obtener_estadisticas("schmitz"),
        "rechazos_auth": resumen_actual(),
    }


@router.get("/api/diagnostico/latencia")
async def diagnostico_latencia(
    provider: str | None = None,
    env: str | None = None,
    _=Depends(verify_dashboard_auth),
):
    """
    Desglose de latencia por tramo dentro del hub.

    Responde en qué tramo se va el tiempo de una petición de recepción.

    IMPORTANTE para leer bien estos números: solo cubren lo que ocurre DENTRO
    del proceso. La red, el TLS y el proxy no son observables desde acá. Lo que
    el proveedor mida por encima de este total es, por descarte, infraestructura.
    """
    from app.core import latencia

    datos = latencia.desglose(provider, env)
    return {
        **datos,
        "integraciones": latencia.integraciones_medidas(),
        # El tramo que el cronómetro no puede ver: cuánto se atrasa el bucle
        # antes de que la petición llegue al handler.
        "retraso_bucle": latencia.retraso_bucle(),
        "nota": (
            "Estos tramos miden solo lo que ocurre dentro del hub. La red, el "
            "TLS y nginx quedan afuera y no son medibles desde el proceso: lo "
            "que el proveedor reporta menos el 'Total dentro del hub' es "
            "infraestructura."
        ),
        "nota_alcance": (
            "El total mide el trabajo del proceso. La diferencia contra la "
            "latencia que reporte el proveedor corresponde a red, TLS y proxy."
        ),
        }


@router.get("/api/diagnostico/latencia/csv")
async def exportar_latencia_csv(
    provider: str | None = None,
    env: str | None = None,
    _=Depends(verify_dashboard_auth),
):
    """
    Descarga el desglose como CSV, para adjuntar como evidencia.

    Trae las dos tablas en un solo archivo: los tramos y la distribución. Un
    promedio solo no alcanza para discutir una certificación; la distribución
    muestra qué porcentaje cumplió y dónde están los picos.
    """
    import csv
    import io as _io

    from app.core import latencia

    d = latencia.desglose(provider, env)
    buffer = _io.StringIO()
    w = csv.writer(buffer, delimiter=";")

    etiqueta = f"{provider or 'todos'}/{env or 'todos'}"
    w.writerow(["Desglose de latencia del hub"])
    w.writerow(["Integracion", etiqueta])
    w.writerow(["Generado", datetime.now(timezone.utc).isoformat()])
    w.writerow(["Peticiones medidas", d["muestras"]])
    w.writerow(["Umbral SLA (ms)", d["sla_ms"]])
    w.writerow(["Bajo el umbral (%)", d["bajo_sla_pct"]])
    w.writerow([])
    w.writerow(["NOTA: estos tramos miden solo lo que ocurre dentro del hub. "
                "La red, el TLS y nginx quedan afuera."])
    w.writerow([])

    w.writerow(["Tramo", "Promedio (ms)", "Mediana (ms)", "p95 (ms)",
                "Peor (ms)", "Mejor (ms)", "Peticiones"])
    for t in d["tramos"]:
        w.writerow([t["etiqueta"], t["promedio_ms"], t["mediana_ms"], t["p95_ms"],
                    t["peor_ms"], t.get("mejor_ms", ""), t["muestras"]])

    w.writerow([])
    w.writerow(["Distribucion del total", "Peticiones", "Porcentaje"])
    for b in d["distribucion"]:
        w.writerow([b["tramo"], b["peticiones"], b["porcentaje"]])

    w.writerow([])
    w.writerow(["Evolucion por hora (UTC)", "Peticiones", "Promedio (ms)",
                "Peor (ms)", "Bajo el umbral (%)"])
    for h in d.get("por_hora", []):
        w.writerow([h["hora"], h["peticiones"], h["promedio_ms"],
                    h["peor_ms"], h["bajo_sla_pct"]])

    w.writerow([])
    w.writerow(["Retraso del bucle de eventos"])
    rb = latencia.retraso_bucle()
    w.writerow(["Promedio (ms)", rb["promedio_ms"]])
    w.writerow(["Peor (ms)", rb["peor_ms"]])
    w.writerow(["Sondeos", rb["sondeos"]])
    w.writerow(["Veredicto", rb["veredicto"]])

    nombre = f"latencia_{(provider or 'todos')}_{(env or 'todos')}_{datetime.now().strftime('%Y-%m-%d')}.csv"
    return StreamingResponse(
        io.BytesIO(("\ufeff" + buffer.getvalue()).encode("utf-8")),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{nombre}"'},
    )


@router.post("/api/diagnostico/latencia/reiniciar")
async def reiniciar_diagnostico_latencia(_=Depends(verify_dashboard_auth)):
    """Descarta las muestras acumuladas para empezar a medir de cero."""
    from app.core import latencia

    latencia.limpiar()
    return {"ok": True, "mensaje": "Muestras de latencia reiniciadas."}


@router.get("/api/diagnostico/descartes")
async def diagnostico_descartes(limite: int = 100, _=Depends(verify_dashboard_auth)):
    """
    Lo que no se envió a RC: conteo por integración, origen y motivo, y los
    últimos descartes con hora, equipo, envío, motivo y AlertId.

    Cubre el filtro de admisión, la validación del contrato y el módulo de
    Tive. Antes solo quedaban en consola y un reinicio se los llevaba.
    """
    from app.core import descartes

    return await asyncio.to_thread(descartes.consultar, limite)


@router.get("/api/diagnostico/red-seguridad")
async def diagnostico_red_seguridad(_=Depends(verify_dashboard_auth)):
    """
    Estado de la red de seguridad por integración.

    Un reintento que nunca progresa es un problema silencioso: por eso se
    expone la antigüedad del más viejo y no solo cuántos hay.
    """
    from app.core import safety_net

    integraciones = []
    for provider, env in safety_net.integraciones_con_pendientes():
        est = safety_net.estado(provider, env)
        est.update({"provider": provider, "env": env})
        integraciones.append(est)

    total_pendientes = sum(i["pendientes"] for i in integraciones)
    total_cuarentena = sum(i["en_cuarentena"] for i in integraciones)
    mas_viejo = max(
        (i["antiguedad_mas_viejo_seg"] or 0 for i in integraciones), default=0
    )

    return {
        "integraciones": integraciones,
        "total_pendientes": total_pendientes,
        "total_en_cuarentena": total_cuarentena,
        "antiguedad_mas_viejo_seg": mas_viejo,
        # El aviso que importa: pendientes que no bajan significan que el
        # reintentador no está progresando.
        "alerta": mas_viejo > 300,
    }


# v1.9.13 (B): alertas sin posición de las últimas 24 h. Se monta acá y no en
# main.py, que no se toca en esta versión.
from app.api.routers import alertas_sin_posicion_api  # noqa: E402
router.include_router(alertas_sin_posicion_api.router)
