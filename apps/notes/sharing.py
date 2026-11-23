"""Caducidad de los enlaces públicos con permiso de escritura.

El enlace editable es una credencial sin autenticar (el token lo es todo),
por eso siempre caduca y nunca puede pedirse "para siempre": la duración la
elige el dueño en el modal, entre 1 minuto y un tope configurable por
instalación (`SHARE_WRITE_MAX_MINUTES`, 24 h por defecto). Los enlaces de
sólo lectura no tienen caducidad y no pasan por aquí.

Toda la lógica de límites, formato y validación vive en este módulo para que
la vista sólo tenga que traducir el resultado a JSON.
"""
from datetime import timedelta

from django.conf import settings

# Valores de seguridad usados si la instalación no configura nada o lo hace
# con disparates (settings mal puestos no deben abrir un enlace indefinido).
_FALLBACK_DEFAULT = 10
_FALLBACK_MIN = 1
_FALLBACK_MAX = 24 * 60


def _positive_int(name: str, fallback: int) -> int:
    try:
        value = int(getattr(settings, name, fallback))
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback


def limits() -> dict:
    """Límites efectivos que el modal muestra y que el servidor aplica."""
    minimum = _positive_int("SHARE_WRITE_MIN_MINUTES", _FALLBACK_MIN)
    maximum = _positive_int("SHARE_WRITE_MAX_MINUTES", _FALLBACK_MAX)
    default = _positive_int("SHARE_WRITE_DEFAULT_MINUTES", _FALLBACK_DEFAULT)
    maximum = max(maximum, minimum)
    default = min(max(default, minimum), maximum)
    return {
        "min_minutes": minimum,
        "max_minutes": maximum,
        "default_minutes": default,
    }


def human(minutes: int) -> str:
    """Duración legible en español, para avisos y respuestas del API."""
    minutes = max(1, int(minutes))
    if minutes < 60:
        return f"{minutes} min"
    hours, rest = divmod(minutes, 60)
    label = f"{hours} h"
    return label + (f" {rest} min" if rest else "")


def parse_duration_minutes(value) -> tuple[int | None, str | None]:
    """`(minutos, None)` o `(None, error)` para el campo `duration_minutes`.

    Acepta enteros y su representación en texto (el frontend envía número,
    pero un cliente HTTP puede mandar "90"). Rechaza booleanos, decimales y
    basura tipo "1e3" en vez de dejar que `int()` los trague a medias.
    """
    bounds = limits()
    if value is None or (isinstance(value, str) and not value.strip()):
        return bounds["default_minutes"], None
    if isinstance(value, bool):
        return None, "La duración debe ser un número de minutos."
    if isinstance(value, float) and not value.is_integer():
        return None, "La duración debe ser un número entero de minutos."
    try:
        minutes = int(value)
    except (TypeError, ValueError):
        return None, "La duración debe ser un número de minutos."
    if isinstance(value, str) and str(minutes) != value.strip().lstrip("+"):
        return None, "La duración debe ser un número entero de minutos."
    if minutes < bounds["min_minutes"] or minutes > bounds["max_minutes"]:
        return None, (
            f"La duración debe estar entre {human(bounds['min_minutes'])} "
            f"y {human(bounds['max_minutes'])}."
        )
    return minutes, None


def ttl(minutes: int) -> timedelta:
    """Delta de vida para `expires_at`."""
    return timedelta(minutes=minutes)


def configured_minutes(share) -> int | None:
    """Duración con que se guardó el enlace (None si es de sólo lectura).

    No añadimos columna a la BD: `expires_at` y `updated_at` se escriben en el
    mismo `save()`, así que su diferencia ES la duración elegida, incluso en
    enlaces creados antes de que existiera esta opción (10 min).
    """
    if not share.expires_at or not share.updated_at:
        return None
    seconds = (share.expires_at - share.updated_at).total_seconds()
    return max(1, round(seconds / 60))
