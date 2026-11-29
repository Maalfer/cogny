"""Capa de acceso a la bóveda: todo lo que toca el disco vive aquí.

Las notas no están en la BD, son ficheros `.md` bajo `settings.VAULT_ROOT`. Este
módulo concentra las reglas de ese sistema de ficheros —validación de rutas,
orden manual de carpetas, escritura atómica, import/export, optimización de
imágenes— separadas de la capa HTTP (`apps.notes.views`) para que no haya que
llamar a una *vista* ya decorada con `@login_required` sólo para reutilizar
una operación.

Nada de aquí conoce `HttpRequest` ni devuelve respuestas: se comunica con
valores de Python y, cuando algo va mal de una forma que el usuario debe leer,
levanta `VaultError` con el mensaje ya redactado.
"""
import fcntl
import io
import json
import logging
import os
import re
import shutil
import tempfile
import time
import uuid
import zipfile
from pathlib import Path

from django.conf import settings
from django.core.cache import cache
from django.db import transaction

from .models import SharedNote
from .search import rank_search

log = logging.getLogger(__name__)


class VaultError(ValueError):
    """Error de bóveda con un mensaje ya apto para enseñar al usuario.

    Hereda de `ValueError` a propósito: las rutas inválidas se venían tratando
    así desde el principio y quien haga `except ValueError` sigue funcionando.
    """

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


# ── Límites ──────────────────────────────────────────────────────────────────

# Tope por nota, en BYTES (no en caracteres: con acentos y emojis una nota de
# 5M de caracteres ocupa el doble en disco).
MAX_NOTE_BYTES = 5_000_000

MAX_PATH_DEPTH = 20

# Tope de tamaño descomprimido por importación: generoso para vaults reales
# (unos pocos GB de notas+imágenes) pero evita que un ZIP bomb llene el disco.
MAX_IMPORT_UNCOMPRESSED = 2 * 1024 ** 3

# Fichero de lock (flock) que serializa las importaciones en modo "replace"
# de una misma bóveda: ver el comentario en import_zip().
_IMPORT_LOCK_NAME = ".import.lock"

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tiff", ".heic", ".avif"}
NOTE_EXTS = {".md"}

# Formatos que NO recodificamos a WebP (animados/vectoriales/iconos/ya-webp).
KEEP_AS_IS = {".gif", ".svg", ".ico", ".webp"}

# Carpeta fija donde aterrizan todos los adjuntos subidos desde la web.
ATTACHMENTS_DIR = "Adjuntos"

# Registro (fichero JSON dentro de Adjuntos/) de qué nota subió cada adjunto.
# Sólo lo consulta la resolución de assets para el enlace PÚBLICO (ver
# `_resolve_asset_ref` en views.py): la bóveda autenticada sigue viendo todos
# los adjuntos sin restricción, por diseño. Adjuntos previos a este control
# quedan sin dueño registrado a propósito (`attachment_owner` -> None).
_ATTACHMENT_OWNERS_FILE = ".owners.json"
_ATTACHMENT_OWNERS_LOCK = ".owners.lock"

# `sanitize_name` no filtra la extensión (cualquier editor puede subir un
# .html/.js) y `save_upload` guarda tal cual lo que Pillow no reconoce como
# imagen, así que aquí es donde se decide qué se sirve para renderizar en el
# navegador y qué se fuerza a descargar — lo decide `apps.notes.views.asset`,
# la única vista que devuelve un adjunto. Sólo las imágenes rasterizadas y el
# PDF son inertes al navegarlos directamente; el Content-Type se fija a mano
# en vez de fiarse de `mimetypes.guess_type`, para que un adjunto no pueda
# hacerse pasar por otra cosa.
_INLINE_CONTENT_TYPES = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".ico": "image/x-icon", ".tiff": "image/tiff", ".heic": "image/heic",
    ".avif": "image/avif", ".pdf": "application/pdf",
}
# El SVG es una imagen legítima (se usa en <img>, que nunca ejecuta su script
# embebido) pero, navegado directamente, es un documento con su propio
# contexto de scripting: se sirve con el Content-Type correcto para que siga
# funcionando como <img>, pero forzando descarga en acceso directo.
_SVG_CONTENT_TYPE = "image/svg+xml"


def safe_content_type(filename: str):
    """`(content_type, as_attachment)` seguros para servir `filename` como adjunto."""
    ext = Path(filename).suffix.lower()
    if ext == ".svg":
        return _SVG_CONTENT_TYPE, True
    if ext in _INLINE_CONTENT_TYPES:
        return _INLINE_CONTENT_TYPES[ext], False
    return "application/octet-stream", True


# ── Rutas ────────────────────────────────────────────────────────────────────

def root() -> Path:
    """Raíz de la bóveda, creada si aún no existe."""
    vault_root = settings.VAULT_ROOT
    vault_root.mkdir(parents=True, exist_ok=True)
    return vault_root.resolve()


def _version_file() -> Path:
    """Fichero-sello que cambia cada vez que cambia la bóveda.

    Guardarlo fuera de la raíz evita que aparezca en el árbol, en `stats()` o
    en los exports. Se usa SOLO su mtime: un `utime` es mucho más barato que
    recorrer 13.500 ficheros para detectar cambios.
    """
    return Path(settings.VAULT_ROOT).parent / ".vault_version"


def bump_version() -> None:
    """Invalidar las cachés derivadas de la bóveda tras una escritura."""
    path = _version_file()
    now = time.time_ns()
    try:
        path.touch(exist_ok=True)
        os.utime(path, ns=(now, now))
    except OSError:
        pass   # Si no se puede marcar, las cachés caducan por TTL igualmente.


def vault_version() -> int:
    """Generación actual de la bóveda (0 si aún no se ha escrito nada)."""
    try:
        return _version_file().stat().st_mtime_ns
    except OSError:
        return 0


