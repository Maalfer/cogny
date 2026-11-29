"""Utilidades comunes a los tests.

Cada test corre sobre una bóveda propia en un directorio temporal: nunca se
toca la bóveda real, y el orden de ejecución deja de importar.
"""
import shutil
import tempfile
from copy import deepcopy
from pathlib import Path

from django.conf import settings
from django.core.cache import cache
from django.test import TestCase, override_settings

from apps.accounts.models import User


class VaultTestCase(TestCase):
    """Test con una bóveda vacía en disco, borrada al terminar.

    La bóveda cuelga de un directorio temporal propio en vez de ir directa a
    `/tmp`, para que `vault_dir.parent` —donde varios tests comprueban que NADA
    se ha escrito fuera de la bóveda— sea un sitio privado de este test. Con la
    bóveda colgando de `/tmp` esas comprobaciones miraban un directorio
    compartido: un fichero ajeno con el nombre equivocado las hacía fallar, y
    los restos de una ejecución anterior (con otro usuario) rompían el test.
    """

    def setUp(self):
        super().setUp()
        self.tmp_root = Path(tempfile.mkdtemp(prefix="cogny-test-"))
        self.addCleanup(shutil.rmtree, self.tmp_root, True)
        self.vault_dir = self.tmp_root / "vault"
        self.vault_dir.mkdir()
        # La caché de la bóveda vive en disco y la comparten los workers. Antes
        # los tests hacían `cache.clear()` sobre la caché de PRODUCCIÓN: cada
        # `manage.py test` enfriaba el árbol de la app y podía dejar el fichero
        # de lock creado por root, que luego www-data no podía abrir. Ahora cada
        # test usa su propia caché temporal, dentro del mismo directorio que se
        # borra al terminar.
        test_caches = deepcopy(settings.CACHES)
        test_caches["default"]["LOCATION"] = str(self.tmp_root / "cache")
        # `DATA_ROOT` también: de él cuelga lo que la app guarda fuera de la
        # bóveda (los logos de las marcas de PDF, por ejemplo). Sin redirigirlo,
        # un test escribiría en los datos reales de la instalación.
        patcher = override_settings(VAULT_ROOT=self.vault_dir, DATA_ROOT=self.tmp_root,
                                    CACHES=test_caches)
        patcher.enable()
        self.addCleanup(patcher.disable)
        cache.clear()

    # ── Ayudas ──

    def make_user(self, username="tester", role=User.ROLE_OWNER, password="clave-de-prueba"):
        return User.objects.create_user(username=username, password=password, role=role)

    def write_note(self, rel: str, content: str = "hola") -> Path:
        target = self.vault_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        return target

    def json_post(self, url: str, payload: dict):
        return self.client.post(url, data=payload, content_type="application/json")
