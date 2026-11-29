"""Núcleo del buscador de texto de la bóveda.

Lo usan la web con sesión y el lector público para que ambos ordenen, recorten
y entiendan la consulta exactamente igual. No depende de Django ni del disco:
recibe entradas ya leídas ``(ruta, nombre, texto, texto_en_minúsculas)``.

Dos decisiones de producto:

* ``"frase exacta"`` cuenta como UN término. Permite buscar ``"blue team"``
  sin que aparezcan notas que sólo tienen "blue" por un lado y "team" por otro.
* Los resultados van por relevancia, no por orden alfabético de ruta. Una nota
  que lleva el término en el título y lo repite junta gana a otra que lo
  menciona una vez en un directorio que va antes por orden alfabético.
"""
import re

# Comillas dobles agrupan frases; fuera de ellas, cada palabra es un término.
_QUERY_RE = re.compile(r'"([^"]*)"|(\S+)')
# Ventana en la que dos términos se consideran "juntos".
_NEAR_WINDOW = 300
# Tope de apariciones por término: en una bóveda grande, buscar "el" no debe
# recorrer cientos de miles de posiciones.
_MAX_OCCURRENCES = 40
_MAX_TERMS = 10


def parse_query(query: str) -> list:
    """Términos en minúsculas; una frase entre comillas es un solo término."""
    terms = []
    for match in _QUERY_RE.finditer(query or ""):
        phrase, word = match.groups()
        value = (phrase if phrase is not None else word).strip().strip('"').lower()
        if value and value not in terms and len(terms) < _MAX_TERMS:
            terms.append(value)
    return terms


def _occurrences(low: str, term: str) -> list:
    found = []
    pos = low.find(term)
    while pos >= 0 and len(found) < _MAX_OCCURRENCES:
        found.append(pos)
        pos = low.find(term, pos + max(1, len(term)))
    return found


def _snippet(text: str, center: int, before: int, after: int) -> str:
    """Recorta alrededor de `center`, ajustando a palabras y marcando los cortes."""
    start = max(0, center - before)
    end = min(len(text), center + after)
    if start > 0:
        cut = text.rfind(" ", 0, start + 1)
        if cut >= max(0, start - 20):
            start = cut + 1
    if end < len(text):
        cut = text.find(" ", end)
        if cut != -1 and cut <= end + 20:
            end = cut
    body = re.sub(r"\s+", " ", text[start:end]).strip()
    return ("…" if start > 0 else "") + body + ("…" if end < len(text) else "")


def rank_search(entries, terms, limit=50, before=40, after=80):
    """Ordena las entradas que contienen TODOS los términos.

    Devuelve ``(resultados, total)``; `total` es el número de notas que encajan
    (no sólo las devueltas) para poder enseñar "50 de 137" en la interfaz.
    Cada entrada es ``(ruta, nombre, texto, texto_en_minúsculas)``; `ruta` se
    devuelve tal cual (Path en la bóveda con sesión, str relativa en la pública).
    """
    if not terms:
        return [], 0
    scored = []
    total = 0
    for path, name, text, low in entries:
        occ = [_occurrences(low, term) for term in terms]
        if any(not positions for positions in occ):
            continue
        total += 1

        # Ancla: la aparición del término más raro que tenga más compañeros
        # cerca. El fragmento se centra ahí, no en la primera aparición del
        # primer término (que a menudo está en el frontmatter o en un índice).
        rarest = min(range(len(terms)), key=lambda i: len(occ[i]))
        best = occ[rarest][0]
        best_local = -1
        freq = sum(min(len(positions), 10) for positions in occ)
        for pos in occ[rarest]:
            near = sum(
                1 for i, positions in enumerate(occ)
                if i != rarest and any(abs(p - pos) <= _NEAR_WINDOW for p in positions)
            )
            local = near * 4 + freq
            if local > best_local:
                best_local, best = local, pos

        score = best_local
        name_low = name.lower()
        if all(term in name_low for term in terms):
            score += 20
        elif any(term in name_low for term in terms):
            score += 6
        if best < 400:
            score += 2
        scored.append((score, str(path), path, name, text, best))

    scored.sort(key=lambda item: (-item[0], item[1]))
    results = [
        {
            "path": path,
            "name": name,
            "snippet": _snippet(text, best, before, after),
            "score": score,
        }
        for score, _, path, name, text, best in scored[:limit]
    ]
    return results, total
