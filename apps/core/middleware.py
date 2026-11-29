"""Middleware que inyecta variables globales (tema) y habilita el CORS de subidas."""
import secrets

from django.conf import settings
from django.http import HttpResponse
from django.utils.deprecation import MiddlewareMixin

from .cache_utils import safe_delete, safe_get, safe_set

# Cache corta: evita una consulta a BD en cada petición anónima (lector
# público de /conocimiento, notas compartidas, login...) sin dejar los temas
# del propietario desactualizados más de unos segundos tras cambiarlos.
_OWNER_THEME_CACHE_KEY = "cogny:owner_theme"
_PUBLIC_THEME_CACHE_KEY = "cogny:public_theme"
_THEME_CACHE_TTL = 30


def invalidate_theme_cache():
    """Llamar al guardar cualquiera de los dos temas del propietario.

    Se tiran los dos: si el público está en «same», cambiar el personal tiene
    que cambiar también lo que ven los visitantes.
    """
    safe_delete(_OWNER_THEME_CACHE_KEY)
    safe_delete(_PUBLIC_THEME_CACHE_KEY)


class GlobalContextMiddleware(MiddlewareMixin):
    """Expone el tema activo como `request.bh_theme`.

    Con sesión: gana el tema guardado en la cuenta de quien ha entrado.
    Sin sesión (enlace de /conocimiento, nota compartida, login...): se
    aplica el tema público que el propietario elige en Ajustes, no una
    preferencia local del visitante. Es independiente del tema personal:
    el dueño puede leer con Drácula y dejar el enlace en Alto contraste.
    """

    def process_request(self, request):
        if request.user.is_authenticated and getattr(request.user, "theme", None):
            theme = request.user.theme
        else:
            theme = self._public_theme()
        request.bh_theme = theme
        return None

    @staticmethod
    def _owner_theme():
        theme = safe_get(_OWNER_THEME_CACHE_KEY)
        if theme is None:
            from apps.accounts.models import User
            theme = (
                User.objects.filter(role=User.ROLE_OWNER)
                .values_list("theme", flat=True)
                .first()
                or "dark"
            )
            safe_set(_OWNER_THEME_CACHE_KEY, theme, _THEME_CACHE_TTL)
        return theme

    @classmethod
    def _public_theme(cls):
        from apps.accounts.models import User

        theme = safe_get(_PUBLIC_THEME_CACHE_KEY)
        if theme is None:
            theme = (
                User.objects.filter(role=User.ROLE_OWNER)
                .values_list("public_theme", flat=True)
                .first()
                or User.PUBLIC_THEME_SAME
            )
            safe_set(_PUBLIC_THEME_CACHE_KEY, theme, _THEME_CACHE_TTL)
        if theme == User.PUBLIC_THEME_SAME:
            return cls._owner_theme()
        return theme

    def process_response(self, request, response):
        # Refresca la cookie con el tema actual para que el script inline del <html>
        # pueda leerlo antes de que cargue el CSS.
        theme = getattr(request, "bh_theme", None)
        if theme and request.COOKIES.get("bh_theme") != theme:
            response.set_cookie(
                "bh_theme", theme, max_age=60 * 60 * 24 * 365 * 5, samesite="Lax"
            )
        return response


class ContentSecurityPolicyMiddleware(MiddlewareMixin):
    """CSP con nonce por petición: defensa en profundidad frente al Stored XSS
    de las notas (el saneado real va en el cliente, con DOMPurify sobre el
    HTML de `marked` — ver notes.js/shared.js/conocimiento.js). Si ese saneado
    fallara alguna vez, `script-src` sin `unsafe-inline` sigue bloqueando que
    un `<script>` o un manejador `onerror=...` inyectado en una nota se
    ejecute.

    Los `<script>` inline propios de la app (el puente plantilla→JS de
    `base.html`, login, perfil) llevan `nonce="{{ csp_nonce }}"` —
    lo expone `apps.core.context_processors.global_context`. `style-src`
    admite `unsafe-inline` porque KaTeX posiciona las fórmulas con estilos
    inline por elemento; no hay forma razonable de dar nonce a eso.
    """

    def process_request(self, request):
        request.csp_nonce = secrets.token_urlsafe(16)
        return None

    def process_response(self, request, response):
        # Una vista puede querer una política MÁS estricta que la de la app para
        # su respuesta (los ficheros subidos por el usuario —logos de marca,
        # adjuntos de la bóveda pública— se sirven con `sandbox`). Si ya la ha
        # puesto, se respeta: pisarla aquí convertía ese endurecimiento en
        # código muerto sin que nada avisara.
        if response.has_header("Content-Security-Policy"):
            return response
        nonce = getattr(request, "csp_nonce", "")
        upload_host = getattr(settings, "UPLOAD_HOST", "")
        connect_src = "'self'" + (f" https://{upload_host}" if upload_host else "")
        response["Content-Security-Policy"] = "; ".join([
            "default-src 'self'",
            f"script-src 'self' 'nonce-{nonce}'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data:",
            "font-src 'self'",
            f"connect-src {connect_src}",
            "worker-src 'self'",
            "object-src 'none'",
            "base-uri 'self'",
            "frame-ancestors 'self'",
        ])
        return response


class UploadCorsMiddleware(MiddlewareMixin):
    """CORS acotado al import de bóvedas desde el host de subidas DNS-only.

    El import de una bóveda completa puede pesar cientos de MB y Cloudflare corta
    en 100 MB, así que el cliente lo manda a `UPLOAD_HOST` (subdominio gris, fuera
    del proxy). Eso lo convierte en una petición cross-origin, que necesita:

    - responder al preflight `OPTIONS` (lo dispara la cabecera `X-CSRFToken`),
    - `Allow-Credentials` para que viaje la cookie de sesión — sin ella el import
      sería anónimo y devolvería 302 al login.

    Sólo se permite el origen canónico del sitio y sólo sobre `/api/notes/import`:
    este host esquiva Cloudflare, así que no debe abrir nada más.
    """

    _PATH = "/api/notes/import"

    def _allowed_origin(self, request):
        origin = request.headers.get("Origin", "")
        if not origin or request.path != self._PATH:
            return None
        canonical = {
            f"https://{h}" for h in settings.ALLOWED_HOSTS
            if h not in ("127.0.0.1", "localhost", "*")
            and h != getattr(settings, "UPLOAD_HOST", "")
        }
        return origin if origin in canonical else None

    def process_request(self, request):
        # Preflight: se responde antes de llegar a la vista (y antes de CSRF/auth).
        if request.method == "OPTIONS":
            origin = self._allowed_origin(request)
            if origin:
                resp = HttpResponse(status=204)
                resp["Access-Control-Allow-Origin"] = origin
                resp["Access-Control-Allow-Credentials"] = "true"
                resp["Access-Control-Allow-Methods"] = "POST, OPTIONS"
                resp["Access-Control-Allow-Headers"] = "X-CSRFToken, Content-Type"
                resp["Access-Control-Max-Age"] = "86400"
                resp["Vary"] = "Origin"
                return resp
        return None

    def process_response(self, request, response):
        origin = self._allowed_origin(request)
        if origin:
            response["Access-Control-Allow-Origin"] = origin
            response["Access-Control-Allow-Credentials"] = "true"
            response["Vary"] = "Origin"
        return response
