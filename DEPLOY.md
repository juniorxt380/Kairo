# KAIRO — despliegue en un servidor siempre encendido

KAIRO (`kairo.js`, Node.js 22+, sin dependencias npm) puede correr en un VPS Linux con **systemd** o en un
**contenedor** (Docker Compose, DigitalOcean, Railway, Fly.io). Nada de esto se ha comprado ni desplegado:
el paquete está preparado para que lo ejecutes tú.

| Requisito | Cómo se cumple |
|---|---|
| Arranca solo al reiniciar | systemd: `enable` + `Restart=always`, `RestartSec=5`. Docker: `restart: unless-stopped`. Railway/Fly: política de reinicio `ALWAYS` / `always`. |
| Logs a disco con rotación | `kairo.js` rota solo `kairo.log` al pasar 10 MB y guarda `kairo.log.1` … `kairo.log.5` (`KAIRO_LOG_MAX_BYTES`, `KAIRO_LOG_MAX_FILES`). Además `deploy/kairo.logrotate` (logrotate del sistema) y rotación `json-file` 10m × 5 de la salida de Docker. |
| Libro JSON persistente | `trades.json`, `heartbeat.json`, `kairo.log` y `kairo.pid` en `KAIRO_DATA_DIR`: `/var/lib/kairo` (systemd) o `/app/data` (volumen en contenedor). |
| Modo papel por defecto | `KAIRO_MODE=paper` en la unidad systemd, el Dockerfile, docker-compose, fly.toml y `/etc/kairo/kairo.env`. `kairo.js` usa papel si `KAIRO_MODE` falta, y **se niega a arrancar (código 2) con `KAIRO_MODE=live`**, porque esta versión no tiene ejecución real. |
| Healthcheck externo | `GET /health` → HTTP 200 JSON con `mode`, `status`, `uptimeSec`, `heartbeatFresh`, `openCount`, `closedCount`. Puerto: `KAIRO_HEALTH_PORT` > `PORT` > `KAIRO_PORT` > `3098`. Host: `KAIRO_HEALTH_HOST` (por defecto `127.0.0.1`; en el despliegue se fija `0.0.0.0`). |
| Un solo comando | VPS: `sudo bash deploy/install-vps.sh`. Docker: `docker compose up -d --build`. |
| Alertas de Telegram | `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID` como variables de entorno/secretos, nunca en el código ni en archivos versionados. Sin ellas KAIRO funciona igual y lo indica en el log. |

**Primer plano, no `--daemon`:** bajo systemd o Docker el proceso debe quedarse en primer plano para que el
supervisor del sistema lo vigile y reciba sus señales. `--daemon` se desacopla y termina el proceso padre, así que
systemd/Docker creerían que el servicio murió. Por eso la unidad y la imagen ejecutan `node kairo.js` (supervisor
en primer plano, que a su vez relanza el worker si cae).

---

## Opción A — VPS Linux / droplet de DigitalOcean (systemd)

1. Copia la carpeta al servidor (desde tu equipo):
   ```bash
   scp -r /workspace/kairo root@IP_DEL_SERVIDOR:/root/kairo
   ```
2. En el servidor, **un solo comando**:
   ```bash
   cd /root/kairo && sudo bash deploy/install-vps.sh
   ```
   El script es idempotente (puedes repetirlo para actualizar). Instala Node 22+ si falta, crea el usuario `kairo`,
   instala en `/opt/kairo`, usa `/var/lib/kairo` para los datos, instala `/etc/systemd/system/kairo.service` y
   `/etc/logrotate.d/kairo`, crea `/etc/kairo/kairo.env` (solo si no existe, con `KAIRO_MODE=paper` y
   `TELEGRAM_BOT_TOKEN=` / `TELEGRAM_CHAT_ID=` vacíos; permisos 640 root:kairo), habilita y
   reinicia el servicio y termina mostrando el JSON de `curl -sf http://127.0.0.1:3098/health`.

Comandos útiles:
```bash
systemctl status kairo
sudo systemctl restart kairo
sudo systemctl stop kairo
journalctl -u kairo -f
```

## Opción B — Docker / VPS con Docker Compose

Desde la carpeta del paquete, **un solo comando**:
```bash
docker compose up -d --build
```
- Volumen nombrado `kairo-data` montado en `/app/data` (persiste entre reinicios y reconstrucciones).
- Puerto publicado solo en `127.0.0.1:3098` del host. Para abrirlo a internet cambia a `"3098:3098"` en
  `docker-compose.yml` (mejor detrás de firewall o túnel SSH).
- Ver estado: `docker compose ps` (columna STATUS con `healthy`), logs: `docker compose logs -f kairo`.
- Parar: `docker compose down` (no borra el volumen; `down -v` sí lo borraría).

## Opción C — Railway / Fly.io