def safe_path(base: Path, rel) -> Path:
    """Resuelve `rel` relativo a `base` rechazando rutas que escapen la bóveda.

    Resuelve `base` y `target` para neutralizar symlinks; comparamos por string
    para que la pertenencia siga siendo válida incluso si `target == base`.

    Cada segmento se recorta de espacios (`" vía /tr.md"` -> `"vía/tr.md"`), no
    sólo los extremos de la ruta completa: si no se hiciera, una nota creada con
    un espacio final justo antes de una "/" (p.ej. pegando un título con espacio
    de más) deja en disco una carpeta intermedia con espacio final en el nombre.
    Esa carpeta se sigue listando con normalidad (`iterdir`/`rglob` no filtran
    por nombre), pero cualquier operación posterior que reciba la ruta por API
    -incluido su propio borrado- pasa por `.strip()` sobre la ruta completa
    (ej. en la vista de carpetas), que sólo recorta el espacio si cae en el
    extremo de toda la cadena; en cuanto ese segmento deja de ser el último
    (o la comparación no hace ese strip), el nombre ya no coincide con el que
    hay en disco y la carpeta queda huérfana e imposible de referenciar por
    nombre — vacía o no.
    """
    base = base.resolve()
    rel = (rel if isinstance(rel, str) else "").strip().lstrip("/")
    parts = [p for p in
             (segment.strip() for segment in rel.replace("\\", "/").split("/"))
             if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise VaultError("Ruta inválida")
    if len(parts) > MAX_PATH_DEPTH:
        raise VaultError("Ruta demasiado profunda")
    target = (base.joinpath(*parts) if parts else base).resolve()
    if target != base and not str(target).startswith(str(base) + os.sep):
        raise VaultError("Ruta fuera del vault")
    return target


def sanitize_name(name) -> str:
    """Nombre de fichero/carpeta seguro a partir de lo que mandó el cliente."""
    # Acepta cualquier cosa: el nombre viene del cliente y un número aquí
    # reventaría el `.strip()` con un 500 en vez de dar un "nombre inválido".
    name = (name if isinstance(name, str) else "").strip().replace("/", "-").replace("\\", "-")
    name = re.sub(r'[<>:"|?*\x00-\x1f]', "", name).strip(". ")
    return name[:120]


def rel_of(base: Path, p: Path) -> str:
    """Ruta de `p` relativa a la bóveda, en formato POSIX (la que ve el cliente)."""
    return p.resolve().relative_to(base).as_posix()


def free_path(directory: Path, stem: str, suffix: str) -> Path:
    """`stem+suffix` dentro de `directory`, añadiendo ' 2', ' 3'… si ya existe."""
    target = directory / f"{stem}{suffix}"
    n = 2
    while target.exists():
        target = directory / f"{stem} {n}{suffix}"
        n += 1
    return target


def write_text_atomic(path: Path, content: str) -> None:
    """Escribe un fichero de texto sin poder dejarlo a medias.

    `write_text` trunca primero y escribe después: si el disco se llena o el
    proceso muere en esa ventana, la nota queda vacía o cortada y el contenido
    anterior ya no existe. Aquí escribimos a un temporal en el MISMO directorio
    (para que `os.replace` sea un rename dentro del mismo sistema de ficheros, y
    por tanto atómico) y lo movemos encima: o se ve la versión vieja entera, o
    la nueva entera, nunca un híbrido.

    El temporal empieza por '.', así que si algo lo dejara huérfano no aparece
    en el árbol ni en el export (ambos filtran los nombres ocultos).

    No hacemos `fsync`: protege del corte de corriente, pero cuesta una escritura
    a disco en cada autoguardado. El fallo realista aquí (disco lleno, proceso
    muerto) ya lo cubre `os.replace`.
    """
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(content, encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


# ── Orden manual de carpetas (drag & drop en el árbol) ───────────────────────
# Cada carpeta puede llevar un `.vaultorder` (oculto, fuera del árbol/export)
# con la lista de nombres de sus hijos directos en el orden elegido por el
# usuario. Los hijos que no aparezcan ahí (recién creados, importados...) se
# añaden al final, ordenados alfabéticamente como hasta ahora.

ORDER_FILE = ".vaultorder"


def read_order(directory: Path) -> list:
    f = directory / ORDER_FILE
    if not f.exists():
        return []
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
        return [n for n in (data.get("order") or []) if isinstance(n, str)]
    # UnicodeDecodeError no es OSError (hereda de ValueError): un `.vaultorder`
    # con bytes no-UTF-8 -p.ej. plantado por una importación de ZIP, que
    # escribe el contenido tal cual sin validar codificación- se colaba sin
    # capturar y build_tree(), al ser recursivo, propagaba el fallo de esa
    # única carpeta (por profunda que estuviera) hasta romper el árbol
    # completo de la bóveda para todos los usuarios.
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, AttributeError):
        return []


def write_order(directory: Path, order: list) -> None:
    try:
        write_text_atomic(directory / ORDER_FILE,
                          json.dumps({"order": order}, ensure_ascii=False))
    except OSError:
        pass


def set_order(folder: Path, order: list) -> None:
    """Fija el orden de una carpeta, quedándose sólo con los nombres reales.

    Filtrar contra el contenido de la carpeta evita que un cliente manipulado
    escriba basura arbitraria en el `.vaultorder`.
    """
    existing = {e.name for e in folder.iterdir() if not e.name.startswith(".")}
    write_order(folder, [n for n in order if n in existing])


def rename_in_order(directory: Path, old_name: str, new_name: str) -> None:
    order = read_order(directory)
    if old_name in order:
        write_order(directory, [new_name if n == old_name else n for n in order])


def remove_from_order(directory: Path, name: str) -> None:
    order = read_order(directory)
    if name in order:
        write_order(directory, [n for n in order if n != name])


# ── Notas y carpetas privadas (invisibles desde /conocimiento) ───────────────
# A diferencia del orden (que es por carpeta), la privacidad es una propiedad
# de la nota que no depende de en qué carpeta esté en cada momento: un único
# fichero oculto en la RAÍZ de la bóveda, con la lista de rutas marcadas,
# evita reescribir un `.private` por carpeta cada vez que la nota se mueve.
# Sólo afecta a la bóveda pública (`apps.knowledge`); dentro de Cogny con
# sesión la nota se ve exactamente igual que cualquier otra.
#
# La lista mezcla notas y CARPETAS, y la marca de una carpeta se HEREDA: todo
# lo que cuelga de ella queda privado sin escribir una ruta por nota (si no,
# crear una nota dentro de una carpeta ya marcada la publicaría sin querer, y
# mover mil notas obligaría a reescribir mil entradas). Por eso la marca
# propia y la heredada se guardan por separado: quitar la de la carpeta
# devuelve a cada nota su propio estado anterior en vez de publicarlas todas.

PRIVATE_FILE = ".private.json"
# Bloqueo dedicado para el read-modify-write de `.private.json`: a diferencia
# de `.vaultorder` (uno por carpeta, colisión rara), este fichero es GLOBAL y
# lo toca cualquier rename/move/delete de la bóveda entera además del propio
# toggle — con `--workers 2 --threads 4` en gunicorn, dos peticiones que
# mutan a la vez (p.ej. borrar una nota mientras se marca otra como privada)
# perderían en silencio la escritura de la que llega segunda sin este
# candado. Mismo patrón que `_record_attachment_owner` usa para
# `.owners.json`, que tiene exactamente el mismo problema.
_PRIVATE_LOCK = ".private.lock"


def read_private(base: Path) -> set:
    f = base / PRIVATE_FILE
    if not f.exists():
        return set()
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
        return {p for p in (data.get("paths") or []) if isinstance(p, str)}
    # Mismo criterio de tolerancia que `read_order`: un fichero corrupto no
    # debe romper el árbol entero, sólo dejar de ocultar nada por esta vez.
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, AttributeError):
        return set()


