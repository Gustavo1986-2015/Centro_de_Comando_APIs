"""
v1.9.13 — Punto B: alertas que salen sin posición.

Un evento sin coordenadas va a RC con latitud y longitud "0"; RC responde OK y
lo descarta: no llega a SIMON. Para una ALERTA (código distinto del de
posición de su integración) es una alerta perdida. Se la hace visible:

  · consola: WARNING al encolarla y otra línea con el idJob al confirmarse;
  · panel: marcas en "Última actividad global", tarjeta y sección de las
    últimas 24 h con filtro por integración y CSV.

Leer y mostrar no cambia nada de lo que se envía. Transversal: sirve para un
módulo dedicado y para una integración del Integration Studio.
"""
import copy
import csv
import io
import json
import logging
import os
import shutil
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.core import alertas_sin_posicion as asp
from app.providers.tive import estado, modulo
from tests.proveedores.tive.test_v192_tive import SECRETO, _post, app_tive  # noqa: F401
from tests.proveedores.tive.test_velocidad_v1910 import _opciones_tive
from tests.rc import rc_falso
from tests.seguridad.test_dos_pasos_v1912 import AUTH, _activar, _pide_verificacion, hub, rapido, reloj  # noqa: F401

RAIZ = Path(__file__).resolve().parents[2]
FIXTURE = RAIZ / "tests" / "fixtures" / "tive_corte_de_sello_2026-12-01.jsonl"
CRUDOS = [json.loads(l) for l in FIXTURE.read_text(encoding="utf-8").splitlines() if l.strip()]
TRACKER_CON_POSICION, TRACKER_SIN_POSICION, SELLO_A, SELLO_B = (r["payload"] for r in CRUDOS)
SELLO = "A2A2A2000001"
LOGGER = "app.core.alertas_sin_posicion"


@pytest.fixture(autouse=True)
def aislado(tmp_path, monkeypatch):
    asp.invalidar_cache()
    estado.cerrar_todo()
    monkeypatch.setattr(estado, "DIRECTORIO", str(tmp_path / "estado_tive"))
    modulo._metodos_avisados.clear()
    yield
    estado.cerrar_todo()
    modulo._metodos_avisados.clear()
    asp.invalidar_cache()


def _ev(code, lat=None, lon=None, patente="X1", fecha=datetime(2026, 12, 1, 17, 0, 39)):
    return SimpleNamespace(code=code, latitude=lat, longitude=lon, chassis_number=patente, date=fecha, id=1)


def _avisos(caplog):
    return [r.getMessage() for r in caplog.records if r.name == LOGGER and r.levelno == logging.WARNING]


# ─── Clasificación ───────────────────────────────────────────────────────────

def test_codigos_de_posicion_por_camino():
    assert asp.codigos_de_posicion("schmitz") == {"Standard"}
    assert asp.codigos_de_posicion("tive") == {str(modulo.CODIGO_POSICION)} == {"1"}, "módulo dedicado: el que declara"
    estudio = {"base_mapping": {"chassis_number": "imei"}, "default_rule": {"rc_code": "77"}}
    assert asp.codigos_de_posicion("acme", estudio) == {"77"}, "Studio: el código de su regla base"
    assert asp.codigos_de_posicion("acme", {"base_mapping": {}}) == {"1"}, "Studio sin declaración: 1"
    assert asp.codigos_de_posicion("acme", None) == {"1"}


@pytest.mark.parametrize("ev,es_alerta", [
    (_ev("SealTampered"), True),
    (_ev("1"), False),                       # posición sin coordenadas: no es alerta
    (_ev(None), False),                      # sin código viaja "1": como posición
    (_ev(""), False),
    (_ev("SealTampered", -1.7, -79.4), False),   # con coordenadas
    (_ev("SealTampered", 0.0, 0.0), False),      # coordenadas que vinieron: no es "sin posición"
])
def test_clasificacion_modulo_dedicado(ev, es_alerta):
    assert asp.es_alerta_sin_posicion(ev, asp.codigos_de_posicion("tive")) is es_alerta


def test_clasificacion_schmitz():
    codigos = asp.codigos_de_posicion("schmitz")
    assert asp.es_alerta_sin_posicion(_ev("DoorAlarm"), codigos)
    assert not asp.es_alerta_sin_posicion(_ev("Standard"), codigos)
    assert asp.es_alerta_sin_posicion(_ev(None), codigos), "sin código viaja '1', que en Schmitz no es posición"


