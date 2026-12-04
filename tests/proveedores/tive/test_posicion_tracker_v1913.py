"""
v1.9.13 · Punto D — un sello sin posición toma la posición REAL de su tracker.

Caso real, anonimizado (tests/fixtures/tive_corte_de_sello_2026-12-01.jsonl):
el corte de sello (SealTampered) de un sello A2A2A2… del 01/12 a las 17:00:39
UTC, sin Location, llegó dos veces con AlertId y disparador distintos. Su
tracker (ParentDeviceId en AlertValue) tenía una lectura wifi a las 16:40:39
y ninguna con coordenadas después hasta las 17:40. Sin esto, RC lo recibía con
latitud y longitud "0" y lo descartaba: nunca llegó a SIMON.

Se EJECUTA: módulo, base de estado, endpoint, cola, worker, cliente SOAP del
hub y el sobre serializado contra el WSDL real de RC; el panel con su JS real.
"""
import copy
import json
import logging
import shutil
import sqlite3
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from app.core import posicion_vinculada
from app.providers.tive import estado, modulo
from tests.proveedores.tive.test_v192_tive import _post, app_tive  # noqa: F401
from tests.proveedores.tive.test_velocidad_v1910 import _opciones_tive
from tests.rc import rc_falso

RAIZ = Path(__file__).resolve().parents[3]
FIXTURE = RAIZ / "tests" / "fixtures" / "tive_corte_de_sello_2026-12-01.jsonl"
CRUDOS = [json.loads(l) for l in FIXTURE.read_text(encoding="utf-8").splitlines() if l.strip()]
TRACKER_CON_POSICION, TRACKER_SIN_POSICION, SELLO_A, SELLO_B = (r["payload"] for r in CRUDOS)

IMEI, TRACKER, SELLO = "860000000000001", "T0000001", "A2A2A2000001"
LAT, LON = -1.750899, -79.423326
CORTE = datetime(2026, 12, 1, 17, 0, 39, tzinfo=timezone.utc)
LOGGER = "app.providers.tive.modulo"


@pytest.fixture(autouse=True)
def estado_aislado(tmp_path, monkeypatch):
    estado.cerrar_todo()
    monkeypatch.setattr(estado, "DIRECTORIO", str(tmp_path / "estado_tive"))
    modulo._metodos_avisados.clear()
    yield
    estado.cerrar_todo()
    modulo._metodos_avisados.clear()


_iid = [0]


def _procesar(payload, opciones=None):
    _iid[0] += 1
    return modulo.procesar(copy.deepcopy(payload), "prod", opciones or {}, f"pt-{_iid[0]}")


def _lectura(delta: timedelta, lat=LAT, lon=LON, metodo="wifi", imei=IMEI, nombre=TRACKER):
    """Una posición del tracker a `delta` del corte de sello."""
    p = copy.deepcopy(TRACKER_CON_POSICION)
    momento = CORTE + delta
    p["EntryTimeUtc"] = momento.strftime("%Y-%m-%dT%H:%M:%SZ")
    p["EntryTimeEpoch"] = int(momento.timestamp() * 1000)
    p["Location"].update(Latitude=lat, Longitude=lon, LocationMethod=metodo)
    p["DeviceId"], p["DeviceName"] = imei, nombre
    p["Shipment"]["DeviceId"] = imei
    return p


def _sello(sin_parent=False, sin_principal=False, imeis=None):
    p = copy.deepcopy(SELLO_A)
    if sin_parent:
        p["AlertValue"] = '{"SealStatus":1}'
    if sin_principal:
        p["Shipment"]["DeviceId"] = None
    if imeis is not None:
        p["Shipment"]["DeviceIds"] = imeis + [SELLO]
    return p


def _min(m, s=0):
    return timedelta(minutes=m, seconds=s)


# ─── El caso real, con sus valores por defecto ───────────────────────────────

