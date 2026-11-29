"""Bóveda pública `/conocimiento` — lector anónimo de sólo lectura.

Dos capas bien separadas:

* Lo **público** (`reader`, `master_entry`, `api_*`) pasa por `access.py` y sólo
  sabe leer. No hay aquí ni un endpoint que escriba: la garantía de "sólo
  lectura" es que las operaciones de escritura no existen en esta superficie,
  no que el frontend esconda los botones.
* Lo **administrativo** (`config_*`, `links_*`) es del propietario con sesión, y
  es lo que consume la tarjeta de Ajustes.

El contenido sale de `apps.notes.vault`, el mismo módulo que usa la web con
sesión: una sola implementación de las reglas del sistema de ficheros.
"""
import contextlib
import fcntl
import hashlib
import json
import mimetypes
import threading
import time
from pathlib import Path
from urllib.parse import quote

from django.conf import settings
from django.contrib.auth.decorators import login_required
from django.http import Http404, HttpResponse, JsonResponse
from django.shortcuts import redirect, render
from django.views.decorators.http import require_GET, require_POST

from apps.accounts.permissions import require_owner
from apps.core.api import as_bool, as_int, as_text, error_response as _err, json_body
from apps.core.cache_utils import safe_get, safe_set
from apps.notes import vault
from apps.notes.vault import VaultError

from . import access
from .cachekeys import search_key, tree_key
from .models import MasterLink, PublicVault

# Cuántos resultados devuelve el buscador público.
SEARCH_LIMIT = 30

# La bóveda pública la abre gente que no controlamos y suele llegar en oleadas
# (un grupo de alumnos entrando a la vez). Nada de lo que se sirve aquí cambia
# a cada petición: el árbol tarda ~1 s en construirse y pesa megabytes, y una
# búsqueda releía las 1400 notas. Todo eso va en caché compartida por los
# workers de gunicorn; la puerta de acceso se ejecuta ANTES, así que nadie sin
# permiso puede aprovecharse de lo cacheado.
TREE_TTL = 60
SEARCH_TTL = 30
INDEX_TTL = 60

# Índice en memoria por worker: texto en minúsculas de las notas públicas.
# 5 MB de markdown valen menos que releer 1400 ficheros en cada búsqueda.
_note_index = {"root": None, "at": 0.0, "notes": []}
_index_lock = threading.Lock()
_tree_lock = threading.Lock()

# Extensiones que se pueden enseñar EMBEBIDAS sin riesgo. Todo lo demás se
# sirve como descarga: un `.html` o un `.svg` servido en línea corre JavaScript
# en nuestro propio origen, y esto lo abre cualquiera de internet.
INLINE_EXTS = {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif", ".ico",
    ".pdf", ".mp4", ".webm", ".ogg", ".mp3", ".wav", ".m4a",
}


# ════════════ Público ════════════

@access.public_view
@require_GET
def reader(request):
    """La bóveda navegable. El contenido lo pide el cliente a `api_*`."""
    vault.root()
    return render(request, "knowledge/reader.html", {
        "open_path": request.GET.get("n", ""),
        "grant_kind": request.public_grant.get("k", ""),
    })


@require_GET
def master_entry(request, token):
    """Canjea un enlace maestro y deja al visitante dentro."""
    cfg, link = access.enter_with_master(request, token)
    response = redirect(access.reader_url(request.GET.get("n", "")))
    access.set_grant(response, cfg, access.GRANT_MASTER, master_token=link.token)
    return response


def _private_stamp(root) -> int:
    """Huella del fichero de privacidad, para que un cambio de permisos se
    note en la caché en la misma petición (no 60 s después)."""
    try:
        return (root / vault.PRIVATE_FILE).stat().st_mtime_ns
    except OSError:
        return 0


