#!/bin/bash
# Crea las copias .gz que nginx sirve con `gzip_static on` en /static/.
# Se ejecuta DESPUÉS de collectstatic: si un .js cambia y su .gz queda viejo,
# nginx seguiría sirviendo el contenido anterior a todos los navegadores.
# Es sólo una optimización: sin los .gz, nginx comprime al vuelo igualmente.
set -euo pipefail
cd "$(dirname "$0")/.."

root="${STATIC_ROOT:-static_collected}"
[ -d "$root" ] || { echo "no existe $root" >&2; exit 1; }

count=0
while IFS= read -r -d '' f; do
  gzip -9 -n -c "$f" > "$f.gz"
  count=$((count + 1))
done < <(find "$root" -type f \
  \( -name '*.js' -o -name '*.css' -o -name '*.json' -o -name '*.svg' \
     -o -name '*.xml' -o -name '*.txt' -o -name '*.html' \) -print0)

echo "comprimidos $count ficheros en $root"