def test_fixture_real_el_corte_de_sello_sale_con_la_posicion_del_tracker(caplog):
    assert _procesar(TRACKER_CON_POSICION) == [], "la posición del tracker no se envía (por defecto)"
    with caplog.at_level(logging.INFO, logger=LOGGER):
        (ev,) = _procesar(SELLO_A)
    assert (ev.chassis_number, ev.code, ev.date) == (SELLO, "SealTampered", CORTE), "patente, código y fecha del sello"
    assert (ev.latitude, ev.longitude) == (LAT, LON), "la lectura real del tracker de las 16:40:39"
    assert ev.speed == 1.0 and ev.detalle_velocidad["motivo"] == "posicion_vinculada"
    o = ev.posicion_origen
    assert (o["equipo_id"], o["patente"], o["vinculo"], o["metodo"]) == (IMEI, TRACKER, "ParentDeviceId", "wifi")
    assert (o["momento_lectura"], o["diferencia_min"], o["sentido"], o["ventana_min"]) == (
        "2026-12-01T16:40:39+00:00", 20.0, "antes", 30)
    assert (o["lat"], o["lon"]) == (LAT, LON) and o["etiqueta"] == "tracker"
    assert "posición del tracker | sello=A2A2A2000001 SealTampered" in caplog.text


def test_la_segunda_recepcion_con_otro_alertid_sale_igual_como_en_v1912():
    """Dos disparadores del envío: AlertId y trigger distintos. v1.9.12 también mandaba las dos."""
    _procesar(TRACKER_CON_POSICION)
    (a,) = _procesar(SELLO_A)
    (b,) = _procesar(SELLO_B)
    assert (a.latitude, a.longitude) == (b.latitude, b.longitude) == (LAT, LON)


def test_el_tracker_sin_posicion_nunca_toma_la_de_nadie():
    _procesar(TRACKER_CON_POSICION)
    (ev,) = _procesar(TRACKER_SIN_POSICION, {"posiciones_equipos": True})
    assert ev.chassis_number == TRACKER and ev.latitude is None and ev.longitude is None
    assert ev.posicion_origen is None


def test_un_duplicado_no_repite_la_linea(caplog):
    _procesar(TRACKER_CON_POSICION)
    with caplog.at_level(logging.INFO, logger=LOGGER):
        assert len(_procesar(SELLO_A)) == 1
        assert _procesar(SELLO_A) == [], "misma alerta, otra recepción: duplicado"
    assert caplog.text.count("Sello sin posición → posición del tracker") == 1


# ─── Quién es el tracker del sello ───────────────────────────────────────────

def test_padre_desde_parent_device_id_aunque_el_envio_diga_otro():
    otro = "860000000000002"
    _procesar(_lectura(-_min(5), imei=otro, nombre="T0000002", lat=1.0, lon=1.0))
    _procesar(_lectura(-_min(20)))
    p = _sello(imeis=[otro, IMEI])
    p["Shipment"]["DeviceId"] = otro
    (ev,) = _procesar(p)
    assert ev.posicion_origen["vinculo"] == "ParentDeviceId" and ev.posicion_origen["equipo_id"] == IMEI


def test_padre_desde_shipment_device_id():
    _procesar(_lectura(-_min(20)))
    (ev,) = _procesar(_sello(sin_parent=True))
    assert ev.posicion_origen["vinculo"] == "Shipment.DeviceId" and (ev.latitude, ev.longitude) == (LAT, LON)


def test_un_shipment_device_id_que_no_es_imei_no_es_el_padre():
    """Shipment.DeviceId con el id del sello (no un IMEI): se busca en DeviceIds."""
    _procesar(_lectura(-_min(20)))
    sello = _sello(sin_parent=True, imeis=[IMEI])
    sello["Shipment"]["DeviceId"] = SELLO
    (ev,) = _procesar(sello)
    assert ev.posicion_origen["vinculo"] == "Shipment.DeviceIds" and ev.posicion_origen["equipo_id"] == IMEI


def test_padre_desde_el_unico_imei_del_envio():
    _procesar(_lectura(-_min(20)))
    (ev,) = _procesar(_sello(sin_parent=True, sin_principal=True, imeis=[IMEI]))
    assert ev.posicion_origen["vinculo"] == "Shipment.DeviceIds" and (ev.latitude, ev.longitude) == (LAT, LON)


def test_varios_trackers_sin_padre_declarado_no_hay_posicion(caplog):
    _procesar(_lectura(-_min(5)))
    with caplog.at_level(logging.WARNING, logger=LOGGER):
        (ev,) = _procesar(_sello(sin_parent=True, sin_principal=True, imeis=[IMEI, "860000000000002"]))
    assert ev.latitude is None and ev.posicion_origen is None
    assert ("[TIVE-prod] Sello SIN POSICIÓN: no se puede identificar su tracker (el envío tiene 2 trackers y "
            "el evento no dice cuál es el suyo) | sello=A2A2A2000001 SealTampered 2026-12-01 17:00:39 UTC | "
            "sale sin posición: RC la descarta") in caplog.text