Ambos usan el `Dockerfile`. Lo imprescindible es **un volumen persistente montado en `/app/data`** con
`KAIRO_DATA_DIR=/app/data`, y **una sola réplica/instancia** (dos instancias escribirían el mismo libro).

**Railway**
1. Sube la carpeta a un repo o usa `railway up` desde ella (Railway detecta el `Dockerfile`; `railway.json`
   fija healthcheck `/health` y reinicio `ALWAYS`).
2. Crea un volumen y móntalo en `/app/data`.
3. Variables: `KAIRO_MODE=paper`, `KAIRO_DATA_DIR=/app/data`, `KAIRO_HEALTH_HOST=0.0.0.0`. No fijes
   `KAIRO_HEALTH_PORT`: la imagen escucha en el `PORT` que inyecta Railway.
4. `/health` solo es público si generas un dominio. Sin dominio, revísalo con `railway ssh` y
   `curl http://127.0.0.1:$PORT/health`, o genera un dominio y usa `curl https://TU-DOMINIO/health`.

**Fly.io (plataforma elegida para el despliegue en la nube)** — un solo paso, idempotente:
```bash
TELEGRAM_BOT_TOKEN='<tu token>' TELEGRAM_CHAT_ID='<tu chat id>' bash deploy/deploy-fly.sh
```
`deploy/deploy-fly.sh` comprueba `flyctl` y la sesión, crea la app (`FLY_APP`, defecto `kairo-paper-juniorxt380`) y el
volumen `kairo_data` (1 GB, `mia`) si faltan, guarda `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` como **secretos de Fly**
(desde el entorno, por stdin; nunca en archivos), despliega **una sola máquina** (`--ha=false`) y verifica `/health`
(`ok:true`, `mode:paper`). Se puede relanzar: no duplica app, volumen ni máquinas.

`fly.toml`: `[[mounts]] kairo_data → /app/data`, `auto_stop_machines = "off"`, `min_machines_running = 1`,
`KAIRO_MODE=paper`, `KAIRO_HEALTH_PORT=3098` y chequeo HTTP `GET /health`.

Costes y límites (verificado en docs.fly.io, dic 2026): plan Free = $5 de uso al mes **con tarjeta** (sin tarjeta solo
$1 que caduca en 7 días y las máquinas se paran a los 5 min). Una `shared-cpu-1x` de 256 MB cuesta ≈ $2,19/mes y el
volumen de 1 GB $0,15/mes ⇒ ≈ $2,34/mes, dentro de los $5. Si el uso pasa de $5 la organización pasa a Pay As You Go
y se factura **todo** el mes. Los volúmenes no tienen réplica: usa `fly volumes snapshots` / copia de `trades.json`.
`/health` queda en `https://<app>.fly.dev/health` (público; muestra estado, conteos y posiciones abiertas en papel, sin
secretos). Para no exponerlo, borra el bloque `[http_service]` de `fly.toml` y consulta con:
```bash
fly ssh console -C "node -e \"fetch('http://127.0.0.1:3098/health').then(r=>r.text()).then(console.log)\""
# o: fly proxy 3098:3098   y luego   curl http://127.0.0.1:3098/health
```
RPC opcional de Solana (migrador/mismo slot/suministro exacto): `KAIRO_SOLANA_RPC_URL='<url>' bash deploy/deploy-fly.sh`
(se guarda como secreto).

## Filtros de entrada y telemetría (todos en `kairo.js`, modo papel)

| Filtro | Comportamiento | Configuración |
|---|---|---|
| Solo `pump` | rechaza con `NOT_PUMP_CONTRACT` si la dirección no termina en `pump` (sensible a mayúsculas) | `KAIRO_ONLY_PUMP_SUFFIX` (`true`) |
| Aceleración | `< 4×` → `ACCELERATION_BELOW_4X`; `>= 12,0×` (incluye el 12,00× topeado) → `ACCEL_CAPPED_12X` | fijo |
| Liquidez | piso `$75.000` (300 × $250) como **control de ejecución** (`executionControl`) | `KAIRO_MIN_LIQUIDITY_USD` / `KAIRO_LIQ_MULT` |
| Capa 2 | suministro en pool `>= 5 %` **dispara** verificación (`layer2Verification`, `autoBlocked:false`); NO bloquea; línea extra en la alerta de Telegram | `KAIRO_LAYER2_SUPPLY_TRIGGER_PCT` (`5`) |

Cada operación abierta guarda en `trades.json` → `entryTelemetry`: `supplyInPool {tokens, pctOfTotal}`, `poolSol`,
`liquidityRatio {liqToOrder, liqToFdv}`, `migratorSigner` y `sameSlotBuyer {detected, buyers, slot}`. Lo que no se
puede obtener queda en `null` (con `migratorSignerSource` / `sameSlotBuyerSource` explicando por qué): DexScreener da
fichas en pool, SOL en pool y FDV; el firmante del migrador y los compradores del mismo slot solo salen con
`KAIRO_SOLANA_RPC_URL` (o metadatos del par). Nunca se inventan.