def write_private(base: Path, paths: set) -> None:
    try:
        write_text_atomic(base / PRIVATE_FILE,
                          json.dumps({"paths": sorted(paths)}, ensure_ascii=False))
    except OSError:
        pass


def marked_private(private_paths: set, rel_path: str) -> bool:
    """¿`rel_path` está oculto por su propia marca o por la de una carpeta que
    lo contiene? Trabaja sobre un set ya leído para poder preguntarlo muchas
    veces (árbol, búsqueda) sin releer `.private.json` en cada elemento.
    """
    if rel_path in private_paths:
        return True
    return any(rel_path.startswith(p + "/") for p in private_paths)


def is_private(base: Path, rel_path: str) -> bool:
    return marked_private(read_private(base), rel_path)


def _mutate_private(base: Path, mutate) -> None:
    """Aplica `mutate(paths) -> (paths_nuevo, changed)` con exclusión mutua.

    `mutate` recibe el set actual y devuelve el que hay que guardar (o el
    mismo, sin tocar, si `changed` es False) — todo el read-modify-write
    ocurre con el lock tomado, así que dos llamadas concurrentes nunca se
    pisan la una a la otra.
    """
    lock_fp = open(base / _PRIVATE_LOCK, "a")
    try:
        fcntl.flock(lock_fp, fcntl.LOCK_EX)
        paths, changed = mutate(read_private(base))
        if changed:
            write_private(base, paths)
    finally:
        fcntl.flock(lock_fp, fcntl.LOCK_UN)
        lock_fp.close()


def set_private(base: Path, rel_path: str, private: bool) -> None:
    """Marca (o desmarca) una nota o una carpeta entera.

    Al desmarcar una carpeta NO se tocan las marcas de lo que hay dentro: una
    nota que ya era privada por su cuenta antes de marcar la carpeta lo sigue
    siendo después, que es justo lo que espera quien marcó la carpeta "un
    rato" para esconder una rama entera.
    """
    def mutate(paths):
        before = len(paths)
        if private:
            paths.add(rel_path)
        else:
            paths.discard(rel_path)
        return paths, len(paths) != before
    _mutate_private(base, mutate)


def rename_private(base: Path, old_rel: str, new_rel: str, is_dir: bool) -> None:
    """Reapunta la marca de privacidad tras renombrar o mover `old_rel`.

    Sólo se marcan notas sueltas, pero una nota privada puede vivir dentro de
    una carpeta que se renombra o se mueve: hay que reescribir también el
    prefijo de cualquier ruta marcada que cuelgue de ella (mismo criterio que
    `move_shares` usa para `SharedNote`).
    """
    def mutate(paths):
        changed = False
        if old_rel in paths:
            paths.discard(old_rel)
            paths.add(new_rel)
            changed = True
        if is_dir:
            prefix = old_rel + "/"
            for p in [p for p in paths if p.startswith(prefix)]:
                paths.discard(p)
                paths.add(new_rel + "/" + p[len(prefix):])
                changed = True
        return paths, changed
    _mutate_private(base, mutate)


def drop_private(base: Path, rel_path: str, is_dir: bool) -> None:
    """Quita la marca de privacidad de lo que se acaba de borrar."""
    def mutate(paths):
        before = len(paths)
        paths.discard(rel_path)
        if is_dir:
            prefix = rel_path + "/"
            paths = {p for p in paths if not p.startswith(prefix)}
        return paths, len(paths) != before
    _mutate_private(base, mutate)


# ── Enlaces públicos ─────────────────────────────────────────────────────────

def move_shares(old_rel: str, new_rel: str, is_dir: bool) -> None:
    """Reapunta los enlaces públicos tras renombrar o mover.

    El enlace vive en la BD asociado a una `path` del vault, así que mover el
    fichero sin tocar la fila deja el enlace apuntando a la nada (404 silencioso
    para quien ya lo tuviera). Con una carpeta hay que reescribir además el
    prefijo de todas las notas compartidas que cuelgan de ella.
    """
    # En transacción: mover una carpeta puede tocar N filas y quedarse a medias
    # dejaría unos enlaces apuntando al sitio nuevo y otros al viejo.
    with transaction.atomic():
        SharedNote.objects.filter(path=old_rel).update(path=new_rel)
        if not is_dir:
            return
        old_prefix = old_rel + "/"
        for share in SharedNote.objects.filter(path__startswith=old_prefix):
            share.path = new_rel + "/" + share.path[len(old_prefix):]
            share.save(update_fields=["path", "updated_at"])


def rewrite_attachment_owners(base: Path, old_rel: str, new_rel: str, is_dir: bool) -> None:
    """Reapunta `Adjuntos/.owners.json` tras renombrar o mover `old_rel`.

    Sin esto, una nota renombrada deja de ser la "dueña" registrada de sus
    propias imágenes (ver `attachment_owner`): el enlace público compartido
    sigue funcionando, pero cada `![[...]]` se pinta como "no disponible en
    la vista pública" aunque el archivo siga ahí tal cual y sea la misma
    nota — sólo cambió de nombre. Mismo criterio de prefijo que
    `move_shares`/`rename_private` para carpetas: toda nota que cuelgue de
    `old_rel/` se reapunta también. Mismo candado que `_record_attachment_owner`
    para no pisarse con una subida concurrente.
    """
    attachments_dir = base / ATTACHMENTS_DIR
    if not attachments_dir.is_dir():
        return
    lock_fp = open(attachments_dir / _ATTACHMENT_OWNERS_LOCK, "a")
    try:
        fcntl.flock(lock_fp, fcntl.LOCK_EX)
        owners = _read_attachment_owners(attachments_dir)
        changed = False
        prefix = old_rel + "/"
        for filename, note_path in list(owners.items()):
            if note_path == old_rel:
                owners[filename] = new_rel
                changed = True
            elif is_dir and note_path.startswith(prefix):
                owners[filename] = new_rel + "/" + note_path[len(prefix):]
                changed = True
        if changed:
            write_text_atomic(attachments_dir / _ATTACHMENT_OWNERS_FILE, json.dumps(owners))
            _invalidate_owners_cache(attachments_dir)
    finally:
        fcntl.flock(lock_fp, fcntl.LOCK_UN)
        lock_fp.close()


def drop_shares(rel_path: str, is_dir: bool) -> None:
    """Revoca los enlaces públicos de lo que se acaba de borrar.

    Sin esto quedarían enlaces vivos apuntando a notas que ya no existen —o
    peor, si más tarde se crea una nota nueva con la misma ruta, apuntando
    sin querer a un contenido totalmente distinto del que tenía el enlace.
    """
    SharedNote.objects.filter(path=rel_path).delete()
    if is_dir:
        SharedNote.objects.filter(path__startswith=rel_path + "/").delete()


# ── Árbol ────────────────────────────────────────────────────────────────────

_DIM_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"})
_DIM_CACHE = {}   # (ruta, mtime, tamaño) -> (ancho, alto) | None
_DIM_CACHE_MAX = 16384  # La bóveda real tiene ~11.300 imágenes: 2048 hacía que
                        # el caché se vaciara en cada reconstrucción del árbol.
