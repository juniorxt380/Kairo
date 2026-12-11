#!/usr/bin/env bash
# KAIRO → Fly.io en UN paso (idempotente, modo PAPEL). Se puede relanzar las veces que haga falta.
#
#   TELEGRAM_BOT_TOKEN='...' TELEGRAM_CHAT_ID='...' bash deploy/deploy-fly.sh
#
# Hace: comprueba flyctl y la sesión → crea la app y el volumen `kairo_data` (1 GB) si faltan →
# guarda TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID como secretos de Fly (desde el entorno, nunca en archivos) →
# despliega UNA máquina → verifica /health (ok:true, mode:paper).
#
# Variables opcionales: FLY_APP (defecto kairo-paper-juniorxt380), FLY_ORG, FLY_REGION (defecto mia),
#   KAIRO_SOLANA_RPC_URL (se guarda como secreto si la defines), FLY_API_TOKEN (sesión sin navegador).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

APP="${FLY_APP:-kairo-paper-juniorxt380}"
REGION="${FLY_REGION:-mia}"
VOLUME="kairo_data"
VOLUME_GB="1"
ORG_ARGS=()
[[ -n "${FLY_ORG:-}" ]] && ORG_ARGS=(--org "${FLY_ORG}")

say()  { printf '\n==> %s\n' "$*"; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# 1) flyctl
if command -v fly >/dev/null 2>&1; then FLY=fly
elif command -v flyctl >/dev/null 2>&1; then FLY=flyctl
elif [[ -x "${HOME}/.fly/bin/flyctl" ]]; then FLY="${HOME}/.fly/bin/flyctl"
else
  die "flyctl no está instalado. Instálalo con:  curl -L https://fly.io/install.sh | sh   y vuelve a ejecutar este script."
fi
say "flyctl: $("${FLY}" version 2>/dev/null | head -n1)"

# 2) Sesión (usa FLY_API_TOKEN si existe; si no, abre el login en el navegador)
if ! "${FLY}" auth whoami >/dev/null 2>&1; then
  if [[ -t 0 && -t 1 ]]; then
    say "Sin sesión en Fly.io: abriendo login…"
    "${FLY}" auth login
  else
    die "No hay sesión en Fly.io. Ejecuta 'fly auth login' o exporta FLY_API_TOKEN (fly tokens create deploy)."
  fi
fi
say "Sesión Fly.io: $("${FLY}" auth whoami 2>/dev/null)"

# 3) App (crea si falta)
if "${FLY}" status -a "${APP}" >/dev/null 2>&1 || "${FLY}" apps list 2>/dev/null | awk '{print $1}' | grep -qx "${APP}"; then
  say "App '${APP}' ya existe."
else
  say "Creando app '${APP}'…"
  "${FLY}" apps create "${APP}" ${ORG_ARGS[@]+"${ORG_ARGS[@]}"} || die "No se pudo crear la app '${APP}' (¿nombre ya tomado? usa FLY_APP=otro-nombre; ¿varias orgs? usa FLY_ORG=tu-org)."
fi

# 4) Volumen persistente /app/data (crea si falta)
if "${FLY}" volumes list -a "${APP}" --json 2>/dev/null | grep -Eq "\"name\": *\"${VOLUME}\""; then
  say "Volumen '${VOLUME}' ya existe."
else
  say "Creando volumen '${VOLUME}' (${VOLUME_GB} GB, región ${REGION})…"
  "${FLY}" volumes create "${VOLUME}" -a "${APP}" --region "${REGION}" --size "${VOLUME_GB}" --yes
fi

# 5) Secretos desde el entorno (por stdin: no quedan en argv ni en archivos)
SECRET_LINES=""
add_secret() { # nombre valor
  [[ -n "${2}" ]] && SECRET_LINES+="${1}=${2}"$'\n'
  return 0
}
add_secret TELEGRAM_BOT_TOKEN "${TELEGRAM_BOT_TOKEN:-}"
add_secret TELEGRAM_CHAT_ID   "${TELEGRAM_CHAT_ID:-}"
add_secret KAIRO_SOLANA_RPC_URL "${KAIRO_SOLANA_RPC_URL:-}"
if [[ -n "${SECRET_LINES}" ]]; then
  say "Guardando secretos en Fly (solo nombres): $(printf '%s' "${SECRET_LINES}" | cut -d= -f1 | paste -sd, -)"
  printf '%s' "${SECRET_LINES}" | "${FLY}" secrets import -a "${APP}" --stage
else
  EXISTING="$("${FLY}" secrets list -a "${APP}" 2>/dev/null || true)"
  if grep -q "TELEGRAM_BOT_TOKEN" <<<"${EXISTING}" && grep -q "TELEGRAM_CHAT_ID" <<<"${EXISTING}"; then
    say "Sin variables en el entorno: se conservan los secretos de Telegram ya guardados en Fly."
  else
    die "Faltan TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID. Ejecuta:  TELEGRAM_BOT_TOKEN='…' TELEGRAM_CHAT_ID='…' bash deploy/deploy-fly.sh"
  fi
fi
unset SECRET_LINES

# 6) Despliegue: UNA máquina (--ha=false), porque el volumen es de un solo host
say "Desplegando (modo PAPEL, 1 máquina, volumen ${VOLUME} → /app/data)…"
"${FLY}" deploy -a "${APP}" --config fly.toml --ha=false --yes

# 7) Verificación de /health
say "Verificando /health…"
URL="https://${APP}.fly.dev/health"
RESP=""
for i in $(seq 1 30); do
  if RESP="$(curl -fsS --max-time 8 "${URL}" 2>/dev/null)" && grep -Eq '"ok": *true' <<<"${RESP}"; then break; fi
  RESP=""
  sleep 4
done
if [[ -z "${RESP}" ]]; then
  # Respaldo: consulta desde dentro de la máquina
  RESP="$("${FLY}" ssh console -a "${APP}" -C "node -e \"fetch('http://127.0.0.1:3098/health').then(r=>r.text()).then(t=>process.stdout.write(t))\"" 2>/dev/null || true)"
fi
if grep -Eq '"ok": *true' <<<"${RESP}" && grep -Eq '"mode": *"paper"' <<<"${RESP}"; then
  say "KAIRO responde OK en modo PAPEL: ${URL}"
  printf '%s\n' "${RESP}" | head -c 600; echo
  grep -Eq '"telegramConfigured": *true' <<<"${RESP}" || echo "AVISO: telegramConfigured no es true; revisa los secretos de Telegram (fly secrets list -a ${APP})." >&2
  echo "Logs:  ${FLY} logs -a ${APP}   ·   Estado: ${FLY} status -a ${APP}"
  exit 0
fi
printf 'ERROR: /health no respondió ok/paper. Última respuesta: %s\nRevisa: %s logs -a %s\n' "${RESP:-<vacía>}" "${FLY}" "${APP}" >&2
exit 1
