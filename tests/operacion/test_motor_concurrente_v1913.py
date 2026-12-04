"""
v1.9.13 — Creación concurrente del motor de una base.

get_engine no tenía candado: dos hilos que pedían a la vez una base que todavía
no tenía motor corrían create_all en paralelo sobre el mismo archivo y el
segundo fallaba con "table daily_stats already exists". Apareció en la suite
cuando el aviso de alertas sin posición empezó a leer system_config desde el
hilo del worker, pero es transversal: vale para cualquier base y cualquier
proveedor.

Contrato:
  · N hilos que piden la misma base nueva al mismo tiempo no fallan;
  · todos reciben el mismo motor, y create_all corre una sola vez;
  · quien encuentra el motor ya publicado encuentra también su sesión.
"""
import threading

import pytest

from app import database

HILOS = 12
RONDAS = 5


def _pedir_a_la_vez(provider, env):
    barrera = threading.Barrier(HILOS)
    motores, errores = [], []

    def pedir():
        try:
            barrera.wait()
            motores.append(database.get_engine(provider, env))
            database.get_session(provider, env).close()
        except Exception as e:  # noqa: BLE001 — se reporta abajo, no se traga
            errores.append(repr(e))

    hilos = [threading.Thread(target=pedir) for _ in range(HILOS)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(timeout=60)
    assert not any(h.is_alive() for h in hilos), "un hilo quedó colgado esperando el motor"
    return motores, errores


@pytest.mark.parametrize("provider,env", [("system_config", "global"), ("proveedor_x", "prod")])
def test_hilos_simultaneos_crean_un_solo_motor(config_aislada, provider, env):
    for _ in range(RONDAS):
        database._engines.clear()
        database._sessions.clear()
        motores, errores = _pedir_a_la_vez(provider, env)
        assert errores == []
        assert len(motores) == HILOS
        assert len({id(m) for m in motores}) == 1


def test_create_all_corre_una_sola_vez_por_base(config_aislada, monkeypatch):
    """Cableado: el candado envuelve la creación real, no una copia."""
    llamadas = []
    original = database.Base.metadata.create_all

    def contar(*a, **k):
        llamadas.append(1)
        return original(*a, **k)

    monkeypatch.setattr(database.Base.metadata, "create_all", contar)
    database._engines.clear()
    database._sessions.clear()
    _, errores = _pedir_a_la_vez("system_config", "global")
    assert errores == []
    assert len(llamadas) == 1


def test_el_motor_se_publica_despues_de_su_sesion(config_aislada, monkeypatch):
    """Un hilo que encuentra el motor en _engines sin pasar por el candado tiene
    que encontrar también la sesión, ya con el registro de modo simulado."""
    from app.core import modo_simulado
    visto = []
    original = modo_simulado.instalar

    def espiar(fabrica):
        visto.append("system_config_global" in database._engines)
        return original(fabrica)

    monkeypatch.setattr(modo_simulado, "instalar", espiar)
    database._engines.clear()
    database._sessions.clear()
    motor = database.get_engine("system_config", "global")
    assert visto == [False]
    assert database._engines["system_config_global"] is motor
    assert database._sessions["system_config_global"].kw["bind"] is motor
