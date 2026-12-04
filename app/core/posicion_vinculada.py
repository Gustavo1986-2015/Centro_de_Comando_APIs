"""
Posición de un equipo vinculado (v1.9.13, punto D).

POR QUÉ EXISTE

Un equipo puede informar un evento sin coordenadas aunque viaje pegado a otro
que sí se ubica. El caso medido: un sello de Tive informó un
corte de sello (SealTampered) el 01/12 sin Location. A RC le llegó con latitud
y longitud "0", RC respondió OK y lo descartó: nunca llegó a SIMON. El sello va
en el mismo contenedor que el tracker del envío, que 20 minutos antes estaba
ubicado. El webhook directo de Tive a RC (dado de baja el 02/12/2026) mandaba
esos eventos con la posición del tracker: esto hace lo mismo.

Es la ÚNICA excepción a "nunca se inventa una posición", aprobada por el
usuario: la posición es REAL (una lectura del equipo vinculado), cercana en el
tiempo, y siempre queda registrado de dónde salió.

QUÉ SABE Y QUÉ NO

Este archivo no sabe de ningún proveedor. Recibe el momento del evento, las
lecturas guardadas del equipo vinculado y la ventana, y decide. El módulo del
proveedor declara lo propio:

  · qué eventos califican (en Tive: los de sellos sin coordenadas);
  · quién es el equipo vinculado y cómo se lo identificó (en Tive, el tracker
    del envío: ParentDeviceId, Shipment.DeviceId o el único IMEI del envío);
  · dónde guarda las lecturas del vinculado (en Tive, su base de estado);
  · cómo se nombran en consola ("Sello", "tracker").

Ver app/providers/tive/modulo.py.

REGLAS (no cambiar sin el usuario)

  · Solo lecturas reales con coordenadas del equipo vinculado; nunca 0,0.
  · La lectura más cercana en el tiempo al evento, antes o después, dentro de
    ±ventana minutos (los bordes cuentan). Empate: la anterior.
  · Fuera de la ventana, sin lecturas o sin vinculado identificable: el evento
    sigue SIN posición, como siempre.
  · Velocidad 1 ("no calculada"): la posición es de otro equipo; el evento no
    entra a ningún historial de velocidad.
  · posicion_origen dice de qué equipo, qué lectura y con cuánta diferencia.
"""
from dataclasses import dataclass, field
from datetime import datetime, timezone

# Ventana por defecto y límites del parámetro (minutos).
VENTANA_MIN_POR_DEFECTO = 30
VENTANA_MIN_MINIMA = 5
VENTANA_MIN_MAXIMA = 120

# Estados de una resolución.
USADA = "usada"
FUERA_DE_VENTANA = "fuera_de_ventana"
SIN_LECTURAS = "sin_lecturas"
SIN_VINCULADO = "sin_vinculado"

# El marcador de velocidad "no calculada" (misma semántica que la velocidad
# estimada: 0 detenido, 1 no calculada, >= 2 km/h).
VELOCIDAD_NO_CALCULADA = 1
MOTIVO_VELOCIDAD = "posicion_vinculada"
TEXTO_VELOCIDAD = "no calculada: la posición es de otro equipo"

TIPO_ORIGEN = "equipo_vinculado"


@dataclass(frozen=True)
class Lectura:
    """Una posición real del equipo vinculado."""
    momento: datetime
    lat: float
    lon: float
    metodo: str | None = None
    ingest_id: str | None = None
    patente: str | None = None


@dataclass
class Vinculado:
    """El equipo vinculado al que generó el evento, o por qué no hay."""
    id: str | None = None          # identificador del equipo vinculado
    patente: str | None = None     # su patente, si se conoce
    como: str | None = None        # de dónde salió el vínculo
    motivo: str | None = None      # sin vinculado: por qué
    etiqueta: str = "equipo vinculado"   # cómo se lo nombra en el panel ("tracker")