def test_clasificacion_integracion_del_studio_leida_de_la_base(config_aislada):
    from app.database import get_session
    from app.models.config_models import ProviderConfig
    db = get_session("system_config", "global")
    db.add(ProviderConfig(provider_name="acme", env="prod", provider_type="push",
                          mapping_schema={"base_mapping": {"chassis_number": "imei"}, "default_rule": {"rc_code": "77"}}))
    db.add(ProviderConfig(provider_name="otra", env="prod", provider_type="push", mapping_schema={"base_mapping": {}}))
    db.commit()
    db.close()
    assert asp.codigos_para("acme", "prod") == {"77"}
    assert asp.codigos_para("otra", "prod") == {"1"}
    assert asp.codigos_para("tive", "prod") == {"1"} and asp.codigos_para("schmitz", "prod") == {"Standard"}
    assert asp.es_alerta_sin_posicion(_ev("1"), asp.codigos_para("acme", "prod")), "en acme el '1' es alerta"
    assert not asp.es_alerta_sin_posicion(_ev("77"), asp.codigos_para("acme", "prod"))


def test_el_texto_del_evento():
    assert asp.texto_evento(_ev("SealTampered", patente=SELLO)) == f"{SELLO} SealTampered 2026-12-01 17:00:39 UTC"
    otra_zona = datetime(2026, 12, 1, 12, 0, 39, tzinfo=timezone(timedelta(hours=-5)))
    assert asp.texto_evento(_ev(None, patente=None, fecha=otra_zona)) == "sin patente 1 2026-12-01 17:00:39 UTC"
    assert asp.texto_evento(_ev("X", fecha=None)).endswith("sin fecha")


def test_los_avisos_nunca_fallan(caplog, monkeypatch):
    def rompe(*a, **k):
        raise RuntimeError("base caída")
    monkeypatch.setattr(asp, "codigos_para", rompe)
    caplog.set_level(logging.WARNING, logger=LOGGER)
    assert asp.avisar_encoladas("tive", "prod", [_ev("SealTampered")]) == 0
    assert asp.avisar_enviadas("tive", "prod", [_ev("SealTampered")], {}) == 0
    assert asp.avisar_encoladas("tive", "prod", [_ev("SealTampered", 1.0, 2.0)]) == 0, "con coordenadas ni consulta"


# ─── Consola: al encolar y al confirmarse el envío ───────────────────────────

def _texto_log(caplog):
    return "\n".join(r.getMessage() for r in caplog.records)


def _sin_secretos(texto):
    from app.services import rc_soap  # noqa: F401
    for secreto in (SECRETO, "token-de-prueba", os.environ.get("MASTER_ENC_KEY") or "§§",
                    os.environ["DASHBOARD_PASSWORD"], '"p"'):
        assert secreto not in texto, f"un secreto en el log: {secreto[:4]}…"
    for campo in ("AlertValue", "AccountId", "Shipment", "Latitude", "password", "rc_user"):
        assert campo not in texto


def test_consola_warning_al_encolar_y_linea_con_el_idjob_al_enviar(app_tive, monkeypatch, caplog):
    """Con D apagado el corte de sello sale sin posición: avisa al encolar y al confirmarse."""
    caplog.set_level(logging.INFO)
    _opciones_tive({"posicion_padre_sellos": False}, use_mock=False)
    assert _post(app_tive, SELLO_A).status_code == 200
    texto = f"{SELLO} SealTampered 2026-12-01 17:00:39 UTC"
    assert _avisos(caplog) == [f"[TIVE-prod] Alerta SIN POSICIÓN: {texto} — sale sin posición: RC la descarta"]

    caplog.clear()
    falso = rc_falso.instalar(monkeypatch)
    rc_falso.procesar_cola(monkeypatch, "tive", "prod")
    (enviado,) = falso.eventos()
    assert (enviado["latitude"], enviado["longitude"]) == ("0", "0"), "se envía igual que en v1.9.12"
    assert _avisos(caplog) == [f"[TIVE-prod] Alerta SIN POSICIÓN enviada a RC: {texto} — idJob 901: "
                               "RC la acepta y la descarta, no llega a SIMON"]
    _sin_secretos(_texto_log(caplog))