_DIM_CACHE_KEY = "notes:image-dims:v1"
_DIM_CACHE_LOADED = False
_DIM_CACHE_DIRTY = False


def _load_dim_cache() -> None:
    """Trae las dimensiones leídas por otros workers o en arranques anteriores.

    El árbol se reconstruye cuando cambia una nota aunque las 11.900 imágenes
    sigan intactas. Sin esto, cada reconstrucción en un worker recién arrancado
    volvía a abrir 11.900 cabeceras (~1,3 s). La clave incluye ruta, mtime y
    tamaño: una imagen reescrita se mide de nuevo aunque quede una entrada
    antigua.
    """
    global _DIM_CACHE_LOADED
    if _DIM_CACHE_LOADED:
        return
    try:
        saved = cache.get(_DIM_CACHE_KEY) or {}
    except Exception:
        saved = {}
    if isinstance(saved, dict):
        _DIM_CACHE.update(saved)
    _DIM_CACHE_LOADED = True


def _flush_dim_cache() -> None:
    """Guarda una sola vez las medidas nuevas, al terminar de construir un árbol."""
    global _DIM_CACHE_DIRTY
    if not _DIM_CACHE_DIRTY:
        return
    try:
        cache.set(_DIM_CACHE_KEY, dict(_DIM_CACHE), 86400)
        _DIM_CACHE_DIRTY = False
    except Exception:
        # La caché es sólo una optimización: si falla, el árbol ya está listo.
        pass


def _jpeg_dimensions(fh):
    """Busca el marcador SOF en la cabecera de un JPEG sin leer la imagen."""
    if fh.read(2) != b"\xff\xd8":
        return None
    for _ in range(256):
        b = fh.read(1)
        while b == b"\xff":
            b = fh.read(1)
            if not b:
                return None
        if not b:
            return None
        marker = b[0]
        if marker == 0xD9 or 0xD0 <= marker <= 0xD7:
            continue
        if marker == 0x01:
            continue
        ln = fh.read(2)
        if len(ln) < 2:
            return None
        seglen = int.from_bytes(ln, "big")
        if seglen < 2:
            return None
        # SOF0/1/2/3/5/6/7/9/10/11/13/14/15 (no DHT/JPG/ DAC ni SOS)
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                      0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            data = fh.read(5)
            if len(data) < 5:
                return None
            h = int.from_bytes(data[1:3], "big")
            w = int.from_bytes(data[3:5], "big")
            return (w, h) if w and h else None
        fh.seek(seglen - 2, 1)
    return None


def _dimensions_from_head(head, ext):
    """Parser de cabeceras para los formatos de imagen más habituales."""
    if ext == ".png":
        if head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
            w = int.from_bytes(head[16:20], "big")
            h = int.from_bytes(head[20:24], "big")
            return (w, h) if w and h else None
    elif ext == ".gif" and head[:6] in (b"GIF87a", b"GIF89a"):
        w = int.from_bytes(head[6:8], "little")
        h = int.from_bytes(head[8:10], "little")
        return (w, h) if w and h else None
    elif ext == ".bmp" and head[:2] == b"BM":
        w = int.from_bytes(head[18:22], "little", signed=True)
        h = int.from_bytes(head[22:26], "little", signed=True)
        return (abs(w), abs(h)) if w and h else None
    elif ext == ".webp" and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        kind = head[12:16]
        if kind == b"VP8 " and len(head) >= 30:
            w = int.from_bytes(head[26:28], "little") & 0x3FFF
            h = int.from_bytes(head[28:30], "little") & 0x3FFF
            return (w, h) if w and h else None
        if kind == b"VP8L" and len(head) >= 25 and head[20] == 0x2F:
            bits = int.from_bytes(head[21:25], "little")
            w = 1 + (bits & 0x3FFF)
            h = 1 + ((bits >> 14) & 0x3FFF)
            return (w, h)
        if kind == b"VP8X" and len(head) >= 30:
            w = 1 + int.from_bytes(head[24:27], "little")
            h = 1 + int.from_bytes(head[27:30], "little")
            return (w, h)
    elif ext == ".svg":
        tag = re.search(r"<svg\b[^>]*>", head.decode("utf-8", "ignore"), re.I | re.S)
        if not tag:
            return None
        tag = tag.group(0)
        w = re.search(r"""\bwidth\s*=\s*["']\s*(\d+(?:\.\d+)?)""", tag, re.I)
        h = re.search(r"""\bheight\s*=\s*["']\s*(\d+(?:\.\d+)?)""", tag, re.I)
        wv = float(w.group(1)) if w else None
        hv = float(h.group(1)) if h else None
        if not (wv and hv):
            vb = re.search(r"""\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)""",
                           tag, re.I)
            if vb:
                wv, hv = float(vb.group(1)), float(vb.group(2))
        if wv and hv and wv > 0 and hv > 0:
            return (round(wv), round(hv))
    return None


def image_dimensions(path: Path, mtime: int = None, st=None):
    """Ancho/alto leídos de la cabecera del fichero, sin decodificarlo.

    Se usa al construir el árbol de la bóveda para que el navegador pueda
    reservar el hueco de las imágenes ANTES de descargarlas (si no, el texto
    salta bajo el cursor mientras se hace scroll). Devuelve None si el formato
    no es reconocido o la cabecera está truncada; nunca lanza. `st` permite
    reutilizar el `stat()` que ya hizo `build_tree` para ordenar la entrada.
    """
    ext = path.suffix.lower()
    if ext not in _DIM_SUFFIXES:
        return None
    global _DIM_CACHE_DIRTY
    try:
        _load_dim_cache()
        st = st if st is not None else path.stat()
        key = (str(path), int(mtime if mtime is not None else st.st_mtime), st.st_size)
        if key in _DIM_CACHE:
            dims = _DIM_CACHE[key]
            return list(dims) if dims else None
        with path.open("rb") as fh:
            if ext in (".jpg", ".jpeg"):
                dims = _jpeg_dimensions(fh)
            else:
                dims = _dimensions_from_head(fh.read(4096), ext)
        if len(_DIM_CACHE) > _DIM_CACHE_MAX:
            _DIM_CACHE.clear()
        _DIM_CACHE[key] = dims
        _DIM_CACHE_DIRTY = True
        return list(dims) if dims else None
    except (OSError, ValueError):
        return None