def _public_index(root) -> dict:
    """Árbol que consume el lector: notas+carpetas, y los adjuntos como una
    lista plana de rutas.

    Antes se mandaban los ~11.800 adjuntos como objetos completos dentro del
    árbol (2,1 MB por carga) aunque la interfaz los oculta en el índice: sólo
    los necesita para resolver `![[imagen.png]]`. Como rutas planas pesan una
    fracción y el cliente las indexa igual.
    """
    private = vault.read_private(root)
    files = []

    def clean(items):
        out = []
        for it in items:
            if it.get("private"):
                continue                       # carpeta privada: se corta entera
            kind = it["type"]
            if kind == "file":
                files.append(it["path"])
            elif kind == "folder":
                out.append({"type": "folder", "name": it["name"], "path": it["path"],
                            "children": clean(it.get("children") or [])})
            elif kind == "note":
                out.append({"type": "note", "name": it["name"], "path": it["path"],
                            "updated": it.get("updated")})
        return out

    return {"tree": clean(vault.build_tree(root, root, private)),
            "files": sorted(files)}


def _get_note_index(root):
    """Texto de las notas públicas, en memoria y con validez corta.

    Se construye una vez por worker cada INDEX_TTL segundos. La privacidad se
    comprueba aparte en cada búsqueda: si el dueño esconde una nota, deja de
    encontrarse aunque el índice todavía no se haya reconstruido.
    """
    # La generación de la bóveda entra en la clave: una nota nueva o editada
    # deja de esperar a que caduque INDEX_TTL para poder buscarse.
    tag = f"{root}:{vault.vault_version()}"
    now = time.monotonic()
    with _index_lock:
        if _note_index["root"] == tag and now - _note_index["at"] < INDEX_TTL:
            return _note_index["notes"]
        private = vault.read_private(root)
        notes = []
        for f in vault.iter_notes(root):
            rel = vault.rel_of(root, f)
            if vault.marked_private(private, rel):
                continue
            try:
                text = f.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            notes.append((rel, f.stem, text, text.lower()))
        _note_index.update(root=tag, at=now, notes=notes)
        return notes


@contextlib.contextmanager
def _tree_build_lock():
    """Cerrojo de hilo y, si se puede, también de proceso.

    El fichero de `flock` vive junto a la caché compartida. Si otro usuario lo
    creó con permisos distintos (por ejemplo, los tests corridos como root),
    no se puede abrir: en ese caso seguimos sólo con el cerrojo de hilos, que
    ya evita la mayor parte del trabajo duplicado, pero sin tumbar la página.
    """
    with _tree_lock:
        fp = None
        try:
            location = Path(settings.CACHES["default"]["LOCATION"])
            location.mkdir(parents=True, exist_ok=True)
            fp = (location / ".tree-build.lock").open("a+b")
            fcntl.flock(fp, fcntl.LOCK_EX)
        except OSError:
            if fp is not None:
                fp.close()
            fp = None
        try:
            yield
        finally:
            if fp is not None:
                try:
                    fcntl.flock(fp, fcntl.LOCK_UN)
                finally:
                    fp.close()


def _cached_tree(root, stamp: int) -> bytes:
    """Árbol serializado, construido como máximo una vez por la bóveda.

    Sin el cerrojo, en un arranque en frío los cuatro hilos del worker veían
    la caché vacía y los cuatro recorrían la bóveda: 30 alumnos llegando a la
    vez tardaban 6 s en vez de 1 s. El segundo `get` dentro del cerrojo evita
    que quien esperaba repita el trabajo; el `flock` hace lo mismo entre los
    dos workers de gunicorn, que no comparten el cerrojo de hilos.
    """
    key = tree_key(stamp)
    payload = safe_get(key)
    if payload is None:
        with _tree_build_lock():
            payload = safe_get(key)
            if payload is None:
                payload = json.dumps(_public_index(root), ensure_ascii=False,
                                     separators=(",", ":")).encode("utf-8")
                safe_set(key, payload, TREE_TTL)
    return payload


