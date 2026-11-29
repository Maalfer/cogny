"""Enlace compartido con escritura: `/s/<token>/save`.

El enlace de sólo lectura y el editable comparten token; lo único que los
separa es `SharedNote.can_write`. Lo que se comprueba, por orden de
importancia:

1. Sin `can_write` el endpoint de guardado NO existe (404) y la nota no cambia:
   que la marca por defecto sea "sólo lectura" no sirve de nada si el POST
   funciona igual.
2. Con `can_write` se escribe de verdad, y lo escrito es lo que ve la
   siguiente visita.
3. Quitar el permiso más tarde cierra la puerta a quien ya tenía el enlace.
4. El enlace sigue siendo de UNA nota: no hay forma de tocar otra, ni de
   renombrar, borrar o leer la bóveda con él.
5. En modo escritura el mismo enlace también expone el API JSON de la nota y
   de sus adjuntos (`/s/<token>/note`, `/s/<token>/assets...`), pensado para
   dárselo a una IA que gestione la nota por HTTP sin sesión.
6. El enlace editable CADUCA a los 10 minutos (`SharedNote.expires_at`), para
   que no quede escribible para siempre porque el dueño olvide revocarlo. Al
   vencer, la nota deja de estar compartida y todo `/s/<token>/...` da 404.
   El enlace de sólo lectura también puede limitarse en el modal; si no se
   envía duración (o se pide «forever»/0) conserva el comportamiento de
   siempre: sin caducidad.
"""
import io
import json
from datetime import timedelta

from django.test import override_settings
from django.utils import timezone

from apps.accounts.models import User
from apps.notes.models import SharedNote

from .base import VaultTestCase