def build_tree(base: Path, directory: Path, private_paths: set = None,
               inherited_private: bool = False, *, _root: bool = True) -> list:
    # `private_paths` se calcula una sola vez (en la llamada de más arriba) y
    # se propaga en la recursión: evita releer `.private.json` una vez por
    # carpeta en bóvedas con muchas subcarpetas.
    if private_paths is None:
        private_paths = read_private(base)
    items = []
    try:
        # `os.scandir` da nombre, tipo y `stat()` de cada entrada con una sola
        # llamada al sistema (`Path.iterdir()` + `is_dir()` + `stat()` + el
        # `--is_symlink` hacían hasta cuatro). `base` siempre viene resuelto de
        # `root()`, así que la ruta relativa se puede recortar como string:
        # `Path.relative_to()` costaba ~0,9 s con 13.500 entradas.
        with os.scandir(directory) as it:
            entries = [e for e in it if not e.name.startswith(".")]
    except OSError:
        return items
    base_str = str(base)
    prefix = base_str if base_str.endswith(os.sep) else base_str + os.sep
    order = read_order(directory)
    rank = {name: i for i, name in enumerate(order)}
    ordered = sorted((e for e in entries if e.name in rank), key=lambda e: rank[e.name])
    rest = sorted((e for e in entries if e.name not in rank),
                  key=lambda e: (not e.is_dir(), e.name.lower()))
    for entry in ordered + rest:
        # `stat()` puede fallar si el archivo desapareció entre scandir y
        # aquí (race condition durante una operación bulk). Lo saltamos.
        try:
            is_dir = entry.is_dir()
            st = entry.stat()
            mtime = int(st.st_mtime) if not is_dir else None
        except OSError:
            continue
        # Los symlinks sí se resuelven: no vamos a publicar una ruta que
        # apunte fuera de la bóveda. Para el resto basta la ruta léxica.
        if entry.is_symlink():
            rel = rel_of(base, Path(entry.path))
        elif entry.path.startswith(prefix):
            rel = entry.path[len(prefix):]
        else:   # base relativa o ruta rara: comportamiento anterior, más lento
            rel = Path(entry.path).relative_to(base).as_posix()
        # `private` es la marca PROPIA (la que se pone y se quita desde el
        # menú) y `private_inherited` la que viene de una carpeta de arriba:
        # el frontend las necesita separadas para no ofrecer "Hacer pública"
        # en una nota que seguiría oculta por su carpeta.
        own_private = rel in private_paths
        name = entry.name
        suffix = os.path.splitext(name)[1].lower()
        if is_dir:
            items.append({
                "type": "folder", "name": name,
                "path": rel,
                "private": own_private,
                "private_inherited": inherited_private,
                "children": build_tree(base, Path(entry.path), private_paths,
                                       inherited_private or own_private, _root=False),
            })
        elif suffix == ".md":
            items.append({
                "type": "note", "name": name[:-3],
                "path": rel,
                "updated": mtime,
                "private": own_private,
                "private_inherited": inherited_private,
            })
        else:
            ext = suffix.lstrip(".")
            item = {
                "type": "file", "name": name,
                "ext": ext,
                "path": rel,
                "updated": mtime,
            }
            # Dimensiones de imagen leídas de la cabecera: el frontend las usa
            # para reservar el hueco antes de que cargue la imagen. Sólo se
            # crea un `Path` para los formatos que pueden tener dimensiones.
            if suffix in _DIM_SUFFIXES:
                dims = image_dimensions(Path(entry.path), mtime, st)
                if dims:
                    item["dims"] = dims
            items.append(item)
    if _root:
        _flush_dim_cache()
    return items


def iter_notes(base: Path):
    """Notas de la bóveda, en orden y saltando lo oculto."""
    for p in sorted(base.rglob("*.md")):
        if any(part.startswith(".") for part in p.relative_to(base).parts):
            continue
        yield p


def iter_note_entries(base: Path, exclude: set = frozenset()):
    """Entradas ``(ruta, nombre, texto, minúsculas)`` para el buscador.

    `exclude` son rutas relativas de notas O de carpetas (en ese caso cae todo
    lo que cuelga de ellas, ver `marked_private`). Se descarta ANTES de puntuar
    para que una nota privada no se coma un hueco del cupo de resultados.
    """
    for f in iter_notes(base):
        rel = rel_of(base, f)
        if exclude and marked_private(exclude, rel):
            continue
        try:
            text = f.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        yield f, f.stem, text, text.lower()


def search_notes(base: Path, terms: list, limit: int, snippet_before: int, snippet_after: int,
                 exclude: set = frozenset()):
    """Notas que contienen TODOS los términos, ordenadas por relevancia.

    Devuelve ``(ruta, fragmento)`` como antes; el ranking y el recorte viven en
    `apps.notes.search`, compartidos con el lector público.
    """
    results, _ = rank_search(iter_note_entries(base, exclude), terms,
                             limit=limit, before=snippet_before, after=snippet_after)
    for result in results:
        yield result["path"], result["snippet"]


# ── Estadísticas ─────────────────────────────────────────────────────────────

def stats(base: Path) -> dict:
    """Tamaño total de la bóveda, desglose por tipo y conteos."""
    totals = {
        "total_bytes": 0, "notes_bytes": 0, "images_bytes": 0, "other_bytes": 0,
        "n_notes": 0, "n_images": 0, "n_other": 0, "n_folders": 0,
    }
    for p in base.rglob("*"):
        try:
            if p.is_dir():
                if not p.name.startswith("."):
                    totals["n_folders"] += 1
                continue
            size = p.stat().st_size
        except OSError:
            continue
        totals["total_bytes"] += size
        ext = p.suffix.lower()
        if ext in NOTE_EXTS:
            totals["notes_bytes"] += size
            totals["n_notes"] += 1
        elif ext in IMAGE_EXTS:
            totals["images_bytes"] += size
            totals["n_images"] += 1
        else:
            totals["other_bytes"] += size
            totals["n_other"] += 1
    return totals


# ── Adjuntos ─────────────────────────────────────────────────────────────────

def to_webp(data: bytes):
    """Recodifica `data` a WebP, o `None` si no conviene (o no se puede).

    No recodifica si el archivo no es una imagen que Pillow entienda, o si el
    WebP resultante no sale más pequeño que el original.
    """
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return None
    try:
        img = Image.open(io.BytesIO(data))
        # Respetar la rotación EXIF antes de re-codificar.
        img = ImageOps.exif_transpose(img)
        # Convertir paletas/CMYK a RGB(A), que es lo que admite WebP.
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGBA" if "A" in img.mode else "RGB")
        buf = io.BytesIO()
        img.save(buf, "WEBP", quality=85, method=6)
        out = buf.getvalue()
        return out if len(out) < len(data) else None
    except Exception:
        # Pillow no entiende el formato: se guarda el original tal cual.
        return None


# Extensión según el formato real que Pillow detecta al abrir los bytes —
# nunca el `Content-Type` que manda el cliente, que podría falsearse — para
# los casos en que el navegador no le da al `File` pegado del portapapeles
# un nombre con extensión reconocible (varía según navegador/SO: Chrome suele
# poner "image.png", pero no es garantía universal). Sin esto el adjunto se
# guardaba sin extensión y `safe_content_type` lo servía como descarga
# forzada en vez de pintarse en el <img>: la imagen "se pegaba" (el POST
# devolvía éxito) pero nunca llegaba a verse — el bug era 100% dependiente
# del navegador/método usado para copiar, de ahí que fuera intermitente.
_PILLOW_FORMAT_EXT = {
    "JPEG": ".jpg", "PNG": ".png", "GIF": ".gif", "BMP": ".bmp",
    "WEBP": ".webp", "TIFF": ".tiff",
}