def test_consola_en_modo_simulado_lo_dice(app_tive, monkeypatch, caplog):
    caplog.set_level(logging.WARNING, logger=LOGGER)
    _opciones_tive({"posicion_padre_sellos": False}, use_mock=True)
    _post(app_tive, SELLO_A)
    caplog.clear()
    rc_falso.procesar_cola(monkeypatch, "tive", "prod")
    (linea,) = _avisos(caplog)
    assert linea.startswith(f"[TIVE-prod] Alerta SIN POSICIÓN simulada (modo simulado, no se llamó a RC): {SELLO} "
                            "SealTampered 2026-12-01 17:00:39 UTC — idJob falso ")


def test_consola_tambien_desde_la_red_de_seguridad(app_tive, caplog):
    import asyncio
    from app.api.routers import dynamic_webhook
    caplog.set_level(logging.WARNING, logger=LOGGER)
    _opciones_tive({"posicion_padre_sellos": False})
    asyncio.run(dynamic_webhook.persistir_desde_red_de_seguridad("tive", "prod", [(copy.deepcopy(SELLO_A), "rs-1")]))
    assert _avisos(caplog) == [f"[TIVE-prod] Alerta SIN POSICIÓN: {SELLO} SealTampered 2026-12-01 17:00:39 UTC — "
                               "sale sin posición: RC la descarta"]


def test_un_sello_con_la_posicion_del_tracker_no_avisa(app_tive, monkeypatch, caplog):
    caplog.set_level(logging.WARNING, logger=LOGGER)
    _opciones_tive({}, use_mock=False)
    _post(app_tive, TRACKER_CON_POSICION)
    _post(app_tive, SELLO_A)
    rc_falso.instalar(monkeypatch)
    rc_falso.procesar_cola(monkeypatch, "tive", "prod")
    assert _avisos(caplog) == []


def test_una_posicion_sin_coordenadas_no_es_alerta(caplog):
    caplog.set_level(logging.WARNING, logger=LOGGER)
    assert asp.avisar_encoladas("tive", "prod", [_ev("1"), _ev(None)]) == 0
    assert _avisos(caplog) == []


# ─── API ─────────────────────────────────────────────────────────────────────

AHORA = datetime.now(timezone.utc).replace(tzinfo=None)


def _sembrar():
    """
    tive/prod: alerta sin posición (enviada), posición sin coordenadas, alerta
    con coordenadas y una alerta sin posición de hace 25 h. schmitz/prod:
    DoorAlarm sin posición (pendiente) y Standard sin coordenadas. acme/prod
    (Studio, código base 77): un '1' sin posición, que ahí es alerta.
    """
    from app import database
    from app.database import get_session
    from app.models.config_models import ProviderConfig
    from app.models.db_models import NormalizedRCEvent
    db = get_session("system_config", "global")
    db.add(ProviderConfig(provider_name="tive", env="prod", provider_type="push"))
    db.add(ProviderConfig(provider_name="schmitz", env="prod", provider_type="push"))
    db.add(ProviderConfig(provider_name="acme", env="prod", provider_type="push",
                          mapping_schema={"base_mapping": {"chassis_number": "imei"}, "default_rule": {"rc_code": "77"}}))
    db.commit()
    db.close()
    filas = {
        ("tive", "prod"): [
            dict(chassis_number=SELLO, code="SealTampered", status="sent", job_id="901", created_at=AHORA - timedelta(minutes=5)),
            dict(chassis_number="T0000001", code="1", status="sent", job_id="902", created_at=AHORA - timedelta(minutes=4)),
            dict(chassis_number="T0000001", code="TemperatureMax", latitude=-1.7, longitude=-79.4, status="sent",
                 created_at=AHORA - timedelta(minutes=3)),
            dict(chassis_number="VIEJO", code="SealTampered", status="sent", created_at=AHORA - timedelta(hours=25)),
        ],
        ("schmitz", "prod"): [
            dict(chassis_number="CHS1", code="DoorAlarm", status="pending", created_at=AHORA - timedelta(minutes=2)),
            dict(chassis_number="CHS1", code="Standard", status="pending", created_at=AHORA - timedelta(minutes=1)),
        ],
        ("acme", "prod"): [
            dict(chassis_number="AC1", code="1", status="failed", created_at=AHORA - timedelta(minutes=10)),
            dict(chassis_number="AC1", code="77", status="sent", created_at=AHORA - timedelta(minutes=9)),
        ],
    }
    for (p, e), lista in filas.items():
        NormalizedRCEvent.metadata.create_all(bind=database.get_engine(p, e))
        database.check_and_migrate_provider_db(p, e)
        s = get_session(p, e)
        for f in lista:
            s.add(NormalizedRCEvent(provider=p, raw_data="{}", date=datetime(2026, 12, 1, 17, 0, 39), **f))
        s.commit()
        s.close()