@access.public_api
@require_GET
def api_tree(request):
    root = vault.root()
    # La versión de la bóveda entra en la huella: cualquier cambio en una nota
    # (o en su orden) rompe la caché en la misma petición, sin esperar al TTL.
    stamp = (_private_stamp(root), vault.vault_version())
    payload = _cached_tree(root, stamp)
    # La huella se calcula sobre los bytes que se van a servir, no sólo sobre
    # `.private.json`: antes, al crear o editar notas, el ETag seguía igual y el
    # lector recibía un 304 eterno aunque la caché ya tuviera el árbol nuevo.
    etag = f'"{hashlib.blake2s(payload, digest_size=8).hexdigest()}"'
    if request.META.get("HTTP_IF_NONE_MATCH") == etag:
        resp = HttpResponse(status=304)
    else:
        resp = HttpResponse(payload, content_type="application/json; charset=utf-8")
    # Ya serializado: ni se recorre el disco ni se vuelve a convertir a JSON en
    # cada alumno que abre el lector. El ETag evita reenviar los ~775 KB mientras
    # el árbol cacheado no cambia (como máximo, TREE_TTL segundos).
    resp["Cache-Control"] = "private, max-age=60"
    resp["ETag"] = etag
    return resp


@access.public_api
@require_GET
def api_note(request):
    root = vault.root()
    try:
        target = vault.safe_path(root, request.GET.get("path", ""))
    except VaultError as exc:
        return _err(str(exc), exc.status)
    if not target.is_file() or target.suffix.lower() != ".md":
        return _err("Nota no encontrada", 404)
    rel = vault.rel_of(root, target)
    if vault.is_private(root, rel):
        # 404 y no 403: igual que la bóveda pública desactivada (ver
        # `access.check`), no hay que confirmar que la ruta existe.
        return _err("Nota no encontrada", 404)
    st = target.stat()
    etag = f'"{st.st_mtime_ns}-{st.st_size}"'
    if request.META.get("HTTP_IF_NONE_MATCH") == etag:
        resp = HttpResponse(status=304)
    else:
        resp = JsonResponse({
            "path": rel,
            "name": target.stem,
            "content": target.read_text(encoding="utf-8"),
            "updated": int(st.st_mtime),
        })
        resp["ETag"] = etag
    # `private`: el contenido es público para quien tiene la cookie, pero un
    # proxy compartido NO debe guardar respuestas decididas por esa cookie.
    resp["Cache-Control"] = "private, max-age=60"
    return resp


@access.public_api
@require_GET
def api_search(request):
    root = vault.root()
    query = (request.GET.get("q") or "").strip()
    terms = [t.lower() for t in query.split() if t]
    if not terms:
        return JsonResponse({"results": []})
    # La huella de privacidad va en la clave: si una nota se esconde, su
    # resultado cacheado deja de servirse al instante.
    stamp = _private_stamp(root)
    key = search_key(query.lower(), stamp)
    results = safe_get(key)
    if results is None:
        private = vault.read_private(root)
        results = []
        for rel, name, text, low in _get_note_index(root):
            if vault.marked_private(private, rel):
                continue
            if not all(t in low for t in terms):
                continue
            idx = low.find(terms[0])
            results.append({
                "path": rel, "name": name,
                "snippet": text[max(0, idx - 40):idx + 80].replace("\n", " "),
            })
            if len(results) >= SEARCH_LIMIT:
                break
        safe_set(key, results, SEARCH_TTL)
    resp = JsonResponse({"results": results})
    resp["Cache-Control"] = "private, max-age=30"
    return resp


