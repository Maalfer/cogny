"""Claves de caché de la bóveda pública.

Están aquí, en un módulo sin dependencias de modelos ni de vistas, para que
`models.py`, `access.py` y `views.py` puedan invalidarlas sin importarse entre
sí (que daría un ciclo: models → access → models).

La ruta de la bóveda entra en la clave: los tests levantan una bóveda temporal
por caso y no hay que dejar que el árbol cacheado de otro test se filtre.
"""
import hashlib

from django.conf import settings


def vault_tag() -> str:
    return str(settings.VAULT_ROOT)


def config_key() -> str:
    return "kn:config:v1"


def master_tokens_key() -> str:
    return "kn:master_tokens:v1"


def _stamp_tag(stamp) -> str:
    """La huella puede ser una tupla; un hash corto evita `:` y `(` en la clave.

    FileBasedCache no se importa, pero Django avisa de esos caracteres porque
    otros backends (memcached) sí los rechazan.
    """
    return hashlib.sha1(repr(stamp).encode("utf-8")).hexdigest()[:16]


def tree_key(stamp: int = 0) -> str:
    return f"kn:tree:v3:{vault_tag()}:{_stamp_tag(stamp)}"


def search_key(query: str, stamp: int = 0) -> str:
    # Hash completo en vez de los 200 primeros caracteres: dos búsquedas
    # largas que compartan prefijo no deben devolver los mismos resultados.
    digest = hashlib.sha1(query.encode("utf-8")).hexdigest()[:16]
    return f"kn:search:v4:{vault_tag()}:{_stamp_tag(stamp)}:{digest}"