def _cliente():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.api.routers import dashboard
    app = FastAPI()
    app.include_router(dashboard.router)
    return TestClient(app)


def _auth():
    return (os.environ["DASHBOARD_USER"], os.environ["DASHBOARD_PASSWORD"])


def test_api_lista_las_de_24_h_de_todas_las_integraciones(config_aislada):
    _sembrar()
    r = _cliente().get("/api/alertas-sin-posicion", auth=_auth())
    assert r.status_code == 200, r.text
    d = r.json()
    assert (d["horas"], d["total"], d["recortado"]) == (24, 3, False)
    assert d["integraciones"] == ["acme/prod", "schmitz/prod", "tive/prod"]
    assert [(a["integracion"], a["patente"], a["codigo"], a["estado"], a["job_id"]) for a in d["alertas"]] == [
        ("schmitz/prod", "CHS1", "DoorAlarm", "pending", None),
        ("tive/prod", SELLO, "SealTampered", "sent", "901"),
        ("acme/prod", "AC1", "1", "failed", None),
    ], "más recientes primero; ni posiciones, ni con coordenadas, ni de hace más de 24 h"
    assert d["alertas"][1]["fecha_lectura"] == "2026-12-01T17:00:39+00:00"


def test_api_filtro_y_horas(config_aislada):
    _sembrar()
    c = _cliente()
    d = c.get("/api/alertas-sin-posicion", params={"provider": "tive", "env": "prod"}, auth=_auth()).json()
    assert [a["patente"] for a in d["alertas"]] == [SELLO]
    d = c.get("/api/alertas-sin-posicion", params={"provider": "all"}, auth=_auth()).json()
    assert d["total"] == 3
    d = c.get("/api/alertas-sin-posicion", params={"horas": 48, "provider": "tive"}, auth=_auth()).json()
    assert [a["patente"] for a in d["alertas"]] == [SELLO, "VIEJO"]
    for malo in ({"horas": 0}, {"horas": 169}, {"horas": "x"}, {"provider": "../x"}, {"env": "pro d"}):
        assert c.get("/api/alertas-sin-posicion", params=malo, auth=_auth()).status_code == 400, malo


def test_api_pide_autenticacion(config_aislada):
    c = _cliente()
    assert c.get("/api/alertas-sin-posicion").status_code == 401
    assert c.get("/api/alertas-sin-posicion", auth=(_auth()[0], "otra")).status_code == 401
    assert c.get("/api/alertas-sin-posicion/exportar").status_code == 401


def test_api_con_dos_pasos_activos_pide_la_verificacion(hub, reloj):
    _activar(hub, reloj)
    hub.cookies.clear()
    for ruta in ("/api/alertas-sin-posicion", "/api/alertas-sin-posicion/exportar?formato=csv"):
        assert _pide_verificacion(hub.get(ruta, auth=AUTH)), ruta


def test_exportar_csv(config_aislada):
    _sembrar()
    r = _cliente().get("/api/alertas-sin-posicion/exportar", params={"formato": "csv"}, auth=_auth())
    assert r.status_code == 200
    assert r.headers["x-alertas-filas"] == "3"
    assert r.headers["content-disposition"].startswith('attachment; filename="alertas_sin_posicion_todas_')
    texto = r.content.decode("utf-8")
    assert texto.startswith("﻿"), "BOM para Excel"
    filas = list(csv.reader(io.StringIO(texto.lstrip("﻿")), delimiter=";"))
    assert filas[0] == ["integracion", "patente", "codigo", "fecha_lectura_utc", "recibido_utc", "estado", "id_job"]
    assert filas[2][:3] == ["tive/prod", SELLO, "SealTampered"] and filas[2][6] == "901"
    r = _cliente().get("/api/alertas-sin-posicion/exportar", params={"formato": "csv", "provider": "schmitz"},
                       auth=_auth())
    assert r.headers["x-alertas-filas"] == "1" and "alertas_sin_posicion_schmitz_" in r.headers["content-disposition"]
    assert _cliente().get("/api/alertas-sin-posicion/exportar", params={"formato": "pdf"}, auth=_auth()).status_code == 400