@access.public_view
@require_GET
def api_asset(request):
    """Sirve un adjunto de la bóveda, endurecido para ojos ajenos.

    Va con `public_view` y no con `public_api` porque un `<img>` que caduque
    debe fallar como imagen rota, no pintar un JSON.
    """
    root = vault.root()
    try:
        target = vault.safe_path(root, request.GET.get("path", ""))
    except VaultError:
        raise Http404
    if not target.is_file():
        raise Http404
    ext = target.suffix.lower()
    if ext == ".md":
        # Las notas se leen por `api_note`, que es quien las renderiza.
        raise Http404
    # Un adjunto de una nota privada no debe quedar accesible por URL directa
    # sólo porque la propia nota (la única que lo enlaza) ya esté oculta.
    # `attachment_owner` es `None` en adjuntos sin dueño registrado (subidos
    # antes de este control, o compartidos entre varias notas): esos se
    # sirven igual que siempre, por diseño — no hay forma de saber si "la"
    # nota dueña está privada cuando puede haber varias, o ninguna registrada.
    owner = vault.attachment_owner(root, target)
    if owner and vault.is_private(root, owner):
        raise Http404

    content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    # Antes esto abría el fichero y lo enviaba con FileResponse: un PDF de 200 MB
    # secuestraba uno de los pocos hilos de gunicorn durante toda la descarga.
    # La autorización ya la ha hecho `public_view`; nginx sirve el fichero por
    # una ruta `internal` que no se puede pedir desde fuera, y el hilo queda
    # libre para seguir atendiendo a los demás alumnos.
    rel = vault.rel_of(root, target)
    response = HttpResponse(content_type=content_type)
    response["X-Accel-Redirect"] = "/internal/knowledge/" + quote(rel, safe="/")
    if ext not in INLINE_EXTS:
        response["Content-Disposition"] = f'attachment; filename="{target.name}"'
    # Aunque sólo sirvamos tipos de la lista en línea, el cinturón y los
    # tirantes: nada de adivinar el tipo y nada de ejecutar nada.
    response["X-Content-Type-Options"] = "nosniff"
    response["Content-Security-Policy"] = "default-src 'none'; sandbox"
    response["Cache-Control"] = "private, max-age=300"
    return response


# ════════════ Administración (propietario, con sesión) ════════════

def _config_json(request, cfg: PublicVault) -> dict:
    return {
        "enabled": cfg.enabled,
        "grant_days": cfg.grant_days,
        "url": request.build_absolute_uri("/conocimiento/"),
    }


def _link_json(request, link: MasterLink) -> dict:
    return {
        "id": link.id,
        "name": link.name,
        "url": request.build_absolute_uri(link.path()),
        "visits": link.visits,
        "created_at": link.created_at.isoformat(),
        "last_used_at": link.last_used_at.isoformat() if link.last_used_at else None,
    }


@login_required
@require_owner
@require_GET
def config_get(request):
    return JsonResponse(_config_json(request, PublicVault.get()))


@login_required
@require_owner
@require_POST
@json_body
def config_save(request):
    cfg = PublicVault.get()

    if "enabled" in request.data:
        cfg.enabled = as_bool(request.data.get("enabled"))

    if "grant_days" in request.data:
        days = as_int(request.data.get("grant_days"))
        if days is None or not 1 <= days <= 365:
            return _err("El permiso debe durar entre 1 y 365 días")
        cfg.grant_days = days

    cfg.save()
    return JsonResponse({"success": True, **_config_json(request, cfg)})


@login_required
@require_owner
@require_GET
def links_list(request):
    return JsonResponse({"links": [
        _link_json(request, link)
        for link in MasterLink.objects.filter(revoked=False)
    ]})


@login_required
@require_owner
@require_POST
@json_body
def links_create(request):
    link = MasterLink.objects.create(name=as_text(request.data.get("name")).strip()[:80])
    return JsonResponse({"success": True, "link": _link_json(request, link)}, status=201)


@login_required
@require_owner
@require_POST
@json_body
def links_revoke(request):
    link = MasterLink.objects.filter(pk=as_int(request.data.get("id")),
                                     revoked=False).first()
    if not link:
        return _err("Enlace no encontrado", 404)
    # Se marca en vez de borrarse: `access.read_grant` mira esta fila para echar
    # también a quien ya había entrado con ese enlace.
    link.revoked = True
    link.save(update_fields=["revoked"])
    return JsonResponse({"success": True})
