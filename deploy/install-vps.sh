#!/usr/bin/env bash
# KAIRO — instalador idempotente para VPS Ubuntu/Debian con systemd.
#
#   sudo bash deploy/install-vps.sh
#
# - Instala Node.js 22+ si falta o es más antiguo.
# - Crea el usuario de sistema `kairo`.
# - Copia kairo.js y package.json a /opt/kairo.
# - Crea el directorio persistente /var/lib/kairo (trades.json, heartbeat.json, kairo.log).
# - Instala /etc/systemd/system/kairo.service y /etc/logrotate.d/kairo.
# - Crea /etc/kairo/kairo.env (solo si no existe) con KAIRO_MODE=paper y TELEGRAM_* vacíos.
# - Habilita y (re)inicia el servicio, y comprueba /health.
#
# Variables opcionales: KAIRO_USER (kairo), KAIRO_PREFIX (/opt/kairo), KAIRO_STATE (/var/lib/kairo)
set -euo pipefail

APP_USER="${KAIRO_USER:-kairo}"
PREFIX="${KAIRO_PREFIX:-/opt/kairo}"
STATE_DIR="${KAIRO_STATE:-/var/lib/kairo}"
ENV_DIR="/etc/kairo"
ENV_FILE="$ENV_DIR/kairo.env"
UNIT_FILE="/etc/systemd/system/kairo.service"
LOGROTATE_FILE="/etc/logrotate.d/kairo"
MIN_NODE_MAJOR=22
HEALTH_URL="http://127.0.0.1:3098/health"

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log()  { printf '\033[1;32m[kairo]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[kairo]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[kairo] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "ejecuta como root: sudo bash deploy/install-vps.sh"
[ -f "$SRC_DIR/kairo.js" ] || die "no encuentro $SRC_DIR/kairo.js (ejecuta el script desde la carpeta del paquete)"
[ -f "$SRC_DIR/deploy/kairo.service" ] || die "no encuentro $SRC_DIR/deploy/kairo.service"
command -v systemctl >/dev/null 2>&1 || die "este instalador requiere systemd"
[ -d /run/systemd/system ] || die "systemd no está activo en este sistema (¿contenedor sin systemd?). Usa Docker: docker compose up -d --build"

export DEBIAN_FRONTEND=noninteractive

# ── Node.js 22+
node_major() { node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0; }
if ! command -v node >/dev/null 2>&1 || [ "$(node_major)" -lt "$MIN_NODE_MAJOR" ]; then
  if command -v node >/dev/null 2>&1; then
    warn "Node $(node --version) es anterior a $MIN_NODE_MAJOR; instalando Node $MIN_NODE_MAJOR."
  else
    log "Node.js no encontrado; instalando Node $MIN_NODE_MAJOR."
  fi
  command -v apt-get >/dev/null 2>&1 || die "no hay apt-get; instala Node.js $MIN_NODE_MAJOR+ manualmente y vuelve a ejecutar"
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  curl -fsSL "https://deb.nodesource.com/setup_${MIN_NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
  [ "$(node_major)" -ge "$MIN_NODE_MAJOR" ] || die "Node sigue siendo $(node --version 2>/dev/null || echo ausente) tras la instalación"
fi
log "Node $(node --version) en $(command -v node)"
if ! command -v curl >/dev/null 2>&1; then apt-get install -y curl; fi

# ── Usuario de sistema
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  NOLOGIN="$(command -v nologin || echo /usr/sbin/nologin)"
  useradd --system --home-dir "$STATE_DIR" --no-create-home --shell "$NOLOGIN" --user-group "$APP_USER"
  log "Usuario de sistema '$APP_USER' creado"
else
  log "Usuario '$APP_USER' ya existe"
fi
APP_GROUP="$(id -gn "$APP_USER")"

# ── Archivos de la aplicación
install -d -m 755 -o root -g root "$PREFIX"
install -m 644 -o root -g root "$SRC_DIR/kairo.js" "$PREFIX/kairo.js"
[ -f "$SRC_DIR/package.json" ] && install -m 644 -o root -g root "$SRC_DIR/package.json" "$PREFIX/package.json"
for f in README.md DEPLOY.md; do
  [ -f "$SRC_DIR/$f" ] && install -m 644 -o root -g root "$SRC_DIR/$f" "$PREFIX/$f"
done
log "Aplicación instalada en $PREFIX"

# ── Datos persistentes
install -d -m 750 -o "$APP_USER" -g "$APP_GROUP" "$STATE_DIR"
chown -R "$APP_USER:$APP_GROUP" "$STATE_DIR"
log "Datos persistentes en $STATE_DIR"

# ── Configuración (no se sobrescribe si ya existe)
install -d -m 755 -o root -g root "$ENV_DIR"
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<ENV
# Configuración de KAIRO (systemd). Tras cambiar algo: sudo systemctl restart kairo
KAIRO_MODE=paper
KAIRO_DATA_DIR=$STATE_DIR
KAIRO_HEALTH_HOST=0.0.0.0
KAIRO_HEALTH_PORT=3098
KAIRO_LOG_MAX_BYTES=10485760
KAIRO_LOG_MAX_FILES=5
# Opcionales:
# KAIRO_ENTRY_SIZE_USD=250
# KAIRO_CHAINS=solana
# Alertas de Telegram (opcional). Rellena ambos valores y reinicia: sudo systemctl restart kairo
# Para conocer tu chat ID: sudo -u kairo env TELEGRAM_BOT_TOKEN=... node /opt/kairo/kairo.js --telegram-chat-id
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
ENV
  log "Creado $ENV_FILE (KAIRO_MODE=paper)"
else
  log "$ENV_FILE ya existe; se conserva"
fi
# 640 root:kairo: el servicio puede leerlo, otros usuarios no (puede contener el token de Telegram).
chmod 640 "$ENV_FILE"
chown root:"$APP_GROUP" "$ENV_FILE"

# ── Unidad systemd y logrotate
UNIT_TMP="$(mktemp)"
sed -e "s|^User=kairo$|User=$APP_USER|" \
    -e "s|^Group=kairo$|Group=$APP_GROUP|" \
    -e "s|^WorkingDirectory=/opt/kairo$|WorkingDirectory=$PREFIX|" \
    -e "s|/opt/kairo/kairo.js|$PREFIX/kairo.js|" \
    -e "s|^Environment=KAIRO_DATA_DIR=/var/lib/kairo$|Environment=KAIRO_DATA_DIR=$STATE_DIR|" \
    -e "s|^ReadWritePaths=/var/lib/kairo$|ReadWritePaths=$STATE_DIR|" \
    "$SRC_DIR/deploy/kairo.service" > "$UNIT_TMP"
install -m 644 -o root -g root "$UNIT_TMP" "$UNIT_FILE"
rm -f "$UNIT_TMP"

if [ -f "$SRC_DIR/deploy/kairo.logrotate" ]; then
  LR_TMP="$(mktemp)"
  sed -e "s|/var/lib/kairo/kairo.log|$STATE_DIR/kairo.log|" \
      -e "s|^    su kairo kairo$|    su $APP_USER $APP_GROUP|" \
      "$SRC_DIR/deploy/kairo.logrotate" > "$LR_TMP"
  install -m 644 -o root -g root "$LR_TMP" "$LOGROTATE_FILE"
  rm -f "$LR_TMP"
fi
log "Instalados $UNIT_FILE y $LOGROTATE_FILE"

# ── Arranque
systemctl daemon-reload
systemctl enable kairo.service >/dev/null 2>&1 || systemctl enable kairo.service
systemctl restart kairo.service
log "Servicio kairo habilitado (arranca solo al reiniciar) y (re)iniciado"

# ── Comprobación de salud
PORT_CFG="$(grep -E '^KAIRO_HEALTH_PORT=' "$ENV_FILE" | tail -n1 | cut -d= -f2 | tr -d '"' || true)"
[ -n "${PORT_CFG:-}" ] && HEALTH_URL="http://127.0.0.1:${PORT_CFG}/health"
ok=0
for _ in $(seq 1 30); do
  if curl -sf "$HEALTH_URL" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
if [ "$ok" -eq 1 ]; then
  log "Healthcheck OK: $HEALTH_URL"
  curl -s "$HEALTH_URL"; echo
  log "Listo. Estado: systemctl status kairo · Logs: tail -f $STATE_DIR/kairo.log"
else
  systemctl status kairo.service --no-pager || true
  journalctl -u kairo.service -n 40 --no-pager || true
  die "/health no respondió en $HEALTH_URL tras 30 s"
fi