# ─── Qué lectura se usa ──────────────────────────────────────────────────────

@pytest.mark.parametrize("delta, usada", [(-_min(8), True), (-_min(29), True), (-_min(30), True),
                                          (-_min(31), False), (_min(29), True), (_min(31), False)])
def test_ventana_de_30_minutos(delta, usada):
    _procesar(_lectura(delta))
    (ev,) = _procesar(SELLO_A)
    assert (ev.posicion_origen is not None) is usada
    assert (ev.latitude is None) is (not usada)


def test_gana_la_mas_cercana_antes_o_despues():
    _procesar(_lectura(-_min(25), lat=1.0, lon=1.0))
    _procesar(_lectura(_min(10), lat=2.0, lon=2.0))
    _procesar(_lectura(-_min(28), lat=3.0, lon=3.0))
    (ev,) = _procesar(SELLO_A)
    assert (ev.latitude, ev.posicion_origen["sentido"], ev.posicion_origen["diferencia_min"]) == (2.0, "después", 10.0)


def test_empate_gana_la_anterior():
    _procesar(_lectura(_min(10), lat=2.0, lon=2.0))
    _procesar(_lectura(-_min(10), lat=1.0, lon=1.0))
    (ev,) = _procesar(SELLO_A)
    assert ev.latitude == 1.0 and ev.posicion_origen["sentido"] == "antes"


def test_se_respeta_la_ventana_configurada():
    _procesar(_lectura(-_min(20)))
    (ev,) = _procesar(SELLO_A, {"ventana_posicion_padre_min": 10})
    assert ev.latitude is None
    estado.cerrar_todo()


def test_ventana_ancha_configurada():
    _procesar(_lectura(-_min(45)))
    (ev,) = _procesar(SELLO_A, {"ventana_posicion_padre_min": 60})
    assert ev.latitude == LAT and ev.posicion_origen["ventana_min"] == 60


@pytest.mark.parametrize("guardado", [4, 121, "30", 30.5, True, None])
def test_una_ventana_invalida_guardada_rige_la_por_defecto(guardado):
    assert modulo.opciones_efectivas({"ventana_posicion_padre_min": guardado})["ventana_posicion_padre_min"] == 30


def test_una_lectura_de_contenedor_no_cuenta():
    _procesar(_lectura(-_min(5), metodo="container", lat=9.0, lon=9.0))
    assert estado.posiciones_tracker("prod", IMEI) == []
    (ev,) = _procesar(SELLO_A)
    assert ev.latitude is None


def test_una_lectura_en_cero_cero_no_cuenta():
    _procesar(_lectura(-_min(5), lat=0.0, lon=0.0))
    (ev,) = _procesar(SELLO_A)
    assert ev.latitude is None


def test_la_lectura_de_una_alerta_del_tracker_tambien_cuenta():
    """La ShipmentStopped del tracker trae Location: es una lectura real."""
    alerta = copy.deepcopy(SELLO_A)
    alerta.update(DeviceId=IMEI, DeviceName=TRACKER, AlertType="ShipmentStopped", AlertValue="0")
    alerta["Alert"].update(DeviceId=IMEI, DeviceName=TRACKER, AlertType="ShipmentStopped")
    alerta["Location"].update(Latitude=LAT, Longitude=LON, LocationMethod="gps")
    alerta["EntryTimeUtc"] = (CORTE - _min(3)).strftime("%Y-%m-%dT%H:%M:%SZ")
    _procesar(alerta)
    (lectura,) = estado.posiciones_tracker("prod", IMEI)
    assert (lectura.metodo, lectura.patente) == ("gps", TRACKER)


# ─── La memoria del tracker ──────────────────────────────────────────────────

def test_la_memoria_se_llena_con_los_interruptores_apagados():
    apagados = {"posiciones_equipos": False, "velocidad_equipos": False, "alertas_trackers": False,
                "posicion_padre_sellos": False}
    _procesar(TRACKER_CON_POSICION, apagados)
    (lectura,) = estado.posiciones_tracker("prod", IMEI)
    assert (lectura.lat, lectura.lon, lectura.metodo, lectura.patente) == (LAT, LON, "wifi", TRACKER)
    assert lectura.momento == CORTE - _min(20)
    assert lectura.ingest_id.startswith("pt-")