def _sniff_image_ext(data: bytes):
    """Extensión real de `data` según Pillow, o `None` si no reconoce el formato."""
    try:
        from PIL import Image
    except ImportError:
        return None
    try:
        return _PILLOW_FORMAT_EXT.get(Image.open(io.BytesIO(data)).format)
    except Exception:
        return None


def save_upload(base: Path, uploaded_file, note_path: str = "") -> Path:
    """Guarda un adjunto en la bóveda y devuelve su ruta final.

    Si es una imagen ráster la recodificamos a WebP (~30-50% menos peso sin
    pérdida visible). Animados (gif), vectoriales (svg) y formatos que Pillow no
    entiende se guardan tal cual.

    Todos los adjuntos aterrizan SIEMPRE en `Adjuntos/`: la nota los referencia
    como `![[nombre]]`, que resuelve por nombre de archivo en toda la bóveda, así
    que su ubicación física no afecta al renderizado y las mantenemos juntas.

    `note_path`, si se indica, queda registrado como la nota que subió este
    adjunto (ver `attachment_owner`) — sólo lo usa la resolución de assets del
    enlace público, para no publicar por su nombre un adjunto sin relación con
    la nota que se comparte.
    """
    target_dir = base / ATTACHMENTS_DIR
    target_dir.mkdir(parents=True, exist_ok=True)

    name = sanitize_name(uploaded_file.name)
    ext = Path(uploaded_file.name or "").suffix.lower()

    data = None
    if ext not in IMAGE_EXTS and ext != ".svg":
        # Sin extensión reconocible: puede ser cualquier adjunto legítimo
        # (un .zip, un .pdf…) o una imagen pegada sin nombre útil. Miramos
        # los bytes para no perder el segundo caso.
        data = b"".join(uploaded_file.chunks())
        real_ext = _sniff_image_ext(data)
        if real_ext:
            ext = real_ext
            name = (Path(name).stem or "imagen") + real_ext

    optimized = None
    if ext in IMAGE_EXTS and ext not in KEEP_AS_IS:
        # Sólo leemos el fichero entero en memoria si es una imagen ráster
        # candidata; para un pdf o un zip nos ahorramos el viaje.
        optimized = to_webp(data if data is not None else b"".join(uploaded_file.chunks()))

    if optimized is not None:
        target = free_path(target_dir, Path(name).stem or "imagen", ".webp")
        target.write_bytes(optimized)
    else:
        stem, suffix = Path(name).stem, Path(name).suffix
        target = free_path(target_dir, stem, suffix)
        if data is not None:
            target.write_bytes(data)
        else:
            with open(target, "wb") as fp:
                for chunk in uploaded_file.chunks():
                    fp.write(chunk)

    if note_path:
        _record_attachment_owner(target_dir, target.name, note_path)
    return target


_OWNERS_CACHE = {}  # directorio -> (firma del fichero, mapa de dueños)


def _invalidate_owners_cache(attachments_dir: Path) -> None:
    _OWNERS_CACHE.pop(attachments_dir, None)


def _read_attachment_owners(attachments_dir: Path) -> dict:
    """Mapa de dueños, con caché por proceso mientras el fichero no cambie.

    Cada adjunto de un enlace compartido consultaba este fichero de 1,4 MB y
    lo parseaba de nuevo (10 ms × 20 imágenes = 200 ms por petición). La firma
    `(mtime_ns, size, ino)` es gratis y cambia siempre porque las escrituras
    son atómicas (`os.replace`), así que no hay ventana de datos viejos.
    """
    path = attachments_dir / _ATTACHMENT_OWNERS_FILE
    try:
        st = path.stat()
        signature = (st.st_mtime_ns, st.st_size, st.st_ino)
    except OSError:
        _invalidate_owners_cache(attachments_dir)
        return {}
    cached = _OWNERS_CACHE.get(attachments_dir)
    if cached and cached[0] == signature:
        return cached[1]
    try:
        owners = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if len(_OWNERS_CACHE) > 8:
        _OWNERS_CACHE.clear()
    _OWNERS_CACHE[attachments_dir] = (signature, owners)
    return owners


def _record_attachment_owner(attachments_dir: Path, filename: str, note_path: str) -> None:
    lock_fp = open(attachments_dir / _ATTACHMENT_OWNERS_LOCK, "a")
    try:
        fcntl.flock(lock_fp, fcntl.LOCK_EX)
        owners = _read_attachment_owners(attachments_dir)
        owners[filename] = note_path
        write_text_atomic(attachments_dir / _ATTACHMENT_OWNERS_FILE, json.dumps(owners))
        _invalidate_owners_cache(attachments_dir)
    finally:
        fcntl.flock(lock_fp, fcntl.LOCK_UN)
        lock_fp.close()


def attachment_owner(base: Path, attachment_path: Path):
    """Ruta (relativa a la bóveda) de la nota que subió este adjunto, o `None`
    si no hay registro — adjunto anterior a este control, o fuera de
    `Adjuntos/`.

    Lee `.owners.json` del disco en cada llamada: bien para resolver UN
    adjunto suelto, pero quien necesite la respuesta para TODOS los
    adjuntos de una carpeta (un bucle sobre `iterdir()`/`rglob()`) debe usar
    `read_attachment_owners` una vez y mirar el dict en memoria — llamar a
    esta función dentro de ese bucle repite la misma lectura+parseo de
    fichero una vez por adjunto (con la bóveda ya en varios miles, eso pasó
    de milisegundos a minutos; fue justo el fallo que `shared_note_assets`
    tenía hasta que el backfill de dueños hizo el fichero lo bastante grande
    para notarlo)."""
    attachments_dir = base / ATTACHMENTS_DIR
    try:
        rel = attachment_path.relative_to(attachments_dir)
    except ValueError:
        return None
    return _read_attachment_owners(attachments_dir).get(str(rel).replace("\\", "/"))


def read_attachment_owners(base: Path) -> dict:
    """Todo el mapa `{nombre_de_adjunto: ruta_de_nota}` de una sola vez —
    una única lectura+parseo de `.owners.json`, para quien necesite mirar la
    propiedad de MUCHOS adjuntos en el mismo bucle (ver el aviso en
    `attachment_owner`)."""
    return _read_attachment_owners(base / ATTACHMENTS_DIR)