@dataclass
class Resolucion:
    estado: str
    momento: datetime | None
    vinculado: Vinculado
    ventana_min: int
    lectura: Lectura | None = None            # la elegida (estado USADA)
    mas_cercana: Lectura | None = None        # fuera de ventana: la más cercana
    candidatas: int = field(default=0)

    @property
    def usada(self) -> bool:
        return self.estado == USADA

    def patente_vinculado(self) -> str | None:
        if self.lectura is not None and self.lectura.patente:
            return self.lectura.patente
        if self.mas_cercana is not None and self.mas_cercana.patente:
            return self.mas_cercana.patente
        return self.vinculado.patente

    def origen(self) -> dict | None:
        """posicion_origen: de dónde salió la posición. None si no se usó."""
        if not self.usada:
            return None
        lectura = self.lectura
        segundos = (lectura.momento - self.momento).total_seconds()
        return {
            "tipo": TIPO_ORIGEN,
            "etiqueta": self.vinculado.etiqueta,
            "equipo_id": self.vinculado.id,
            "patente": self.patente_vinculado(),
            "vinculo": self.vinculado.como,
            "momento_lectura": _iso(lectura.momento),
            "momento_evento": _iso(self.momento),
            "diferencia_min": round(abs(segundos) / 60, 1),
            "sentido": _sentido(segundos),
            "metodo": lectura.metodo,
            "lat": lectura.lat,
            "lon": lectura.lon,
            "ventana_min": self.ventana_min,
            "ingest_id": lectura.ingest_id,
        }


def _iso(momento: datetime | None) -> str | None:
    if momento is None:
        return None
    return momento.astimezone(timezone.utc).isoformat()


def _sentido(segundos: float) -> str:
    if segundos < 0:
        return "antes"
    if segundos > 0:
        return "después"
    return "misma hora"


def ventana_valida(valor, por_defecto: int = VENTANA_MIN_POR_DEFECTO) -> int:
    """La ventana en minutos si es un entero dentro de los límites; si no, la por defecto."""
    if isinstance(valor, bool) or not isinstance(valor, int):
        return por_defecto
    if VENTANA_MIN_MINIMA <= valor <= VENTANA_MIN_MAXIMA:
        return valor
    return por_defecto


def resolver(momento: datetime | None, vinculado: Vinculado, lecturas: list[Lectura],
             ventana_min: int) -> Resolucion:
    """
    La lectura del vinculado más cercana en el tiempo a `momento`, dentro de
    ±ventana_min. Las lecturas sin coordenadas o en 0,0 no cuentan.
    """
    if not vinculado.id or momento is None:
        return Resolucion(SIN_VINCULADO, momento, vinculado, ventana_min)
    reales = [l for l in lecturas or []
              if l.lat is not None and l.lon is not None and not (l.lat == 0 and l.lon == 0)]
    if not reales:
        return Resolucion(SIN_LECTURAS, momento, vinculado, ventana_min)
    # Más cercana; a igual distancia, la anterior en el tiempo.
    mas_cercana = min(reales, key=lambda l: (abs((l.momento - momento).total_seconds()),
                                            l.momento > momento))
    distancia = abs((mas_cercana.momento - momento).total_seconds())
    if distancia <= ventana_min * 60:
        return Resolucion(USADA, momento, vinculado, ventana_min, lectura=mas_cercana,
                          candidatas=len(reales))
    return Resolucion(FUERA_DE_VENTANA, momento, vinculado, ventana_min, mas_cercana=mas_cercana,
                      candidatas=len(reales))


def aplicar(evento, resolucion: Resolucion) -> None:
    """
    Le pone al evento la posición del vinculado: latitud, longitud, velocidad 1
    con su detalle y posicion_origen. Solo con una resolución USADA.
    """
    if not resolucion.usada:
        raise ValueError("solo se aplica una resolución con lectura usada")
    lectura = resolucion.lectura
    evento.latitude = lectura.lat
    evento.longitude = lectura.lon
    evento.speed = float(VELOCIDAD_NO_CALCULADA)
    origen = resolucion.origen()
    evento.detalle_velocidad = {
        "valor": VELOCIDAD_NO_CALCULADA,
        "motivo": MOTIVO_VELOCIDAD,
        "texto": TEXTO_VELOCIDAD,
        "distancia_m": None,
        "segundos": None,
        "actual": None,
        "anterior": None,
        "posicion_origen": origen,
    }
    evento.posicion_origen = origen