class SharedWriteTests(VaultTestCase):
    def setUp(self):
        super().setUp()
        self.owner = self.make_user()
        self.client.force_login(self.owner)
        self.write_note("Carpeta/nota.md", "contenido original")
        self.write_note("Carpeta/otra.md", "la otra nota")

    def _share(self, can_write=False, **extra):
        return self.json_post("/api/notes/share/create", {
            "path": "Carpeta/nota.md", "can_write": can_write, **extra,
        }).json()

    def _save(self, token, content, client=None):
        return (client or self.client_class()).post(
            f"/s/{token}/save", data=json.dumps({"content": content}),
            content_type="application/json")

    def _disk(self, rel="Carpeta/nota.md"):
        return (self.vault_dir / rel).read_text(encoding="utf-8")

    # ── 1. Sólo lectura ──

    def test_un_lector_no_puede_consultar_el_token_de_un_enlace(self):
        """`share_status` devuelve la credencial: no basta con tener sesión."""
        token = self._share()["token"]
        viewer = self.make_user("lector", role=User.ROLE_VIEWER)
        self.client.force_login(viewer)
        resp = self.client.get("/api/notes/share/status?path=Carpeta/nota.md")
        self.assertEqual(resp.status_code, 403)
        self.assertNotIn(token, resp.content.decode())

    def test_la_cadena_true_no_crea_un_enlace_editable(self):
        """`bool("true")` es True en Python; el JSON debe traer un booleano."""
        res = self.json_post("/api/notes/share/create", {
            "path": "Carpeta/nota.md", "can_write": "true"})
        self.assertEqual(res.status_code, 200)
        self.assertFalse(res.json()["can_write"])
        self.assertEqual(self._save(res.json()["token"], "no").status_code, 404)

    def test_sin_permiso_de_escritura_el_guardado_no_existe(self):
        token = self._share()["token"]
        self.assertEqual(self._save(token, "intento de sobrescritura").status_code, 404)
        self.assertEqual(self._disk(), "contenido original")

    def test_por_defecto_el_enlace_es_de_solo_lectura(self):
        # Sin `can_write` en el cuerpo, ni siquiera como False: el enlace de
        # toda la vida no puede volverse editable por omisión.
        res = self.json_post("/api/notes/share/create", {"path": "Carpeta/nota.md"}).json()
        self.assertFalse(res["can_write"])
        self.assertFalse(SharedNote.objects.get(token=res["token"]).can_write)

    # ── 2. Escritura ──

    def test_con_permiso_se_escribe_y_se_ve_lo_escrito(self):
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        resp = self._save(token, "texto de quien tiene el enlace", client=anon)
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.json()["success"])
        self.assertEqual(self._disk(), "texto de quien tiene el enlace")
        self.assertContains(anon.get(f"/s/{token}/"), "texto de quien tiene el enlace")

    def test_la_pagina_editable_carga_el_editor_y_la_de_lectura_no(self):
        editable = self._share(can_write=True)["token"]
        page = self.client_class().get(f"/s/{editable}/")
        self.assertContains(page, "balucm.js")
        self.assertContains(page, "puedes editarla")

        SharedNote.objects.filter(token=editable).update(can_write=False)
        page = self.client_class().get(f"/s/{editable}/")
        self.assertNotContains(page, "balucm.js")
        self.assertContains(page, "sólo lectura")

    def test_un_cuerpo_que_no_es_texto_no_se_escribe(self):
        token = self._share(can_write=True)["token"]
        resp = self.client_class().post(f"/s/{token}/save", data=json.dumps({"content": 42}),
                                        content_type="application/json")
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self._disk(), "contenido original")

    def test_una_nota_enorme_se_rechaza(self):
        from apps.notes import vault
        token = self._share(can_write=True)["token"]
        resp = self._save(token, "x" * (vault.MAX_NOTE_BYTES + 1))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self._disk(), "contenido original")

    def test_get_no_vale_para_escribir(self):
        token = self._share(can_write=True)["token"]
        self.assertEqual(self.client_class().get(f"/s/{token}/save").status_code, 405)

    # ── 3. Revocar ──

    def test_quitar_el_permiso_cierra_la_puerta_a_quien_ya_tenia_el_enlace(self):
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        self.assertEqual(self._save(token, "primero", client=anon).status_code, 200)
        self._share(can_write=False)          # el dueño lo pasa a sólo lectura
        self.assertEqual(self._save(token, "segundo", client=anon).status_code, 404)
        self.assertEqual(self._disk(), "primero")

    def test_dejar_de_compartir_tambien_corta_la_escritura(self):
        token = self._share(can_write=True)["token"]
        self.json_post("/api/notes/share/revoke", {"path": "Carpeta/nota.md"})
        self.assertEqual(self._save(token, "fantasma").status_code, 404)
        self.assertEqual(self._disk(), "contenido original")

    def test_borrar_la_nota_no_deja_el_enlace_escribiendo_en_su_ruta(self):
        token = self._share(can_write=True)["token"]
        self.json_post("/api/notes/delete", {"path": "Carpeta/nota.md"})
        self.assertEqual(self._save(token, "resucitada").status_code, 404)
        self.assertFalse((self.vault_dir / "Carpeta/nota.md").exists())

    # ── 5. Sigue siendo UNA nota ──

    def test_el_enlace_no_alcanza_a_otra_nota(self):
        token = self._share(can_write=True)["token"]
        # No hay parámetro de ruta que valga: el token ya dice qué nota es.
        resp = self.client_class().post(
            f"/s/{token}/save",
            data=json.dumps({"content": "pisada", "path": "Carpeta/otra.md"}),
            content_type="application/json")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self._disk("Carpeta/otra.md"), "la otra nota")
        self.assertEqual(self._disk(), "pisada")

    def test_el_enlace_no_da_acceso_a_la_boveda(self):
        self._share(can_write=True)
        anon = self.client_class()
        for url in ("/api/notes/tree", "/api/notes/save", "/api/notes/delete"):
            self.assertIn(anon.get(url).status_code, (302, 403, 405), url)

    # ── Estado que consume el modal ──

    def test_status_y_list_dicen_si_el_enlace_es_editable(self):
        self._share(can_write=True)
        status = self.client.get("/api/notes/share/status?path=Carpeta/nota.md").json()
        self.assertTrue(status["can_write"])
        listed = self.client.get("/api/notes/share/list").json()["shares"]
        self.assertEqual([s["can_write"] for s in listed], [True])

    # ── 7. Caducidad del enlace editable ──

    def test_el_enlace_editable_nace_con_10_minutos_de_vida(self):
        res = self._share(can_write=True)
        self.assertIsNotNone(res["expires_at"])
        self.assertAlmostEqual(res["expires_in"], 600, delta=15)
        share = SharedNote.objects.get(token=res["token"])
        self.assertAlmostEqual(
            (share.expires_at - timezone.now()).total_seconds(), 600, delta=15)

    def test_cuando_caduca_la_nota_deja_de_estar_compartida(self):
        token = self._share(can_write=True)["token"]
        # Se adelanta el reloj de la fila en vez de esperar 10 minutos reales.
        SharedNote.objects.filter(token=token).update(
            expires_at=timezone.now() - timedelta(seconds=1))
        anon = self.client_class()
        self.assertEqual(anon.get(f"/s/{token}/").status_code, 404)
        self.assertEqual(anon.get(f"/s/{token}/note").status_code, 404)
        self.assertEqual(anon.get(f"/s/{token}/llms.txt").status_code, 404)
        self.assertEqual(self._save(token, "tarde", client=anon).status_code, 404)
        self.assertEqual(self._disk(), "contenido original")

    def test_status_y_list_ya_no_ven_el_enlace_caducado(self):
        token = self._share(can_write=True)["token"]
        SharedNote.objects.filter(token=token).update(
            expires_at=timezone.now() - timedelta(seconds=1))
        status = self.client.get("/api/notes/share/status?path=Carpeta/nota.md").json()
        self.assertFalse(status["shared"])
        self.assertEqual(self.client.get("/api/notes/share/list").json()["shares"], [])
        # El barrido que hace el modal/panel borra la fila ya muerta.
        self.assertFalse(SharedNote.objects.filter(token=token).exists())

    def test_el_enlace_de_lectura_no_caduca(self):
        res = self._share(can_write=False)
        self.assertIsNone(res["expires_at"])
        self.assertIsNone(res["expires_in"])
        self.assertIsNone(SharedNote.objects.get(token=res["token"]).expires_at)

    def test_guardar_de_nuevo_rearma_los_10_minutos(self):
        token = self._share(can_write=True)["token"]
        SharedNote.objects.filter(token=token).update(
            expires_at=timezone.now() + timedelta(minutes=1))
        res = self._share(can_write=True)
        self.assertEqual(res["token"], token)
        self.assertAlmostEqual(res["expires_in"], 600, delta=15)

    # ── Duración elegida por el dueño ──

    def test_duracion_personalizada_en_minutos_y_horas(self):
        res = self._share(can_write=True, duration_minutes=90)
        self.assertAlmostEqual(res["expires_in"], 90 * 60, delta=15)
        self.assertEqual(res["duration_minutes"], 90)
        self.assertEqual(res["duration_label"], "1 h 30 min")

        res = self._share(can_write=True, duration_minutes=120)
        self.assertEqual(res["duration_minutes"], 120)
        self.assertEqual(res["duration_label"], "2 h")
        self.assertAlmostEqual(res["expires_in"], 7200, delta=15)

    def test_duracion_como_texto_tambien_vale(self):
        res = self._share(can_write=True, duration_minutes="45")
        self.assertEqual(res["duration_minutes"], 45)
        self.assertAlmostEqual(res["expires_in"], 45 * 60, delta=15)

    def test_la_duracion_viaja_en_el_estado_y_en_la_lista(self):
        self._share(can_write=True, duration_minutes=180)
        status = self.client.get(
            "/api/notes/share/status?path=Carpeta/nota.md").json()
        self.assertEqual(status["duration_minutes"], 180)
        self.assertEqual(status["duration_label"], "3 h")
        listed = self.client.get("/api/notes/share/list").json()["shares"]
        self.assertEqual(listed[0]["duration_minutes"], 180)
        self.assertEqual(status["limits"]["default_minutes"], 10)
        self.assertEqual(status["limits"]["min_minutes"], 1)
        self.assertEqual(status["limits"]["max_minutes"], 1440)

    def test_los_limites_se_mandan_incluso_sin_enlace(self):
        status = self.client.get(
            "/api/notes/share/status?path=Carpeta/nota.md").json()
        self.assertFalse(status["shared"])
        self.assertEqual(status["limits"]["default_minutes"], 10)

    def test_cambiar_la_duracion_rearma_el_contador(self):
        token = self._share(can_write=True, duration_minutes=10)["token"]
        SharedNote.objects.filter(token=token).update(
            expires_at=timezone.now() + timedelta(minutes=1))
        res = self._share(can_write=True, duration_minutes=240)
        self.assertEqual(res["token"], token)
        self.assertEqual(res["duration_minutes"], 240)
        self.assertAlmostEqual(res["expires_in"], 240 * 60, delta=15)

    def test_duraciones_fuera_de_rango_se_rechazan_sin_crear_enlace(self):
        for bad in (0, -5, 1441, 10 ** 9, "abc", "1e3", 1.5, True):
            resp = self.json_post("/api/notes/share/create", {
                "path": "Carpeta/nota.md",
                "can_write": True,
                "duration_minutes": bad,
            })
            self.assertEqual(resp.status_code, 400, bad)
            self.assertIn("error", resp.json(), bad)
        self.assertFalse(SharedNote.objects.exists())

    def test_el_enlace_de_lectura_puede_no_caducar(self):
        # 0 (y "forever", ver abajo) significan «sin caducidad» en lectura.
        res = self._share(can_write=False, duration_minutes=0)
        self.assertIsNone(res["expires_at"])
        self.assertIsNone(res["duration_minutes"])
        self.assertIsNone(SharedNote.objects.get(token=res["token"]).expires_at)

    def test_la_lectura_tambien_puede_tener_duracion(self):
        res = self._share(can_write=False, duration_minutes=90)
        self.assertAlmostEqual(res["expires_in"], 90 * 60, delta=15)
        self.assertEqual(res["duration_minutes"], 90)
        self.assertEqual(res["duration_label"], "1 h 30 min")
        share = SharedNote.objects.get(token=res["token"])
        self.assertFalse(share.can_write)
        self.assertIsNotNone(share.expires_at)
        # Sigue siendo un enlace de lectura: con él no se puede escribir.
        anon = self.client_class()
        self.assertEqual(self._save(res["token"], "no", client=anon).status_code, 404)
        self.assertEqual(self._disk(), "contenido original")
        # La duración viaja en el estado, igual que en los enlaces editables.
        status = self.client.get(
            "/api/notes/share/status?path=Carpeta/nota.md").json()
        self.assertEqual(status["duration_minutes"], 90)
        page = anon.get(f"/s/{res['token']}/")
        self.assertContains(page, "sólo lectura · caduca en 1 h 30 min")

    def test_la_lectura_acepta_forever_y_la_escritura_no(self):
        res = self._share(can_write=False, duration_minutes="forever")
        self.assertIsNone(res["expires_at"])
        self.assertIsNone(SharedNote.objects.get(token=res["token"]).expires_at)
        for value in ("forever", 0):
            bad = self.json_post("/api/notes/share/create", {
                "path": "Carpeta/otra.md", "can_write": True,
                "duration_minutes": value,
            })
            self.assertEqual(bad.status_code, 400, value)
        self.assertFalse(SharedNote.objects.filter(path="Carpeta/otra.md").exists())

    def test_apagar_la_escritura_con_duracion_la_mantiene(self):
        token = self._share(can_write=True, duration_minutes=240)["token"]
        res = self._share(can_write=False, duration_minutes=60)
        self.assertEqual(res["token"], token)
        self.assertFalse(res["can_write"])
        self.assertEqual(res["duration_minutes"], 60)
        self.assertAlmostEqual(res["expires_in"], 3600, delta=15)

    def test_la_lectura_caducada_deja_de_servir_la_nota(self):
        token = self._share(can_write=False, duration_minutes=1)["token"]
        SharedNote.objects.filter(token=token).update(
            expires_at=timezone.now() - timedelta(seconds=1))
        self.assertEqual(self.client_class().get(f"/s/{token}/").status_code, 404)
        status = self.client.get(
            "/api/notes/share/status?path=Carpeta/nota.md").json()
        self.assertFalse(status["shared"])

    @override_settings(SHARE_WRITE_MAX_MINUTES=60)
    def test_el_tope_es_configurable_por_instalacion(self):
        limits = self.client.get(
            "/api/notes/share/status?path=Carpeta/nota.md").json()["limits"]
        self.assertEqual(limits["max_minutes"], 60)
        self.assertEqual(self._share(can_write=True, duration_minutes=59)["duration_minutes"], 59)
        bad = self.json_post("/api/notes/share/create", {
            "path": "Carpeta/nota.md", "can_write": True, "duration_minutes": 61,
        })
        self.assertEqual(bad.status_code, 400)
        self.assertIn("1 h", bad.json()["error"])

    def test_apagar_la_escritura_quita_la_caducidad(self):
        token = self._share(can_write=True)["token"]
        res = self._share(can_write=False)
        self.assertEqual(res["token"], token)
        self.assertIsNone(res["expires_at"])
        self.assertIsNone(SharedNote.objects.get(token=token).expires_at)
        self.assertEqual(self.client_class().get(f"/s/{token}/").status_code, 200)