def test_la_memoria_guarda_las_20_mas_recientes_por_tracker():
    for m in range(25):
        _procesar(_lectura(-_min(200 - m * 5)))
    lecturas = estado.posiciones_tracker("prod", IMEI)
    assert len(lecturas) == estado.POSICIONES_POR_TRACKER == 20
    assert lecturas[0].momento == CORTE - _min(200 - 5 * 5), "se olvidan las más viejas en el tiempo"


def test_la_tabla_nueva_solo_agrega_y_la_base_vieja_sigue(tmp_path, monkeypatch):
    """Una base de estado de v1.9.12 gana la tabla sin perder nada; v1.9.12 no la mira."""
    ruta = Path(estado.DIRECTORIO) / "prod_estado.db"
    ruta.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(ruta)
    con.execute("CREATE TABLE pares (device_id TEXT PRIMARY KEY, device_name TEXT NOT NULL, actualizado TEXT NOT NULL,"
                " origen TEXT NOT NULL DEFAULT 'webhook')")
    con.execute("INSERT INTO pares VALUES ('1', 'X1', 'hoy', 'webhook')")
    con.commit()
    con.close()
    assert estado.nombre_de("prod", "1") == "X1"
    tablas = {f[0] for f in sqlite3.connect(ruta).execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "posiciones_trackers" in tablas and "pares" in tablas


# ─── El interruptor ──────────────────────────────────────────────────────────

def test_por_defecto_encendido_con_ventana_de_30():
    efectivas = modulo.opciones_efectivas(None)
    assert efectivas["posicion_padre_sellos"] is True and efectivas["ventana_posicion_padre_min"] == 30


def test_apagado_es_v1912(caplog):
    _procesar(TRACKER_CON_POSICION)
    with caplog.at_level(logging.INFO, logger=LOGGER):
        (ev,) = _procesar(SELLO_A, {"posicion_padre_sellos": False})
    assert ev.latitude is None and ev.longitude is None and ev.speed is None
    assert ev.posicion_origen is None and ev.detalle_velocidad is None
    assert "Sello" not in caplog.text


def test_detalle_del_interruptor_en_que_se_envia_a_rc():
    d = modulo.DETALLE_INTERRUPTORES["posicion_padre_sellos"]
    assert d["grupo"] == "Qué se envía a RC" and d["titulo"] == "Sellos sin posición: usar la del tracker del envío"
    assert "Apagado: sale sin posición y RC la descarta." in d["ayuda"]
    assert "Es lo mismo que hacía el webhook directo de Tive a RC." in d["ayuda"]


# ─── Velocidad ───────────────────────────────────────────────────────────────

def test_con_la_velocidad_encendida_va_1_y_no_entra_al_historial():
    _procesar(TRACKER_CON_POSICION, {"velocidad_equipos": True})
    (ev,) = _procesar(SELLO_A, {"velocidad_equipos": True})
    assert ev.speed == 1.0 and ev.detalle_velocidad["motivo"] == "posicion_vinculada"
    assert ev.detalle_velocidad["texto"] == "no calculada: la posición es de otro equipo"
    assert estado.historial_velocidad("prod", SELLO) == [], "la posición del tracker no es del sello"


# ─── Las tres líneas de consola ──────────────────────────────────────────────

def test_linea_info_cuando_usa_la_posicion_del_tracker(caplog):
    _procesar(_lectura(-_min(8, 29), lat=-1.621083, lon=-79.443564, metodo="cell"))
    with caplog.at_level(logging.INFO, logger=LOGGER):
        _procesar(SELLO_A)
    (registro,) = [r for r in caplog.records if "Sello" in r.getMessage()]
    assert registro.levelno == logging.INFO
    assert registro.getMessage() == (
        "[TIVE-prod] Sello sin posición → posición del tracker | sello=A2A2A2000001 SealTampered "
        "2026-12-01 17:00:39 UTC | tracker=T0000001 (860000000000001) leída 16:52:10 UTC (8 min antes) | "
        "-1.621083, -79.443564 (cell)")


def test_linea_warning_sin_lectura_en_la_ventana(caplog):
    _procesar(_lectura(-_min(200)))
    with caplog.at_level(logging.INFO, logger=LOGGER):
        _procesar(SELLO_A)
    (registro,) = [r for r in caplog.records if "Sello" in r.getMessage()]
    assert registro.levelno == logging.WARNING
    assert registro.getMessage() == (
        "[TIVE-prod] Sello SIN POSICIÓN: el tracker no tiene lectura en ±30 min | sello=A2A2A2000001 "
        "SealTampered 2026-12-01 17:00:39 UTC | tracker=T0000001 (860000000000001), última lectura hace "
        "3 h 20 min | sale sin posición: RC la descarta")


def test_linea_warning_tracker_sin_lecturas(caplog):
    with caplog.at_level(logging.INFO, logger=LOGGER):
        _procesar(SELLO_A)
    (registro,) = [r for r in caplog.records if "Sello" in r.getMessage()]
    assert registro.levelno == logging.WARNING
    assert "el tracker no tiene lecturas con coordenadas guardadas" in registro.getMessage()
    assert "tracker=860000000000001" in registro.getMessage(), "sin par aprendido, el IMEI"


def test_linea_warning_sin_padre(caplog):
    with caplog.at_level(logging.INFO, logger=LOGGER):
        _procesar(_sello(sin_parent=True, sin_principal=True, imeis=[]))
    (registro,) = [r for r in caplog.records if "Sello" in r.getMessage()]
    assert registro.levelno == logging.WARNING
    assert "no se puede identificar su tracker (sin ParentDeviceId y sin tracker en el envío)" in registro.getMessage()


# ─── El mecanismo genérico (app/core/posicion_vinculada.py) ──────────────────

def test_el_mecanismo_no_sabe_nada_de_tive():
    fuente = (RAIZ / "app" / "core" / "posicion_vinculada.py").read_text(encoding="utf-8")
    codigo = "\n".join(l for l in fuente.splitlines() if not l.lstrip().startswith("#"))
    codigo = codigo.split('"""', 2)[2]   # sin el docstring del módulo
    for palabra in ("tive", "imei", "sello", "parentdeviceid", "shipment"):
        assert palabra not in codigo.lower(), palabra


@pytest.mark.parametrize("segundos, texto", [(8 * 60, "8 min"), (3 * 3600 + 20 * 60, "3 h 20 min"),
                                             (3600, "1 h"), (26 * 3600, "1 d 2 h"), (48 * 3600, "2 d")])
def test_duracion(segundos, texto):
    assert posicion_vinculada.duracion(segundos) == texto


def test_resolver_ignora_lecturas_en_cero_cero_y_sin_coordenadas():
    """El núcleo, por sí mismo (la memoria de Tive ya no guarda 0,0: dos defensas)."""
    vinculado = posicion_vinculada.Vinculado("1", "P1", "x")
    cero = posicion_vinculada.Lectura(CORTE - _min(1), 0.0, 0.0, "gps", "a", "P1")
    vacia = posicion_vinculada.Lectura(CORTE - _min(2), None, None, "gps", "b", "P1")
    buena = posicion_vinculada.Lectura(CORTE - _min(10), LAT, LON, "wifi", "c", "P1")
    assert posicion_vinculada.resolver(CORTE, vinculado, [cero, vacia], 30).estado == posicion_vinculada.SIN_LECTURAS
    r = posicion_vinculada.resolver(CORTE, vinculado, [cero, vacia, buena], 30)
    assert r.usada and r.lectura is buena and r.candidatas == 1


def test_resolver_sin_vinculado_y_aplicar_solo_si_se_uso():
    r = posicion_vinculada.resolver(CORTE, posicion_vinculada.Vinculado(motivo="x"), [], 30)
    assert r.estado == posicion_vinculada.SIN_VINCULADO and r.origen() is None
    with pytest.raises(ValueError):
        posicion_vinculada.aplicar(object(), r)


# ─── Endpoint, cola, worker, sobre SOAP y panel ──────────────────────────────

def _cola():
    from app.database import get_session
    from app.models.db_models import NormalizedRCEvent
    db = get_session("tive", "prod")
    try:
        return list(db.query(NormalizedRCEvent).order_by(NormalizedRCEvent.id))
    finally:
        db.close()


def test_cableado_hasta_el_sobre_soap_rc_payload_y_posicion_origen(app_tive, monkeypatch):
    _opciones_tive({}, use_mock=False)
    assert _post(app_tive, TRACKER_CON_POSICION).status_code == 200
    assert _post(app_tive, SELLO_A).status_code == 200
    (fila,) = _cola()
    assert (fila.chassis_number, fila.code, fila.latitude, fila.longitude, fila.speed) == (
        SELLO, "SealTampered", LAT, LON, 1.0)
    origen = json.loads(fila.posicion_origen)
    assert (origen["equipo_id"], origen["patente"], origen["diferencia_min"]) == (IMEI, TRACKER, 20.0)

    falso = rc_falso.instalar(monkeypatch)
    rc_falso.procesar_cola(monkeypatch, "tive", "prod")
    (enviado,) = falso.eventos()
    assert (enviado["asset"], enviado["code"], enviado["date"]) == (SELLO, "SealTampered", "2026-12-01T17:00:39")
    assert (enviado["latitude"], enviado["longitude"], enviado["speed"]) == ("-1.750899", "-79.423326", "1.0")
    assert "posicion_origen" not in enviado, "no viaja a RC"
    (nodo,) = falso.nodos()
    assert (nodo["latitude"], nodo["longitude"], nodo["asset"]) == ("-1.750899", "-79.423326", SELLO)
    (fila,) = _cola()
    assert fila.status == "sent"
    assert json.loads(fila.rc_payload) == enviado, "rc_payload: exactamente lo enviado"
    assert (origen["lat"], origen["lon"]) == (float(enviado["latitude"]), float(enviado["longitude"]))


def _node(entrada, tmp_path):
    if not shutil.which("node"):
        pytest.skip("Node no está disponible")
    e, s = tmp_path / "entrada.json", tmp_path / "salida.json"
    e.write_text(json.dumps(entrada), encoding="utf-8")
    p = subprocess.run(["node", str(RAIZ / "tools" / "panel" / "verificar_panel_v199.js"), str(e), str(s)],
                       capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert p.returncode == 0, p.stdout + p.stderr
    return json.loads(s.read_text(encoding="utf-8"))


def test_cableado_el_panel_muestra_la_posicion_del_tracker_js_real(app_tive, tmp_path):
    """Filas REALES de /api/stats → renderRecentTable, Enviado a RC y Trazabilidad REALES."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.api.routers import dashboard
    from app.core.auth import verify_dashboard_auth
    _opciones_tive({})
    _post(app_tive, TRACKER_CON_POSICION)
    _post(app_tive, SELLO_A)
    app = FastAPI()
    app.include_router(dashboard.router)
    app.dependency_overrides[verify_dashboard_auth] = lambda: None
    (fila,) = TestClient(app).get("/api/stats").json()["recent"]
    assert fila["posicion_origen"]["patente"] == TRACKER and fila["sin_posicion"] is False
    assert fila["alerta_sin_posicion"] is False and fila["coords"] == f"{LAT}, {LON}"
    globales = {"allRecentEvents": [fila], "currentStatusFilter": "all", "currentProviderFilter": "all",
                "currentLatencyFilter": "all", "currentSoloEventos": False, "expandedRows": []}
    r = _node({"globales": globales,
               "llamadas": [{"fn": "renderRecentTable"},
                            {"fn": "_contenidoTrazabilidad", "args": [fila]},
                            {"fn": "_contenidoEnviadoRC", "args": [fila]}]}, tmp_path)
    html = " ".join(r["elementos"]["recent-table-body"]["hijos"])
    assert 'class="etiqueta-posicion-vinculada"' in html
    assert "posición del tracker T0000001 · 20 min antes" in html
    assert "etiqueta-sin-posicion" not in html and "etiqueta-alerta-sin-posicion" not in html
    _, trazabilidad, enviado = r["resultados"]
    assert trazabilidad["posicion_origen"]["equipo_id"] == IMEI
    assert "posición del tracker T0000001 · 20 min antes (leída 2026-12-01 16:40:39 UTC, wifi" in enviado["nota"]


def test_cableado_la_red_de_seguridad_tambien_guarda_posicion_origen(app_tive):
    """Lo que se persiste desde la red de seguridad sale igual que por la recepción."""
    import asyncio
    from app.api.routers import dynamic_webhook
    _opciones_tive({})
    asyncio.run(dynamic_webhook.persistir_desde_red_de_seguridad(
        "tive", "prod", [(copy.deepcopy(TRACKER_CON_POSICION), "rs-1"), (copy.deepcopy(SELLO_A), "rs-2")]))
    (fila,) = _cola()
    assert (fila.chassis_number, fila.latitude, fila.longitude, fila.speed) == (SELLO, LAT, LON, 1.0)
    assert json.loads(fila.posicion_origen)["ingest_id"] == "rs-1"
