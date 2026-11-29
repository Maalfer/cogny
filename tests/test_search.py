"""Tests del núcleo de búsqueda compartido por los dos lectores."""
from django.test import SimpleTestCase

from apps.notes.search import parse_query, rank_search


class ParseQueryTests(SimpleTestCase):
    def test_palabras_y_frases_entre_comillas(self):
        self.assertEqual(parse_query('  "Blue Team"  CHMOD  '), ['blue team', 'chmod'])

    def test_una_frase_es_un_solo_termino(self):
        self.assertEqual(parse_query('"chmod blue"'), ['chmod blue'])

    def test_termino_repetido_no_cuenta_dos_veces(self):
        self.assertEqual(parse_query('chmod CHMOD'), ['chmod'])

    def test_comilla_sin_cerrar_no_se_queda_en_el_termino(self):
        self.assertEqual(parse_query('"chmod'), ['chmod'])

    def test_consulta_vacia(self):
        self.assertEqual(parse_query('   '), [])


class RankSearchTests(SimpleTestCase):
    def test_orden_por_relevancia_no_por_ruta(self):
        data = [
            ('aaa.md', 'aaa', 'chmod mencionado una vez',
             'chmod mencionado una vez'),
            ('zzz.md', 'chmod', 'chmod chmod chmod, guía de chmod',
             'chmod chmod chmod, guía de chmod'),
        ]
        results, total = rank_search(data, ['chmod'])
        self.assertEqual([r['path'] for r in results], ['zzz.md', 'aaa.md'])
        self.assertEqual(total, 2)

    def test_la_frase_exacta_no_admite_terminos_separados(self):
        data = [
            ('junto.md', 'junto', 'trabaja en blue team hoy', 'trabaja en blue team hoy'),
            ('separado.md', 'separado', 'blue y después team',
             'blue y después team'),
        ]
        results, total = rank_search(data, ['blue team'])
        self.assertEqual([r['path'] for r in results], ['junto.md'])
        self.assertEqual(total, 1)

    def test_todos_los_terminos_son_obligatorios(self):
        data = [
            ('uno.md', 'uno', 'gato y perro', 'gato y perro'),
            ('dos.md', 'dos', 'sólo gato', 'sólo gato'),
        ]
        results, total = rank_search(data, ['gato', 'perro'])
        self.assertEqual([r['path'] for r in results], ['uno.md'])
        self.assertEqual(total, 1)

    def test_fragmento_se_centra_en_el_grupo_de_terminos(self):
        body = ('índice de contenidos ' * 20) + 'aguja en el pajar'
        data = [('n.md', 'n', body, body.lower())]
        results, total = rank_search(data, ['aguja'], limit=1, before=10, after=10)
        self.assertEqual(total, 1)
        self.assertIn('aguja', results[0]['snippet'])
        self.assertTrue(results[0]['snippet'].startswith('…'))

    def test_el_limite_no_afecta_al_total(self):
        data = [(f'n{i}.md', f'n{i}', 'aguja', 'aguja') for i in range(5)]
        results, total = rank_search(data, ['aguja'], limit=2)
        self.assertEqual(len(results), 2)
        self.assertEqual(total, 5)

    def test_los_titulos_ganan_a_un_cuerpo_largo(self):
        data = [
            ('01-index.md', 'índice', 'kubernetes ' + 'texto ' * 80,
             'kubernetes ' + 'texto ' * 80),
            ('99-guia.md', 'kubernetes', 'kubernetes: apunte breve',
             'kubernetes: apunte breve'),
        ]
        results, _ = rank_search(data, ['kubernetes'], before=100)
        self.assertEqual(results[0]['path'], '99-guia.md')