def set_attachment_owner(base: Path, attachment_path: Path, note_path: str) -> None:
    """Registra a mano qué nota es la dueña de un adjunto ya existente.

    `save_upload` ya hace esto al subir uno nuevo; esta versión pública
    existe para el caso contrario: un adjunto que YA está en `Adjuntos/` sin
    dueño registrado (típicamente, de antes de que existiera este control) y
    que un proceso de mantenimiento (ver el comando de gestión
    `backfill_attachment_owners`) determina sin ambigüedad a qué nota
    pertenece. No valida que `attachment_path` esté dentro de `Adjuntos/`
    el que llama ya lo sabe por construcción (viene de listar esa carpeta).
    """
    attachments_dir = base / ATTACHMENTS_DIR
    _record_attachment_owner(attachments_dir, attachment_path.name, note_path)


# ── Referencias a adjuntos dentro del markdown de una nota ──────────────────
# Las tres sintaxis que el vault entiende para "esto es una imagen/adjunto":
# wikilink de Obsidian (`![[nombre]]`, con alias opcional `|...`), markdown
# estándar (`![alt](ruta)`) y un `<img src="...">` suelto. La usa tanto la
# resolución del enlace público (`apps.notes.views._resolve_asset_ref`) como
# cualquier proceso de mantenimiento que necesite saber qué adjuntos
# menciona una nota (ver `backfill_attachment_owners`).
ASSET_REF_RE = re.compile(
    r'!\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]|!\[[^\]]*\]\(([^)\s]+)\)|<img\s[^>]*src=["\']([^"\']+)["\']',
    re.IGNORECASE,
)


def extract_asset_refs(content: str) -> set:
    """Referencias a adjuntos (nombres o rutas, tal cual aparecen en el
    texto) dentro del markdown de una nota. Descarta URLs externas
    (`http(s):`, `data:`, `mailto:`) — nunca son un adjunto del vault."""
    refs = set()
    for m in ASSET_REF_RE.finditer(content or ""):
        ref = (m.group(1) or m.group(2) or m.group(3) or "").strip()
        if ref and not re.match(r"^(https?:|data:|mailto:)", ref, re.IGNORECASE):
            refs.add(ref)
    return refs


def _rewrite_embed_names(text: str, names: dict) -> str:
    """Reapunta `![[nombre]]` tras renombrar imágenes, de una sola pasada.

    Antes se compilaba un regex por imagen y se aplicaban todos a cada nota
    (500 renames × 1.400 notas ≈ 700.000 sustituciones). Una sola alternación
    hace el trabajo lineal en el tamaño de la nota. Los nombres más largos van
    primero para que `cap.png` no gane a `cap.png 2.png`.
    """
    if not names:
        return text
    pattern = re.compile(
        r"(?<=!\[\[)(" + "|".join(re.escape(n) for n in
                                  sorted(names, key=len, reverse=True)) + r")(?=[|\]])"
    )
    return pattern.sub(lambda m: names[m.group(1)], text)


def optimize_images(base: Path):
    """Recodifica a WebP las imágenes ráster de la bóveda, in-place.

    Generador de eventos (dicts) para que quien llama decida cómo enseñarlos:
    la web los va escupiendo como NDJSON para pintar una barra de progreso y la
    API se queda sólo con el último.

        {"phase":"scan"}
        {"phase":"start","total":N}
        {"phase":"progress","i":k,"total":N,"name":…,"converted":c,"skipped":s,"saved_bytes":b}
        {"phase":"rewriting","notes":M}
        {"phase":"done","converted":…,"skipped":…,"saved_bytes":…}
        {"phase":"error","error":…}
    """
    yield {"phase": "scan"}
    candidates = []
    try:
        for p in base.rglob("*"):
            try:
                if not p.is_file():
                    continue
            except OSError:
                continue
            ext = p.suffix.lower()
            if ext in KEEP_AS_IS or ext not in IMAGE_EXTS:
                continue
            candidates.append(p)
    except OSError as exc:
        yield {"phase": "error", "error": f"Error escaneando: {exc}"}
        return

    total = len(candidates)
    yield {"phase": "start", "total": total}

    converted = skipped = saved_bytes = 0
    renames = []

    for i, img_path in enumerate(candidates, start=1):
        def progress():
            return {"phase": "progress", "i": i, "total": total, "name": img_path.name,
                    "converted": converted, "skipped": skipped, "saved_bytes": saved_bytes}
        try:
            orig_size = img_path.stat().st_size
            new_data = to_webp(img_path.read_bytes())
        except OSError:
            new_data = None
        if new_data is None:
            skipped += 1
            yield progress()
            continue
        new_path = img_path.with_suffix(".webp")
        if new_path.exists() and new_path != img_path:
            new_path = free_path(img_path.parent, img_path.stem, ".webp")
        try:
            new_path.write_bytes(new_data)
            if new_path != img_path:
                try:
                    img_path.unlink()
                except OSError as exc:
                    log.warning("optimize: unlink %s falló: %s", img_path, exc)
        except OSError as exc:
            log.warning("optimize: write %s falló: %s", new_path, exc)
            skipped += 1
            yield progress()
            continue
        saved_bytes += orig_size - len(new_data)
        converted += 1
        renames.append((img_path.name, new_path.name))
        # Un evento cada 5 imágenes para no inundar el wire (~10/s típico).
        if i % 5 == 0 or i == total:
            yield progress()

    # Reescribir referencias en notas: sólo dentro de embeds ![[nombre]] (la
    # sintaxis con la que esta app inserta imágenes), no un replace ciego que
    # podría corromper prosa que mencione el mismo nombre por coincidencia.
    if renames:
        names = {old: new for old, new in renames if old != new}
        md_files = list(base.rglob("*.md"))
        yield {"phase": "rewriting", "notes": len(md_files)}
        for md in md_files:
            try:
                text = md.read_text(encoding="utf-8")
            except OSError:
                continue
            new_text = _rewrite_embed_names(text, names)
            if new_text != text:
                try:
                    write_text_atomic(md, new_text)
                except OSError as exc:
                    log.warning("optimize: write md %s falló: %s", md, exc)

    yield {"phase": "done", "converted": converted,
           "skipped": skipped, "saved_bytes": saved_bytes}


# ── Export / import ──────────────────────────────────────────────────────────

# Comprimir de nuevo formatos que ya traen su propia compresión sólo gasta CPU
# (la bóveda real tiene ~11.000 webp): se guardan tal cual en el ZIP.
_ZIP_STORED_EXTS = frozenset({
    ".webp", ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".avif", ".ico",
    ".pdf", ".zip", ".mp4", ".webm", ".mp3", ".m4a", ".ogg", ".woff2",
})


def _zip_compression(arcname: str) -> int:
    return (zipfile.ZIP_STORED if Path(arcname).suffix.lower() in _ZIP_STORED_EXTS
            else zipfile.ZIP_DEFLATED)


