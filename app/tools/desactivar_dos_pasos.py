"""
Acceso de emergencia (v1.9.12): apaga la verificación en dos pasos del panel.

Para cuando no hay teléfono ni códigos de recuperación. Se corre DENTRO del
contenedor, que es lo mismo que decir: solo quien tiene acceso al servidor.

    docker exec centro-comando-app python -m app.tools.desactivar_dos_pasos

Borra el secreto, los códigos de recuperación y la llave de las sesiones, y
deja la verificación apagada (el panel vuelve a pedir solo la contraseña). El
hub en marcha lo toma en 5 segundos como mucho, sin reiniciar. Queda un
CRITICAL en el log. Se puede volver a activar desde el panel.

v1.9.13 (C): corrido FUERA de Docker (python -m app.tools.desactivar_dos_pasos
desde la carpeta del hub) carga el .env de la carpeta del hub como la app, sin
pisar las variables que ya estén en el entorno. Dentro del contenedor las
variables ya vienen del docker-compose y no hay .env: no cambia nada.
"""
import logging
import os
import sys

# El .env de la carpeta del hub: el mismo que encuentra la app al arrancar
# (rc_soap hace load_dotenv() buscando hacia arriba desde app/).
RUTA_ENV = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), ".env")


def cargar_env(ruta: str | None = None) -> bool:
    """
    Carga el .env sin pisar lo que ya está en el entorno (override=False, como
    la app). True si había archivo. No muestra ningún valor.
    """
    from dotenv import load_dotenv
    ruta = ruta or RUTA_ENV
    if not os.path.isfile(ruta):
        return False
    load_dotenv(ruta, override=False)
    return True


def main() -> int:
    hay_env = cargar_env()
    from app.core.logging_config import setup_logging
    setup_logging()
    log = logging.getLogger("app.tools.desactivar_dos_pasos")
    log.info(f"Variables de entorno: {'se cargó ' + RUTA_ENV + ' (sin pisar las ya definidas)' if hay_env else 'sin .env, solo las del entorno'}.")

    from app.core import dos_pasos
    try:
        antes = dos_pasos.resumen()["activo"]
        dos_pasos.desactivar("comando de emergencia app.tools.desactivar_dos_pasos")
    except Exception as e:
        log.error(f"No se pudo desactivar la verificación en dos pasos: {type(e).__name__}: {e}")
        print(f"ERROR: no se pudo desactivar ({type(e).__name__}). Revisá que se corra en /app, "
              "donde está db/system_config_global.db.", file=sys.stderr)
        return 1

    log.critical(
        "ACCESO DE EMERGENCIA: se desactivó la verificación en dos pasos del panel desde la "
        "consola del servidor (python -m app.tools.desactivar_dos_pasos). Estaba "
        f"{'activa' if antes else 'ya inactiva'}. Secreto, códigos de recuperación y sesiones borrados.")
    print("Verificación en dos pasos DESACTIVADA. El panel vuelve a pedir solo la contraseña "
          "(el hub en marcha lo toma en 5 s). Se puede activar de nuevo desde Configuración → Seguridad.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