---

## Verificar que está vivo desde fuera

```bash
curl -sf http://IP_DEL_SERVIDOR:3098/health
```
Respuesta (ejemplo): `{"ok":true,"status":"ok","mode":"paper","uptimeSec":3,"heartbeatFresh":true,"openCount":0,"closedCount":0,...}`.
`curl -f` devuelve error si no hay respuesta. Mira `status` (`ok` / `stale` / `stopping`) y `heartbeatFresh`.

El endpoint es de solo lectura pero **no tiene autenticación**. En un VPS, deja el puerto 3098 cerrado en el
firewall y consulta por túnel SSH:
```bash
ssh -L 3098:127.0.0.1:3098 root@IP_DEL_SERVIDOR    # luego, en tu equipo: curl http://127.0.0.1:3098/health
```
o permite 3098 solo desde tu IP (`ufw allow from TU_IP to any port 3098 proto tcp`). Si quieres abrirlo,
ponlo detrás de un proxy con HTTPS y autenticación.

## Logs y rotación

```bash
tail -f /var/lib/kairo/kairo.log                 # systemd
ls -lh /var/lib/kairo/kairo.log*                 # rotados: kairo.log.1 … kairo.log.5
docker compose exec kairo ls -lh /app/data       # Docker
sudo logrotate -d /etc/logrotate.d/kairo         # simular logrotate (sin -d para ejecutar)
```
La rotación integrada de `kairo.js` basta por sí sola (máx. ~60 MB). `logrotate` es adicional: usa
`copytruncate`, así que no hace falta reiniciar el proceso.

## Copia de seguridad del libro

```bash
# systemd
scp root@IP_DEL_SERVIDOR:/var/lib/kairo/trades.json ./trades-$(date +%F).json
# Docker
docker run --rm -v kairo_kairo-data:/data -v "$PWD":/backup node:22-bookworm-slim cp /data/trades.json /backup/trades.json
# Fly.io
fly ssh sftp get /app/data/trades.json ./trades.json
```
(El nombre real del volumen de Compose es `<carpeta>_kairo-data`; compruébalo con `docker volume ls`.)
`trades.json` se escribe de forma atómica, así que copiarlo en caliente es seguro.

## Pasar de papel a real

Hoy **no es posible**: `kairo.js` no firma ni envía órdenes on-chain, y si pones `KAIRO_MODE=live` el proceso
termina con código 2 y un mensaje claro, para que nunca parezca que opera con dinero real. Cuando exista una
versión con ejecución real, el cambio será poner `KAIRO_MODE=live` en `/etc/kairo/kairo.env` (systemd, luego
`sudo systemctl restart kairo`), en `environment:` de `docker-compose.yml` o en las variables de Railway/Fly.
Hasta entonces deja `KAIRO_MODE=paper`.

## Alertas de Telegram

El token y el chat ID se configuran **solo** como variables de entorno. No los pongas en `kairo.js`, en el
`Dockerfile` ni en archivos que se suban a un repositorio (`.env` y `.env.*` están en `.gitignore` y `.dockerignore`).

**1. Obtener el `TELEGRAM_CHAT_ID`** (desde tu equipo o el servidor, en la carpeta de KAIRO):
```bash
# En Telegram, envía /start o "hola" a tu bot (o escribe en el grupo donde añadiste el bot). Luego:
TELEGRAM_BOT_TOKEN=<tu token> node kairo.js --telegram-chat-id
```
Imprime los chats que escribieron al bot, con ID, tipo y nombre. Los supergrupos/canales tienen ID negativo (`-100…`);
cópialo completo, con el signo `-`. El comando nunca imprime el token.

**2. Configurar según el despliegue**
- **systemd (VPS):** edita `sudo nano /etc/kairo/kairo.env` y rellena:
  ```
  TELEGRAM_BOT_TOKEN=<tu token>
  TELEGRAM_CHAT_ID=<tu chat id>
  ```
  Luego `sudo systemctl restart kairo`.
- **Docker Compose:** crea un `.env` junto a `docker-compose.yml` (Compose lo usa para interpolar; no entra en la imagen):
  ```bash
  printf 'TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_CHAT_ID=%s\n' '<tu token>' '<tu chat id>' > .env && chmod 600 .env
  docker compose up -d --build
  ```
- **Railway:** añade `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID` en *Variables* del servicio.
- **Fly.io:** `fly secrets set TELEGRAM_BOT_TOKEN=<tu token> TELEGRAM_CHAT_ID=<tu chat id>`.

**3. Comprobar**
```bash
curl -s http://127.0.0.1:3098/health      # "telegramConfigured": true
grep -i telegram /var/lib/kairo/kairo.log  # "Alertas de Telegram activas ..." (systemd)
```
Si falta alguna variable verás `Telegram alerts disabled: missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID` y KAIRO
sigue operando en papel.
