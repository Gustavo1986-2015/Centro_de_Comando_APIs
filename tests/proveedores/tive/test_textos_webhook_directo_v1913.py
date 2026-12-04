"""
v1.9.13 — Punto E: textos de ayuda de posiciones_equipos, velocidad_equipos y
alertas_trackers, y el aviso ⚠ del panel. Desde el 02/12/2026 el webhook
directo de Tive a RC está dado de baja: encendido es lo normal y solo
duplicarían si alguien vuelve a activarlo.

Solo texto: los valores por defecto y lo que se envía no cambian.
"""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from app.providers.tive import modulo

RAIZ = Path(__file__).resolve().parents[3]
VIEJO = ("encender solo cuando se dé de baja", "duplica RC si no se pidió la baja", "hoy duplicaría",
         "Mientras RC directo siga activo")


@pytest.mark.parametrize("clave", ["posiciones_equipos", "alertas_trackers"])
def test_ayuda_encendido_es_lo_normal(clave):
    ayuda = modulo.DETALLE_INTERRUPTORES[clave]["ayuda"]
    assert ayuda.startswith("Encendido es lo normal: desde el 02/12/2026 el webhook directo de Tive a RC está dado de baja")
    assert "Duplicarían únicamente si alguien vuelve a activar un webhook directo de Tive a RC." in ayuda
    assert modulo.DESCRIPCION_INTERRUPTORES[clave].endswith("(duplica solo con un webhook directo a RC activo)")


def test_ayuda_velocidad():
    ayuda = modulo.DETALLE_INTERRUPTORES["velocidad_equipos"]["ayuda"]
    assert "Encendido es lo normal desde la baja del webhook directo de Tive a RC (02/12/2026)" in ayuda


def test_no_queda_ningun_texto_viejo():
    textos = json.dumps([modulo.DETALLE_INTERRUPTORES, modulo.DESCRIPCION_INTERRUPTORES, modulo.AVISO_DUPLICA_RC, modulo.__doc__],
                        ensure_ascii=False)
    for viejo in VIEJO:
        assert viejo not in textos, viejo


def test_solo_texto_los_valores_por_defecto_no_cambian():
    """Los tres siguen como en v1.9.12; la ⚠ sigue en los que duplicarían."""
    assert (modulo.INTERRUPTORES["posiciones_equipos"], modulo.INTERRUPTORES["alertas_trackers"],
            modulo.INTERRUPTORES["velocidad_equipos"]) == (False, False, False)
    assert modulo.DETALLE_INTERRUPTORES["posiciones_equipos"]["duplica_rc"] and modulo.DETALLE_INTERRUPTORES["alertas_trackers"]["duplica_rc"]


def _config_del_panel():
    """Lo que el servidor manda al panel para tive/prod (admin_config real)."""
    from types import SimpleNamespace
    from app.api.routers import admin_config
    c = admin_config._opciones_de_modulo(SimpleNamespace(provider_name="tive", module_options=None))
    return dict(c, provider_name="tive", env="prod")


def test_el_aviso_viaja_al_panel():
    c = _config_del_panel()
    assert c["module_options_aviso_duplica"] == modulo.AVISO_DUPLICA_RC
    assert "webhook directo" in c["module_options_aviso_duplica"]


def test_el_aviso_en_el_panel_js_real(tmp_path):
    """El aviso que manda el servidor es el que muestra la marca (title), con el JS REAL."""
    if not shutil.which("node"):
        pytest.skip("Node no está disponible")
    e, s = tmp_path / "entrada.json", tmp_path / "salida.json"
    e.write_text(json.dumps({"llamadas": [{"fn": "_opcionesDeModulo", "args": [_config_del_panel()]}]}),
                 encoding="utf-8")
    p = subprocess.run(["node", str(RAIZ / "tools" / "panel" / "verificar_panel_v199.js"), str(e), str(s)],
                       capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert p.returncode == 0, p.stdout + p.stderr
    html = json.loads(s.read_text(encoding="utf-8"))["resultados"][0]
    assert html.count(f'class="marca-duplica-rc" title="{modulo.AVISO_DUPLICA_RC}"') == 2
    assert "Duplica lo que RC ya recibe por otro camino" not in html
