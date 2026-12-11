#!/bin/sh
# Ajusta la propiedad del directorio de datos (los volúmenes suelen montarse como root)
# y ejecuta KAIRO como usuario sin privilegios. `exec` hace que node reciba SIGTERM directamente.
set -e
DATA_DIR="${KAIRO_DATA_DIR:-/app/data}"
mkdir -p "$DATA_DIR"
if [ "$(id -u)" = "0" ]; then
  chown -R kairo:kairo "$DATA_DIR" 2>/dev/null || true
  exec setpriv --reuid=kairo --regid=kairo --init-groups "$@"
fi
exec "$@"
