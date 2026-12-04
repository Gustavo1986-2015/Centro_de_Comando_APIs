"""
v1.9.13 — Punto C: el comando de emergencia corrido FUERA de Docker.

`python -m app.tools.desactivar_dos_pasos` desde la carpeta del hub carga el
.env de esa carpeta como la app, sin pisar las variables que ya estén en el
entorno, y sin mostrar ningún valor. Dentro del contenedor no hay .env: las
variables vienen del docker-compose y nada cambia.
"""
import logging
import os
from pathlib import Path

import pytest

from app.tools import desactivar_dos_pasos as comando
from tests.seguridad.test_dos_pasos_v1912 import AUTH, _activar, _pide_verificacion, hub, rapido, reloj  # noqa: F401

RAIZ = Path(__file__).resolve().parents[2]
NUEVA, YA_DEFINIDA = "HUB_PRUEBA_V1913_NUEVA", "HUB_PRUEBA_V1913_YA_DEFINIDA"
VALOR_SECRETO = "valor-que-no-debe-verse-1913"


@pytest.fixture
def entorno_limpio(monkeypatch):
    # setenv + delenv: monkeypatch las deja como estaban (ausentes) al terminar,
    # aunque load_dotenv las haya escrito en os.environ.
    for nombre in (NUEVA, YA_DEFINIDA):
        monkeypatch.setenv(nombre, "x")
        monkeypatch.delenv(nombre)


def _env(tmp_path, lineas):
    ruta = tmp_path / ".env"
    ruta.write_text("\n".join(lineas) + "\n", encoding="utf-8")
    return str(ruta)


def test_el_env_es_el_de_la_carpeta_del_hub():
    assert Path(comando.RUTA_ENV) == RAIZ / ".env"
    assert (RAIZ / "main.py").is_file() and (RAIZ / ".env.example").is_file()


def test_carga_el_env_sin_pisar_lo_ya_definido(tmp_path, monkeypatch, entorno_limpio):
    monkeypatch.setenv(YA_DEFINIDA, "del entorno")
    ruta = _env(tmp_path, [f"{NUEVA}={VALOR_SECRETO}", f"{YA_DEFINIDA}=del env"])
    assert comando.cargar_env(ruta) is True
    assert os.environ[NUEVA] == VALOR_SECRETO
    assert os.environ[YA_DEFINIDA] == "del entorno", "override=False, como la app"


def test_sin_env_no_hace_nada(tmp_path, entorno_limpio):
    antes = dict(os.environ)
    assert comando.cargar_env(str(tmp_path / "no-existe" / ".env")) is False
    assert dict(os.environ) == antes


def test_las_credenciales_del_entorno_no_se_pisan(tmp_path, entorno_limpio):
    usuario, clave = os.environ["DASHBOARD_USER"], os.environ["DASHBOARD_PASSWORD"]
    ruta = _env(tmp_path, ["DASHBOARD_USER=otro", "DASHBOARD_PASSWORD=otra", f"{NUEVA}=1"])
    assert comando.cargar_env(ruta) is True
    assert (os.environ["DASHBOARD_USER"], os.environ["DASHBOARD_PASSWORD"]) == (usuario, clave)


def test_main_carga_el_env_antes_de_todo_y_no_muestra_valores(hub, reloj, caplog, monkeypatch, tmp_path,
                                                               entorno_limpio, capsys):
    """El comando completo, como fuera de Docker: lee el .env, desactiva, y el log solo dice la ruta."""
    from app.core import logging_config
    monkeypatch.setattr(logging_config, "setup_logging", lambda: None)
    ruta = _env(tmp_path, [f"{NUEVA}={VALOR_SECRETO}"])
    monkeypatch.setattr(comando, "RUTA_ENV", ruta)
    _activar(hub, reloj)
    hub.cookies.clear()
    assert _pide_verificacion(hub.get("/api/seguridad/sesion", auth=AUTH))
    raiz = logging.getLogger()
    raiz.addHandler(caplog.handler)
    try:
        with caplog.at_level(logging.INFO):
            assert comando.main() == 0
    finally:
        raiz.removeHandler(caplog.handler)
    assert os.environ[NUEVA] == VALOR_SECRETO
    mensajes = [r.getMessage() for r in caplog.records]
    assert f"Variables de entorno: se cargó {ruta} (sin pisar las ya definidas)." in mensajes
    todo = "\n".join(mensajes) + capsys.readouterr().out
    assert VALOR_SECRETO not in todo and NUEVA not in todo
    assert hub.get("/api/seguridad/sesion", auth=AUTH).status_code == 200


def test_main_sin_env_lo_dice(hub, caplog, monkeypatch, tmp_path):
    from app.core import logging_config
    monkeypatch.setattr(logging_config, "setup_logging", lambda: None)
    monkeypatch.setattr(comando, "RUTA_ENV", str(tmp_path / "no-hay" / ".env"))
    raiz = logging.getLogger()
    raiz.addHandler(caplog.handler)
    try:
        with caplog.at_level(logging.INFO):
            assert comando.main() == 0
    finally:
        raiz.removeHandler(caplog.handler)
    assert "Variables de entorno: sin .env, solo las del entorno." in [r.getMessage() for r in caplog.records]