# ── API de la nota editable (para una IA, sin sesión) ──
# Un enlace creado con `can_write` expone además el API JSON de la nota y de
# sus adjuntos: leer/reescribir contenido (`/s/<token>/note`), listar y subir
# (`/s/<token>/assets`) y descargar o borrar un adjunto concreto
# (`/s/<token>/assets/<name>`). El token en la URL ES la credencial, igual
# que en el resto de la superficie pública.


class SharedEditableApiTests(VaultTestCase):
    def setUp(self):
        super().setUp()
        self.owner = self.make_user()
        self.client.force_login(self.owner)
        self.write_note("Carpeta/nota.md", "contenido original")

    def _share(self, can_write=False, **extra):
        return self.json_post("/api/notes/share/create", {
            "path": "Carpeta/nota.md", "can_write": can_write, **extra,
        }).json()

    def _fake_image(self, name="foto.png"):
        f = io.BytesIO(b"\x89PNG\r\n\x1a\n" + b"0" * 64)
        f.name = name
        return f

    # ── Lectura/escritura del contenido ──

    def test_lee_la_nota_sin_sesion_como_json(self):
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        r = anon.get(f"/s/{token}/note")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(body["path"], "Carpeta/nota.md")
        self.assertEqual(body["content"], "contenido original")

    def test_reescribe_la_nota_sin_sesion_ni_csrf(self):
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        r = anon.post(f"/s/{token}/note", data='{"content": "reescrito por la IA"}',
                      content_type="application/json")
        self.assertEqual(r.status_code, 200)
        self.assertEqual((self.vault_dir / "Carpeta/nota.md").read_text(),
                         "reescrito por la IA")

    def test_un_enlace_de_solo_lectura_no_expone_el_api(self):
        token = self._share(can_write=False)["token"]
        anon = self.client_class()
        self.assertEqual(anon.get(f"/s/{token}/note").status_code, 404)
        self.assertEqual(anon.post(f"/s/{token}/note",
                                   data='{"content": "colado"}',
                                   content_type="application/json").status_code, 404)
        self.assertEqual((self.vault_dir / "Carpeta/nota.md").read_text(),
                         "contenido original")

    def test_no_alcanza_a_otra_nota_ni_a_la_boveda(self):
        token = self._share(can_write=True)["token"]
        self.write_note("Carpeta/secreta.md", "no debería salir por aquí")
        anon = self.client_class()
        self.assertNotIn("secreta", anon.get(f"/s/{token}/note").json()["content"])
        self.assertEqual(anon.get(f"/s/{token}/tree").status_code, 404)

    def test_un_cuerpo_que_no_es_texto_no_se_escribe(self):
        token = self._share(can_write=True)["token"]
        r = self.client_class().post(f"/s/{token}/note", data='{"content": 42}',
                                     content_type="application/json")
        self.assertEqual(r.status_code, 400)

    def test_metodos_no_permitidos(self):
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        self.assertEqual(anon.delete(f"/s/{token}/note").status_code, 405)
        self.assertEqual(anon.delete(f"/s/{token}/assets").status_code, 405)
        self.assertEqual(anon.post(f"/s/{token}/assets/x.png").status_code, 405)

    # ── Adjuntos ──

    def test_sube_un_adjunto_y_queda_en_adjuntos(self):
        token = self._share(can_write=True)["token"]
        r = self.client_class().post(f"/s/{token}/assets", {"file": self._fake_image()})
        self.assertEqual(r.status_code, 201)
        name = r.json()["name"]
        self.assertTrue((self.vault_dir / "Adjuntos" / name).is_file())

    def test_lista_lo_que_la_nota_referencia_en_el_texto(self):
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        name = anon.post(f"/s/{token}/assets", {"file": self._fake_image()}).json()["name"]
        anon.post(f"/s/{token}/note", data=f'{{"content": "hola ![[{name}]]"}}',
                  content_type="application/json")
        assets = anon.get(f"/s/{token}/assets").json()["assets"]
        self.assertEqual([a["name"] for a in assets], [name])
        self.assertEqual(assets[0]["ref"], name)

    def test_lista_tambien_lo_subido_aunque_la_nota_no_lo_mencione(self):
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        name = anon.post(f"/s/{token}/assets", {"file": self._fake_image()}).json()["name"]
        assets = anon.get(f"/s/{token}/assets").json()["assets"]
        self.assertEqual([a["name"] for a in assets], [name])
        self.assertIsNone(assets[0]["ref"])

    def test_descarga_y_borra_un_adjunto_propio(self):
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        name = anon.post(f"/s/{token}/assets", {"file": self._fake_image()}).json()["name"]
        self.assertEqual(anon.get(f"/s/{token}/assets/{name}").status_code, 200)
        self.assertEqual(anon.delete(f"/s/{token}/assets/{name}").status_code, 200)
        self.assertFalse((self.vault_dir / "Adjuntos" / name).exists())
        self.assertEqual(anon.get(f"/s/{token}/assets/{name}").status_code, 404)

    def test_no_alcanza_un_adjunto_de_otra_nota_aunque_coincida_el_nombre(self):
        self.write_note("Carpeta/otra.md", "otra nota")
        up = self.client.post("/api/notes/upload",
                              {"file": self._fake_image("compartido.png"),
                               "note": "Carpeta/otra.md"})
        name = up.json()["name"]
        token = self._share(can_write=True)["token"]
        anon = self.client_class()
        self.assertEqual(anon.get(f"/s/{token}/assets/{name}").status_code, 404)
        self.assertEqual(anon.delete(f"/s/{token}/assets/{name}").status_code, 404)
        self.assertTrue((self.vault_dir / "Adjuntos" / name).exists())

    def test_no_expone_adjuntos_de_un_enlace_de_solo_lectura(self):
        token = self._share(can_write=False)["token"]
        anon = self.client_class()
        self.assertEqual(anon.get(f"/s/{token}/assets").status_code, 404)
        self.assertEqual(anon.post(f"/s/{token}/assets",
                                   {"file": self._fake_image()}).status_code, 404)

    def test_un_adjunto_sin_dueno_registrado_tampoco_se_alcanza(self):
        (self.vault_dir / "Adjuntos").mkdir(exist_ok=True)
        (self.vault_dir / "Adjuntos" / "huerfano.png").write_bytes(b"x")
        token = self._share(can_write=True)["token"]
        self.assertEqual(
            self.client_class().get(f"/s/{token}/assets/huerfano.png").status_code, 404)
