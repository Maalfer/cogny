#!/bin/bash
# Regenera los .min.js servidos en producción a partir de las fuentes legibles.
#
# Las fuentes (notes.js, shared.js, conocimiento.js) siguen siendo los ficheros
# que se editan: este script sólo produce copias minificadas que es lo que
# cargan las plantillas. Ejecutarlo después de tocar cualquiera de ellas y
# antes de `collectstatic` (y subir ASSET_VERSION en .env).
set -euo pipefail
cd "$(dirname "$0")/.."

command -v terser >/dev/null || { echo "falta terser (apt install node-terser)" >&2; exit 1; }

minify() {
  local src="$1" dst="${1%.js}.min.js"
  terser "$src" -c -m --keep-fnames --comments false -o "$dst"
  node --check "$dst"
  printf '%-60s %7s B (gzip %7s B)\n' "$dst" \
    "$(stat -c%s "$dst")" "$(gzip -9 -c "$dst" | wc -c)"
}

minify apps/notes/static/notes/notes.js
minify apps/notes/static/notes/shared.js
minify apps/knowledge/static/knowledge/conocimiento.js