def test_exportar_xlsx_y_queda_en_auditoria(config_aislada, monkeypatch):
    from app.api.routers import alertas_sin_posicion_api
    acciones = []
    monkeypatch.setattr(alertas_sin_posicion_api, "log_admin_action", lambda a, d, *x, **k: acciones.append((a, d)))
    _sembrar()
    r = _cliente().get("/api/alertas-sin-posicion/exportar", params={"formato": "xlsx"}, auth=_auth())
    assert r.status_code == 200 and r.content[:2] == b"PK"
    assert acciones == [("export_alertas_sin_posicion",
                         {"formato": "xlsx", "horas": 24, "provider": None, "env": None, "filas": 3})]


def test_leer_no_cambia_la_cola(config_aislada):
    _sembrar()
    from app.database import get_session
    from app.models.db_models import NormalizedRCEvent

    def foto():
        s = get_session("tive", "prod")
        try:
            return [(f.id, f.status, f.job_id, f.latitude, f.code) for f in s.query(NormalizedRCEvent)]
        finally:
            s.close()
    antes = foto()
    _cliente().get("/api/alertas-sin-posicion", auth=_auth())
    _cliente().get("/api/alertas-sin-posicion/exportar", auth=_auth())
    assert foto() == antes


# ─── Panel: JS real ──────────────────────────────────────────────────────────

