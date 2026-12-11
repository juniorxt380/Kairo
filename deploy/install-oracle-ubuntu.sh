#!/usr/bin/env bash
set -euo pipefail

# Instalador completo de KAIRO para Oracle Cloud Always Free (Ubuntu 22.04 ARM64 o AMD64).
# Uso: sudo bash install-oracle-ubuntu.sh

REPO_URL="${REPO_URL:-https://github.com/juniorxt380/Kairo.git}"
INSTALL_DIR="${INSTALL_DIR:-/opt/kairo}"
DATA_DIR="${DATA_DIR:-/var/lib/kairo}"
ENV_DIR="/etc/kairo"
ENV_FILE="${ENV_DIR}/kairo.env"
SERVICE_USER="${SERVICE_USER:-kairo}"
HEALTH_PORT="${HEALTH_PORT:-3098}"
NODE_MAJOR="${NODE_MAJOR:-20}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Ejecuta este script con sudo: sudo bash $0" >&2
  exit 1
fi

echo "==> 1/7 Actualizando paquetes e instalando dependencias base..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y ca-certificates curl git gnupg logrotate iptables-persistent

echo "==> 2/7 Instalando Node.js ${NODE_MAJOR}.x (compatible con ARM64 y AMD64)..."
CURRENT_MAJOR="$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0)"
if [[ "${CURRENT_MAJOR}" -lt "${NODE_MAJOR}" ]]; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
fi
echo "Node instalado: $(node -v) ($(dpkg --print-architecture))"

echo "==> 3/7 Creando usuario de sistema '${SERVICE_USER}' y directorios..."
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "${INSTALL_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
fi
mkdir -p "${INSTALL_DIR}" "${DATA_DIR}" "${ENV_DIR}"

echo "==> 4/7 Clonando o actualizando ${REPO_URL} en ${INSTALL_DIR}..."
if [[ -d "${INSTALL_DIR}/.git" ]]; then
  git -C "${INSTALL_DIR}" fetch --all --prune
  git -C "${INSTALL_DIR}" reset --hard origin/main
else
  rm -rf "${INSTALL_DIR}"
  git clone --depth 1 "${REPO_URL}" "${INSTALL_DIR}"
fi
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}" "${DATA_DIR}"
chmod 750 "${DATA_DIR}"

echo "==> 5/7 Creando plantilla de variables en ${ENV_FILE} y enlace .env..."
if [[ ! -f "${ENV_FILE}" ]]; then
  cat <<EOF > "${ENV_FILE}"
# Completa tus valores y reinicia con: sudo systemctl restart kairo
KAIRO_MODE=paper
KAIRO_DATA_DIR=${DATA_DIR}
KAIRO_HEALTH_HOST=0.0.0.0
KAIRO_HEALTH_PORT=${HEALTH_PORT}
KAIRO_LOG_MAX_BYTES=10485760
KAIRO_LOG_MAX_FILES=5
TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN:-PEGA_AQUI_TU_TOKEN_DE_TELEGRAM}
TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID:-PEGA_AQUI_TU_CHAT_ID}
EOF
fi
chown root:"${SERVICE_USER}" "${ENV_FILE}"
chmod 640 "${ENV_FILE}"
ln -sf "${ENV_FILE}" "${INSTALL_DIR}/.env"

echo "==> 6/7 Configurando systemd, logrotate y firewall (puerto ${HEALTH_PORT}/tcp)..."
cat <<EOF > /etc/systemd/system/kairo.service
[Unit]
Description=KAIRO radar de trading (modo papel)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}
Environment=NODE_ENV=production
Environment=KAIRO_MODE=paper
Environment=KAIRO_DATA_DIR=${DATA_DIR}
Environment=KAIRO_HEALTH_HOST=0.0.0.0
Environment=KAIRO_HEALTH_PORT=${HEALTH_PORT}
EnvironmentFile=-${ENV_FILE}
ExecStart=/usr/bin/env node ${INSTALL_DIR}/kairo.js
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=20
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${DATA_DIR}
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

cat <<EOF > /etc/logrotate.d/kairo
${DATA_DIR}/kairo.log {
    daily
    maxsize 10M
    rotate 7
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
    su ${SERVICE_USER} ${SERVICE_USER}
}
EOF

# En Ubuntu de Oracle Cloud, iptables bloquea puertos distintos de 22 aunque la VCN permita el tráfico.
if ! iptables -C INPUT -p tcp --dport "${HEALTH_PORT}" -j ACCEPT 2>/dev/null; then
  iptables -I INPUT 6 -p tcp --dport "${HEALTH_PORT}" -j ACCEPT
  netfilter-persistent save >/dev/null 2>&1 || true
fi
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow "${HEALTH_PORT}/tcp"
fi

systemctl daemon-reload
systemctl enable --now kairo

echo "==> 7/7 Verificando healthcheck en http://127.0.0.1:${HEALTH_PORT}/health ..."
for i in $(seq 1 15); do
  if RESP="$(curl -sf "http://127.0.0.1:${HEALTH_PORT}/health" 2>/dev/null)"; then
    echo "Healthcheck OK: ${RESP}"
    echo ""
    echo "Siguiente paso: edita ${ENV_FILE} con tu TELEGRAM_BOT_TOKEN real y ejecuta:"
    echo "  sudo nano ${ENV_FILE}"
    echo "  sudo systemctl restart kairo"
    exit 0
  fi
  sleep 1
done

echo "ERROR: KAIRO no respondió en /health tras 15s. Revisa logs con: sudo journalctl -u kairo -n 50 --no-pager" >&2
exit 1
