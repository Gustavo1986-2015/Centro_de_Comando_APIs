"""
Alertas sin posición de las últimas horas, para el panel (v1.9.13, punto B).

Consulta y exportación, con la autenticación del panel (y la verificación en
dos pasos si está activa). Solo lee: nada de lo que se envía cambia. La regla
de qué es una alerta sin posición está en app/core/alertas_sin_posicion.py.

Se monta desde el router del panel (app/api/routers/dashboard.py) para no
tocar main.py.
"""
import asyncio
import re
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from fastapi.security import HTTPBasicCredentials

from app.api.routers.exports import csv_para_excel, xlsx_desde_filas
from app.core import alertas_sin_posicion
from app.core.auditor import log_admin_action
from app.core.auth import verify_dashboard_auth

router = APIRouter(prefix="/api/alertas-sin-posicion", tags=["Alertas sin posición"])

_NOMBRE = re.compile(r"^[a-z0-9_]+$")
HORAS_MAXIMO = 24 * 7
TOPE_LISTADO = 500

COLUMNAS_EXPORTACION = ["integracion", "patente", "codigo", "fecha_lectura_utc", "recibido_utc", "estado", "id_job"]


def _filtro(valor: str | None, nombre: str) -> str | None:
    if valor is None or not str(valor).strip() or str(valor).strip().lower() == "all":
        return None
    valor = str(valor).strip().lower()
    if not _NOMBRE.match(valor):
        raise HTTPException(status_code=400, detail=f"'{nombre}' solo admite letras, números y guion bajo.")
    return valor


def _horas(valor) -> int:
    try:
        horas = int(valor)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="'horas' tiene que ser un número entero.")
    if not 1 <= horas <= HORAS_MAXIMO:
        raise HTTPException(status_code=400, detail=f"'horas' va de 1 a {HORAS_MAXIMO}.")
    return horas


def _integraciones() -> list[str]:
    from app.database import get_session
    from app.models.config_models import ProviderConfig
    db = get_session("system_config", "global")
    try:
        return sorted({f"{(c.provider_name or '').lower()}/{(c.env or '').lower()}"
                       for c in db.query(ProviderConfig).all()})
    finally:
        db.close()


@router.get("")
async def consultar(horas: str = str(alertas_sin_posicion.HORAS_POR_DEFECTO), provider: str | None = None,
                    env: str | None = None, _: HTTPBasicCredentials = Depends(verify_dashboard_auth)):
    """Las alertas sin posición encoladas en las últimas `horas` (24 por defecto)."""
    h = _horas(horas)
    p, e = _filtro(provider, "provider"), _filtro(env, "env")
    filas = await asyncio.to_thread(alertas_sin_posicion.ultimas, h, p, e)
    integraciones = await asyncio.to_thread(_integraciones)
    return {
        "horas": h,
        "total": len(filas),
        "recortado": len(filas) > TOPE_LISTADO,
        "integraciones": integraciones,
        "alertas": filas[:TOPE_LISTADO],
    }


@router.get("/exportar")
async def exportar(request: Request, formato: str = "csv", horas: str = str(alertas_sin_posicion.HORAS_POR_DEFECTO),
                   provider: str | None = None, env: str | None = None,
                   credenciales: HTTPBasicCredentials = Depends(verify_dashboard_auth)):
    """Las mismas filas, en CSV (como Descartes y Enviados) o Excel."""
    formato = (formato or "").lower()
    if formato not in ("csv", "xlsx"):
        raise HTTPException(status_code=400, detail="'formato' tiene que ser csv o xlsx.")
    h = _horas(horas)
    p, e = _filtro(provider, "provider"), _filtro(env, "env")
    filas = await asyncio.to_thread(alertas_sin_posicion.ultimas, h, p, e)
    log_admin_action("export_alertas_sin_posicion", {"formato": formato, "horas": h, "provider": p, "env": e,
                                                     "filas": len(filas)}, request, credenciales.username)
    datos = [[r["integracion"], r["patente"], r["codigo"], r["fecha_lectura"], r["recibido"], r["estado"],
              r["job_id"]] for r in filas]
    marca = datetime.now(timezone.utc).strftime("%Y-%m-%d_%H%M")
    nombre = f"alertas_sin_posicion_{p or 'todas'}_{marca}.{formato}"
    cabeceras = {"Content-Disposition": f'attachment; filename="{nombre}"', "X-Alertas-Filas": str(len(filas))}
    if formato == "csv":
        return StreamingResponse(csv_para_excel(COLUMNAS_EXPORTACION, datos),
                                 media_type="text/csv; charset=utf-8", headers=cabeceras)
    contenido = await asyncio.to_thread(xlsx_desde_filas, COLUMNAS_EXPORTACION, datos, "Alertas sin posición")
    return Response(contenido, headers=cabeceras,
                    media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