def export_zip(base: Path):
    """Comprime la bóveda entera. Devuelve `(fichero_temporal, tamaño)`.

    Escribimos a un fichero temporal en disco (no a `BytesIO`): para bóvedas de
    cientos de MB evita mantener el ZIP entero en RAM por duplicado, una vez al
    construirlo y otra al leerlo. `TemporaryFile` no deja rastro en disco: el
    hueco se libera solo al cerrarse, incluso si el proceso muere a medias.
    """
    tmp = tempfile.TemporaryFile()
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in base.rglob("*"):
            if f.is_file() and not any(p.startswith(".") for p in f.parts):
                arcname = str(f.relative_to(base))
                zf.write(f, arcname=arcname, compress_type=_zip_compression(arcname))
    size = tmp.tell()
    tmp.seek(0)
    return tmp, size


def export_files_zip(files):
    """Comprime una lista concreta de archivos. `files` es un iterable de
    `(payload, arcname)`, donde `payload` puede ser una `Path` (se lee del
    disco tal cual) o `bytes` (contenido ya transformado — p. ej. las
    imágenes reconvertidas a PNG por `imagesexport.to_png`). Mismo patrón que
    `export_zip` (fichero temporal, no `BytesIO`) y mismo motivo: no duplicar
    el contenido en RAM — aquí importa menos por el tamaño (son imágenes, no
    la bóveda entera) pero mantiene un único sitio con el patrón correcto de
    `TemporaryFile` + `ZipFile`.
    """
    tmp = tempfile.TemporaryFile()
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zf:
        for payload, arcname in files:
            compress_type = _zip_compression(arcname)
            if isinstance(payload, (bytes, bytearray)):
                zf.writestr(arcname, payload, compress_type=compress_type)
            else:
                zf.write(payload, arcname=arcname, compress_type=compress_type)
    size = tmp.tell()
    tmp.seek(0)
    return tmp, size


def import_zip(base: Path, fileobj, mode: str = "merge") -> None:
    """Extrae un ZIP de bóveda. `mode="replace"` sustituye lo que hubiera.

    Levanta `VaultError` con el mensaje ya redactado si el ZIP no sirve.
    """
    try:
        with zipfile.ZipFile(fileobj, "r") as zf:
            members = [info for info in zf.infolist() if not info.is_dir()]
            if sum(info.file_size for info in members) > MAX_IMPORT_UNCOMPRESSED:
                raise VaultError("El ZIP supera el tamaño máximo permitido al descomprimir")
            # Valida TODAS las rutas (misma regla que el resto de operaciones:
            # sin ".." y con profundidad acotada) antes de tocar el disco, para
            # no dejar una importación a medias si una entrada es inválida.
            try:
                targets = [(info, safe_path(base, info.filename)) for info in members]
            except VaultError as exc:
                raise VaultError(f"Ruta inválida en el ZIP ({exc})") from exc

            if mode != "replace":
                _extract(zf, targets)
                return

            if not targets:
                # Un ZIP sin entradas no lanza excepción al "extraerlo" (no hay
                # nada que iterar), así que sin este corte "reemplazar" con un
                # ZIP vacío se leería como éxito y tiraría el respaldo entero.
                raise VaultError("El ZIP está vacío: no hay nada con qué reemplazar la bóveda")

            # Modo "replace": borrar y extraer después deja la bóveda vacía y sin
            # rehacer si la extracción falla a medias (disco lleno, ZIP corrupto en
            # una entrada que sólo se descubre al leerla). En vez de borrar,
            # apartamos lo actual con un `rename` —barato, mismo sistema de
            # ficheros— y sólo lo tiramos cuando la importación ha terminado bien.
            # Si algo falla, lo devolvemos a su sitio y el usuario no pierde nada.
            #
            # Todo esto asume que sólo UNA importación "replace" toca `base` a la
            # vez. gunicorn corre con `--threads 4` (gthread): varios hilos
            # comparten el mismo `os.getpid()`, así que dos "replace" concurrentes
            # del mismo worker podían generar el mismo nombre de stash y pisarse
            # entre sí — carrera confirmada de extremo a extremo (10 peticiones
            # concurrentes -> varias fallaban con 500, y en el peor caso alguna
            # importación ya terminada con éxito perdía sus ficheros porque el
            # siguiente "replace" los barría al mismo stash compartido antes de
            # borrarlo). `fcntl.flock` —a propósito, no `fcntl.lockf`: los locks
            # POSIX de `lockf` son por proceso y NO bloquean a otro hilo del mismo
            # proceso, justo el caso que hay que cubrir aquí— serializa todos los
            # "replace" de esta bóveda; el nombre del stash pasa a un UUID por
            # operación como defensa adicional, ya sin depender de la exclusión
            # mutua para no colisionar.
            lock_path = base / _IMPORT_LOCK_NAME
            lock_fp = open(lock_path, "a")
            try:
                try:
                    fcntl.flock(lock_fp, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except OSError as exc:
                    raise VaultError(
                        "Ya hay una importación en curso sobre esta bóveda; "
                        "inténtalo de nuevo en unos segundos",
                        409,
                    ) from exc

                stash = base / f".import-anterior-{uuid.uuid4().hex}"
                stash.mkdir(exist_ok=True)
                moved = []
                try:
                    for it in base.iterdir():
                        if it.name.startswith("."):
                            continue
                        it.rename(stash / it.name)
                        moved.append(it.name)
                    _extract(zf, targets)
                except Exception:
                    # Deshacer: quitamos lo poco que se haya extraído y restauramos.
                    for it in base.iterdir():
                        if it.name.startswith("."):
                            continue
                        shutil.rmtree(it, ignore_errors=True) if it.is_dir() else it.unlink(missing_ok=True)
                    for name in moved:
                        try:
                            (stash / name).rename(base / name)
                        except OSError:
                            log.exception("import: no se pudo restaurar %s", name)
                    shutil.rmtree(stash, ignore_errors=True)
                    raise
                shutil.rmtree(stash, ignore_errors=True)
            finally:
                fcntl.flock(lock_fp, fcntl.LOCK_UN)
                lock_fp.close()
    except zipfile.BadZipFile as exc:
        raise VaultError("ZIP inválido") from exc
    except OSError as exc:
        raise VaultError(
            f"No se pudo importar (la bóveda anterior sigue intacta): {exc}", 500) from exc


def _extract(zf, targets) -> None:
    for info, target in targets:
        target.parent.mkdir(parents=True, exist_ok=True)
        with open(target, "wb") as fp:
            fp.write(zf.read(info))


def reject_attachments_root(base: Path, target: Path, verb: str) -> None:
    """Corta operaciones sobre la carpeta `Adjuntos/` de la RAÍZ de la bóveda.

    Es la única carpeta con ruta fija que el backend impone (`save_upload`
    sube ahí siempre): moverla, copiarla o renombrarla dejaría subidas
    futuras creando una "Adjuntos" nueva y vacía en la raíz, duplicando la
    carpeta y rompiendo la resolución de adjuntos existentes. Las TRES
    operaciones que pueden tocarla (mover, renombrar y borrar) llaman a este
    mismo guardia en `apps.notes.views`.
    """
    if target == base / ATTACHMENTS_DIR:
        raise VaultError(f"La carpeta de adjuntos no se puede {verb}")