# ── Texto para consola y panel ───────────────────────────────────────────────

def duracion(segundos: float) -> str:
    """'8 min', '3 h 20 min', '2 d 4 h'."""
    minutos = int(round(abs(segundos) / 60))
    if minutos < 60:
        return f"{minutos} min"
    horas, minutos = divmod(minutos, 60)
    if horas < 24:
        return f"{horas} h {minutos} min" if minutos else f"{horas} h"
    dias, horas = divmod(horas, 24)
    return f"{dias} d {horas} h" if horas else f"{dias} d"


def _hora(momento: datetime, referencia: datetime | None) -> str:
    momento = momento.astimezone(timezone.utc)
    if referencia is not None and momento.date() == referencia.astimezone(timezone.utc).date():
        return momento.strftime("%H:%M:%S UTC")
    return momento.strftime("%Y-%m-%d %H:%M:%S UTC")


def _relativo(lectura: Lectura, momento: datetime) -> str:
    segundos = (lectura.momento - momento).total_seconds()
    if segundos == 0:
        return "misma hora"
    return f"{duracion(segundos)} {'antes' if segundos < 0 else 'después'}"


def _equipo(resolucion: Resolucion) -> str:
    patente = resolucion.patente_vinculado()
    ident = resolucion.vinculado.id
    if patente and ident:
        return f"{patente} ({ident})"
    return patente or ident or "-"


def linea(resolucion: Resolucion, prefijo: str, evento_texto: str, etiqueta_evento: str,
          etiqueta_vinculado: str) -> str:
    """
    La línea de consola de la resolución. `prefijo` es el de la integración
    ("[ACME-prod]"); `evento_texto`, "PATENTE CODIGO 2026-12-01 17:00:39 UTC";
    `etiqueta_evento` / `etiqueta_vinculado`, cómo los llama el módulo
    ("Equipo" / "equipo vinculado").
    """
    evento = etiqueta_evento.lower()
    if resolucion.usada:
        l = resolucion.lectura
        return (f"{prefijo} {etiqueta_evento} sin posición → posición del {etiqueta_vinculado} | "
                f"{evento}={evento_texto} | {etiqueta_vinculado}={_equipo(resolucion)} leída "
                f"{_hora(l.momento, resolucion.momento)} ({_relativo(l, resolucion.momento)}) | "
                f"{l.lat}, {l.lon} ({l.metodo or 'método desconocido'})")
    cola = "sale sin posición: RC la descarta"
    if resolucion.estado == FUERA_DE_VENTANA:
        l = resolucion.mas_cercana
        segundos = (l.momento - resolucion.momento).total_seconds()
        cuando = (f"última lectura hace {duracion(segundos)}" if segundos < 0
                  else f"lectura más cercana {duracion(segundos)} después")
        return (f"{prefijo} {etiqueta_evento} SIN POSICIÓN: el {etiqueta_vinculado} no tiene lectura en "
                f"±{resolucion.ventana_min} min | {evento}={evento_texto} | "
                f"{etiqueta_vinculado}={_equipo(resolucion)}, {cuando} | {cola}")
    if resolucion.estado == SIN_LECTURAS:
        return (f"{prefijo} {etiqueta_evento} SIN POSICIÓN: el {etiqueta_vinculado} no tiene lecturas con "
                f"coordenadas guardadas | {evento}={evento_texto} | "
                f"{etiqueta_vinculado}={_equipo(resolucion)} | {cola}")
    motivo = resolucion.vinculado.motivo or "sin datos del vínculo"
    return (f"{prefijo} {etiqueta_evento} SIN POSICIÓN: no se puede identificar su {etiqueta_vinculado} "
            f"({motivo}) | {evento}={evento_texto} | {cola}")
