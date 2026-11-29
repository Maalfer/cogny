"""Accesos a la caché que nunca pueden tumbar una petición.

La caché es una optimización, no una dependencia. Con `FileBasedCache`, un
fichero creado por otro usuario (por ejemplo, una medición hecha como root
desde la consola) puede no ser legible por `www-data`: antes, un `cache.get()`
convertía eso en un 500 y el árbol de notas dejaba de abrir. Estos envoltorios
devuelven el valor por defecto y siguen con el camino lento (recalcular),
que es exactamente lo que debe pasar si la caché falla.
"""
import logging

from django.core.cache import cache

log = logging.getLogger(__name__)


def safe_get(key, default=None):
    try:
        return cache.get(key, default)
    except Exception:
        log.debug("No se pudo leer la caché (%s); se recalcula", key, exc_info=True)
        return default


def safe_set(key, value, timeout=None):
    try:
        cache.set(key, value, timeout)
    except Exception:
        log.debug("No se pudo escribir la caché (%s); se sigue sin ella", key,
                  exc_info=True)


def safe_delete(key):
    try:
        cache.delete(key)
    except Exception:
        log.debug("No se pudo borrar la caché (%s); se sigue sin ella", key,
                  exc_info=True)