def _node(entrada, tmp_path):
    if not shutil.which("node"):
        pytest.skip("Node no está disponible")
    e, s = tmp_path / "entrada.json", tmp_path / "salida.json"
    e.write_text(json.dumps(entrada), encoding="utf-8")
    p = subprocess.run(["node", str(RAIZ / "tools" / "panel" / "verificar_panel_v199.js"), str(e), str(s)],
                       capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert p.returncode == 0, p.stdout + p.stderr
    return json.loads(s.read_text(encoding="utf-8"))


def test_cableado_tarjeta_seccion_filtro_y_csv_js_real(config_aislada, tmp_path):
    """Respuesta REAL de la API → cargarAlertasSinPosicion / renderAlertasSinPosicion REALES."""
    _sembrar()
    datos = _cliente().get("/api/alertas-sin-posicion", params={"horas": 24}, auth=_auth()).json()
    r = _node({
        "respuestas": {"/api/alertas-sin-posicion": {"status": 200, "cuerpo": datos}},
        "llamadas": [
            {"fn": "cargarAlertasSinPosicion"},
            {"set": {"id": "filtro-alertas-sin-posicion", "value": "tive/prod"}},
            {"fn": "renderAlertasSinPosicion"},
            {"fn": "exportarAlertasSinPosicion"},
        ]}, tmp_path)
    assert r["fetch"][0]["url"] == "/api/alertas-sin-posicion?horas=24"
    el = r["elementos"]
    assert el["val-alertas-sin-posicion"]["textContent"] == "3"
    assert el["card-alertas-sin-posicion"]["clases"] == ["con-alertas"], "resaltada con al menos una"
    filtro = el["filtro-alertas-sin-posicion"]["innerHTML"]
    for opcion in ('value="all"', 'value="acme/prod"', 'value="schmitz/prod"', 'value="tive/prod" style="color: black; background: white;" selected'):
        assert opcion in filtro
    tabla = el["tabla-alertas-sin-posicion"]["innerHTML"]
    assert "TIVE/PROD" in tabla and SELLO in tabla and "⚠ SealTampered" in tabla and "2026-12-01 17:00:39" in tabla
    assert ">901<" in tabla and ">sent<" in tabla
    assert "CHS1" not in tabla and "AC1" not in tabla, "el filtro deja solo tive/prod"
    assert r["ubicacion"] == "/api/alertas-sin-posicion/exportar?formato=csv&horas=24&provider=tive&env=prod"


def test_panel_sin_alertas_tarjeta_en_cero_y_sin_resaltar_js_real(tmp_path):
    vacio = {"horas": 24, "total": 0, "recortado": False, "integraciones": ["tive/prod"], "alertas": []}
    r = _node({
        "respuestas": {"/api/alertas-sin-posicion": {"status": 200, "cuerpo": vacio}},
        "llamadas": [{"fn": "cargarAlertasSinPosicion"}, {"fn": "exportarAlertasSinPosicion"}]}, tmp_path)
    el = r["elementos"]
    assert el["val-alertas-sin-posicion"]["textContent"] == "0"
    assert el["card-alertas-sin-posicion"]["clases"] == []
    assert "Ninguna en las últimas 24 h." in el["tabla-alertas-sin-posicion"]["innerHTML"]
    assert r["ubicacion"] == "/api/alertas-sin-posicion/exportar?formato=csv&horas=24"


def test_panel_escapa_lo_que_viene_del_proveedor_js_real(tmp_path):
    malo = {"horas": 24, "total": 1, "recortado": False, "integraciones": ["tive/prod"],
            "alertas": [{"integracion": "tive/prod", "patente": "<img src=x onerror=alert(1)>", "codigo": "<b>x</b>",
                         "fecha_lectura": None, "estado": "sent", "job_id": None}]}
    r = _node({"respuestas": {"/api/alertas-sin-posicion": {"status": 200, "cuerpo": malo}},
               "llamadas": [{"fn": "cargarAlertasSinPosicion"}]}, tmp_path)
    tabla = r["elementos"]["tabla-alertas-sin-posicion"]["innerHTML"]
    assert "<img" not in tabla and "<b>x" not in tabla and "&lt;img" in tabla


def test_panel_si_la_api_falla_no_rompe_js_real(tmp_path):
    r = _node({"respuestas": {"/api/alertas-sin-posicion": {"status": 403, "cuerpo": {"detail": "verificacion_requerida"}}},
               "llamadas": [{"fn": "cargarAlertasSinPosicion"}]}, tmp_path)
    assert "val-alertas-sin-posicion" not in r["elementos"]


def test_cableado_ultima_actividad_marca_la_alerta_sin_posicion_js_real(app_tive, tmp_path):
    """Fila REAL de /api/stats (sello sin posición, D apagado) → renderRecentTable REAL."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.api.routers import dashboard
    from app.core.auth import verify_dashboard_auth
    _opciones_tive({"posicion_padre_sellos": False})
    _post(app_tive, SELLO_A)
    app = FastAPI()
    app.include_router(dashboard.router)
    app.dependency_overrides[verify_dashboard_auth] = lambda: None
    (fila,) = TestClient(app).get("/api/stats").json()["recent"]
    assert (fila["sin_posicion"], fila["alerta_sin_posicion"], fila["posicion_origen"]) == (True, True, None)
    globales = {"allRecentEvents": [fila], "currentStatusFilter": "all", "currentProviderFilter": "all",
                "currentLatencyFilter": "all", "currentSoloEventos": False, "expandedRows": []}
    r = _node({"globales": globales, "llamadas": [{"fn": "renderRecentTable"}]}, tmp_path)
    html = " ".join(r["elementos"]["recent-table-body"]["hijos"])
    assert 'class="etiqueta-alerta-sin-posicion"' in html and "⚠ alerta sin posición" in html
    assert 'class="etiqueta-sin-posicion"' in html and ">sin posición<" in html
    assert "etiqueta-posicion-vinculada" not in html


def test_una_posicion_sin_coordenadas_lleva_solo_la_marca_sin_posicion_js_real(tmp_path):
    fila = {"id": 1, "provider": "tive", "env": "prod", "chassis": "T0000001", "status": "sent", "code": "1",
            "es_evento": False, "sin_posicion": True, "alerta_sin_posicion": False, "posicion_origen": None,
            "coords": "sin posición", "created_at": "2026-12-01T17:00:40", "date": "2026-12-01T17:00:39"}
    r = _node({"llamadas": [{"fn": "_marcasDePosicion", "args": [fila]}]}, tmp_path)
    assert "etiqueta-sin-posicion" in r["resultados"][0]
