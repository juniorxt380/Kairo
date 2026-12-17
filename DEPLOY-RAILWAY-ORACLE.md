# KAIRO — Despliegue en Railway (A) y Oracle Cloud Always Free (B)

Repo: `https://github.com/juniorxt380/Kairo` (rama `main`). Modo: **paper** (con `KAIRO_MODE=live` el proceso sale con código 2).
Sin secretos en este archivo: reemplaza `<TU_TOKEN_DE_BOTFATHER>` y `<TU_CHAT_ID>` (el de un supergrupo empieza por `-100`) solo en la terminal/panel, nunca en el repo.

> **Antes de desplegar desde GitHub:** en el repo remoto el `Dockerfile` todavía trae una línea `VOLUME ["/app/data"]` y el script de Oracle instala Node 20 (el proyecto exige Node ≥ 22). Los arreglos ya están en tu copia local (ver sección "Cambios locales"). Haz commit y push de `Dockerfile` y `deploy/install-oracle-ubuntu.sh` antes de la ruta A por GitHub, o usa la variante `railway up` (sube tu carpeta local, respeta `.gitignore`).

---

## A) Railway

### A.0 Cuenta y pago (lo que dicen los docs de Railway, consultados hoy)
- Plan **Free**: 0 USD/mes, 5 USD de uso incluidos, **sin tarjeta**, pero los servicios "duermen" tras 5–10 min sin tráfico *saliente* (un proceso que consulta APIs constantemente, como KAIRO, normalmente no duerme, pero no está garantizado). Incluye 1 volumen de 0,5 GB. Fuente: docs.railway.com/reference/pricing/free-trial
- Plan **Hobby**: 5 USD/mes (incluye 5 USD de uso), servicios siempre activos, volumen de 5 GB; **requiere tarjeta** (Railway indica que desde el 30-mar exige tarjeta *post-pago*). Fuente: docs.railway.com/reference/pricing/plans
- Tu tarjeta de débito: algunas tarjetas de débito funcionan si permiten compras internacionales en línea, y algunas tarjetas de débito colombianas pueden ser rechazadas. **No encontré una política oficial de Railway sobre tarjetas colombianas**: si la rechaza, activa compras internacionales/3-D Secure en tu banco o usa otra tarjeta; si sigue fallando, usa la **ruta B (Oracle)**.

### A.1 Por el panel web (recomendado)
1. railway.com → **New Project** → **Deploy from GitHub repo** → autoriza la app de GitHub → elige **juniorxt380/Kairo**.
2. Railway detecta el `Dockerfile` y `railway.json` (builder `DOCKERFILE`, healthcheck `/health`, restart `ALWAYS`, `numReplicas: 1`). No cambies nada de eso.
3. Servicio → **Variables** → agrega (Raw Editor sirve):
```
TELEGRAM_BOT_TOKEN=<TU_TOKEN_DE_BOTFATHER>
TELEGRAM_CHAT_ID=<TU_CHAT_ID>
KAIRO_MODE=paper
KAIRO_DATA_DIR=/app/data
KAIRO_HEALTH_HOST=0.0.0.0
```
   RPC de Solana (muy recomendado; ver "Capa on-chain"): `HELIUS_API_KEY=<TU_API_KEY_DE_HELIUS>` (o `HELIUS_RPC_URL=<URL_RPC_DE_HELIUS>`), opcional `HELIUS_WS_URL`, `KAIRO_SOLANA_RPC_URL` (RPC propio, tiene prioridad) y `FALLBACK_RPC_URL` (defecto `https://api.mainnet-beta.solana.com`). **No** definas `PORT`: Railway lo inyecta y KAIRO lo usa para `/health`.
4. Servicio → clic derecho / **Add** → **Volume** → **Mount path: `/app/data`** (debe coincidir con `KAIRO_DATA_DIR`). Ahí viven `trades.json`, `rejects.jsonl`, `ticks.jsonl`, `shadow-tracker.json`, `heartbeat.json` y `kairo.log` (sobreviven a los redeploys).
5. Settings → mantén **1 réplica** (los volúmenes no admiten réplicas). Cada redeploy con volumen tiene unos segundos de caída: es normal.
6. Deploy → espera build + healthcheck verde. (Opcional) Settings → Networking → **Generate Domain** y abre `https://<tu-dominio>.up.railway.app/health`: debe responder `{"ok":true,"status":"ok",...,"mode":"paper"}`.
7. Permisos del volumen: **no necesitas** `RAILWAY_RUN_UID=0`. Railway monta el volumen como root y el `docker-entrypoint.sh` de la imagen arranca como root, hace `chown` de `/app/data` y baja a usuario `kairo`.

### A.2 Por CLI (comandos confirmados en docs.railway.com/cli/*)
```
npm i -g @railway/cli
railway login                      # en SSH/sin navegador: railway login --browserless
cd /ruta/a/Kairo
railway init                       # crea el proyecto
railway add --repo juniorxt380/Kairo   # crea el servicio desde GitHub (interactivo)
railway service                    # enlaza/elige el servicio
railway volume add --mount-path /app/data
# Variables (el token por stdin para no dejarlo en el historial del shell):
read -rs TG_TOKEN && printf '%s' "$TG_TOKEN" | railway variable set TELEGRAM_BOT_TOKEN --stdin && unset TG_TOKEN
railway variable set TELEGRAM_CHAT_ID=<TU_CHAT_ID> KAIRO_MODE=paper KAIRO_DATA_DIR=/app/data KAIRO_HEALTH_HOST=0.0.0.0
read -rs HK && printf '%s' "$HK" | railway variable set HELIUS_API_KEY --stdin && unset HK   # opcional pero recomendado
railway domain                     # opcional: genera *.up.railway.app para ver /health
railway logs                       # logs en vivo (-n 100 = últimas 100; --build = build)
```
Alternativa sin GitHub (sube la carpeta local; ignora `.env`, `data/`, `audit*` según `.gitignore`): `railway up --detach`.
Redeploy: `railway redeploy` · reinicio: `railway restart`.

### A.3 Ver logs y bajar `trades.json`
```
railway logs -n 200
railway volume files list /
railway volume files download /trades.json ./trades.json --volume <nombre-del-volumen>
# alternativa: railway service files download /app/data/trades.json ./trades.json
```
También en el panel: Deployments → View logs.

---

## B) Oracle Cloud Always Free (Ubuntu 22.04 + systemd)

### B.0 Cuenta y pago
Oracle pide una **tarjeta para verificación de identidad**. Su doc de registro dice que las tarjetas de débito con logo de crédito (Visa/Mastercard/…) que **no pidan PIN** pueden usarse, y que puede aparecer una **retención temporal pequeña**; los recursos Always Free no se cobran. No pude verificar si tu banco concreto la aceptará. Fuente: docs.oracle.com → "Sign Up for the Free Oracle Cloud Promotion".

### B.1 Crear la VM
1. Console → Compute → Instances → **Create instance**. Imagen: **Canonical Ubuntu 22.04**. Shape Always Free: **VM.Standard.A1.Flex** (Ampere ARM; 1–2 OCPU/6–12 GB bastan) o **VM.Standard.E2.1.Micro** (AMD). Si A1 dice "out of capacity", reintenta más tarde u otra zona de disponibilidad/usa la Micro.
2. Sube o genera tu llave SSH y descarga la privada. Usuario por defecto: `ubuntu`.
3. **Puerto 3098 en la VCN:** VCN → Subnet → Security List → **Add Ingress Rule**: Source CIDR `<TU_IP_PUBLICA>/32` (o `0.0.0.0/0` si aceptas que `/health` sea público), IP Protocol TCP, Destination Port `3098`. (El script además abre `iptables` de forma persistente.)

### B.2 Instalar
```
ssh -i <TU_LLAVE>.key ubuntu@<IP_PUBLICA_DE_LA_VM>
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/juniorxt380/Kairo.git ~/Kairo
sudo NODE_MAJOR=22 bash ~/Kairo/deploy/install-oracle-ubuntu.sh
```
(El default de `NODE_MAJOR` ya es 22; pasarlo explícito no hace daño.) El script: instala Node 22, crea usuario de sistema `kairo`, clona en `/opt/kairo`, datos en `/var/lib/kairo`, crea `/etc/kairo/kairo.env` (plantilla, **modo `640` root:kairo**; solo placeholders), instala `kairo.service` (systemd) y logrotate, abre `3098/tcp` con `iptables` + `netfilter-persistent` y verifica `/health`.

### B.3 Configurar el token (sin dejarlo en el historial)
```
sudo nano /etc/kairo/kairo.env     # edita TELEGRAM_BOT_TOKEN=<TU_TOKEN_DE_BOTFATHER> y TELEGRAM_CHAT_ID=<TU_CHAT_ID>; deja KAIRO_MODE=paper
sudo systemctl restart kairo
```

### B.4 Operación
```
sudo systemctl status kairo --no-pager
sudo journalctl -u kairo -f                   # logs en vivo (Ctrl+C para salir)
sudo tail -n 100 /var/lib/kairo/kairo.log
curl -s http://127.0.0.1:3098/health          # desde la VM
curl -s http://<IP_PUBLICA_DE_LA_VM>:3098/health   # desde fuera (requiere VCN + iptables)
sudo cat /var/lib/kairo/trades.json           # libro de operaciones paper
scp -i <TU_LLAVE>.key ubuntu@<IP_PUBLICA_DE_LA_VM>:/tmp/trades.json .   # tras: sudo cp /var/lib/kairo/trades.json /tmp/ && sudo chmod 644 /tmp/trades.json
```
### B.5 Actualizar
```
sudo -u kairo git -C /opt/kairo pull --ff-only && sudo systemctl restart kairo
# o, equivalente e idempotente (conserva /etc/kairo/kairo.env):
sudo NODE_MAJOR=22 bash /opt/kairo/deploy/install-oracle-ubuntu.sh
```
Si el servicio no arranca: `sudo journalctl -u kairo -n 50 --no-pager`.

---

## Capa on-chain de Brian (kairo.js, solo papel)
| Variable | Defecto | Uso |
|---|---|---|
| `KAIRO_SOLANA_RPC_URL` | vacío | RPC propio; si existe es el primario |
| `HELIUS_RPC_URL` / `HELIUS_API_KEY` | vacío | primario si no hay `KAIRO_SOLANA_RPC_URL` (con solo la key se construye la URL de Helius mainnet) |
| `HELIUS_WS_URL` | derivado | WebSocket `accountSubscribe` a `tokenVault`/`solVault` de cada posición abierta (WebSocket nativo de Node 22, sin dependencias). Si falta: `HELIUS_RPC_URL` de Helius con `https→wss`, o `wss://mainnet.helius-rpc.com/?api-key=…` desde `HELIUS_API_KEY`. El polling cada 2 s queda de respaldo; ticks con `source` = `ws` / `poll` / `fallback` (nunca DexScreener) |
| `KAIRO_BLIND_MAX_WAIT_MS` | `30000` | tras decidir `RPC_BLIND_EXIT` se cierra al **primer precio válido**; si no vuelve en este plazo, al último conocido con `exitPriceEstimated: true` / `exitPriceSource: "estimated_last_known"` |
| `KAIRO_TICK_STALL_MS` / `KAIRO_TICK_STALL_ALERT_COOLDOWN_MS` | `6000` / `300000` | `/health.tickStall = true` si hay posiciones abiertas (papel o sombra) y > 6 s sin tick ⇒ línea `TICK_STALL` en `kairo.log` + aviso por Telegram (máx. 1 cada 5 min) |
| `KAIRO_IGNORED_BUYERS` | vacío | cuentas extra (coma) que no cuentan como compradores en `sameSlotBuyers` (por defecto ya se filtra `27HFmP7ccLadGswvQfvea4o3juLw75cPF4V6jWpHM3MX` y el polvo < 0,0001 % de las fichas iniciales) |
| `KAIRO_MIN_LIQUIDITY_USD` | `100000` | piso de liquidez sobre `realLiqUsd = poolSol × 2 × SOL/USD` (on-chain en la auditoría; DexScreener solo como prefiltro con `liquidity.quote`) |
| `FALLBACK_RPC_URL` | `https://api.mainnet-beta.solana.com` | respaldo: 1 reintento por llamada |
| `KAIRO_RPC_TIMEOUT_MS` / `KAIRO_RPC_HEAVY_TIMEOUT_MS` | `1500` / `4000` | timeout por llamada / solo para `getBlock` (bloques de ~1,5 MB) |
| `KAIRO_OFFICIAL_MIGRATORS` | `9C4nRvhhVquCKATjDCx5FKvNS9PNgNqgyWy9AcoDjYv5` | lista separada por comas |
| `KAIRO_BLIND_EXIT_MS` | `10000` | posición sin precio fresco > 10 s ⇒ `RPC_BLIND_EXIT` |
| `KAIRO_RPC_CB_FAIL_THRESHOLD` / `KAIRO_RPC_CB_STALE_MS` / `KAIRO_RPC_CB_RECOVERY_MS` | `3` / `6000` / `60000` | circuit breaker ⇒ `noBuy` + `rpcDegraded` |
| `KAIRO_REJECTS_FILE` / `KAIRO_TICKS_FILE` / `KAIRO_SHADOW_FILE` | `<data>/rejects.jsonl` / `<data>/ticks.jsonl` / `<data>/shadow-tracker.json` | persistencia |

- **Stop −8 %**: precio = `solVault / tokenVault` del pool PumpSwap con `getMultipleAccounts` (`commitment: "confirmed"`) cada 2 s. DexScreener solo descubre/alerta y da el precio de seguimiento de rechazados; nunca es precio de stop. El cierre guarda `triggerPrice`, `exitPrice` (papel: la misma lectura) y `stopGapPct`. Las entradas nuevas guardan `entryPrice` en SOL por ficha (`priceUnit: "SOL_PER_TOKEN"`) y `entryPriceUsdDexscreener` aparte.
- **antiRug fail-closed** (`trade.antiRug`): error RPC, dato faltante o auditoría > 8 s ⇒ `UNVERIFIED` ⇒ no compra y se reintenta en el siguiente ciclo. Bloquean: sin sufijo `pump`, accel >= 12, `sameSlotAbsorbPct >= 0.80`, `buyerCosignedCreate`, migrador no oficial con `sameSlotSolIn >= 500` o `curveSweepPct >= 0.75`, `top1HolderPct > 0.50`. `pctSupplyEnPool < 0.05` con `poolSol >= 500` solo fuerza la capa 2. Definiciones: creación del pool (migración) = transacción más antigua del `lp_mint` del pool (`creatorSigners`, `migratorSigner`); **creación del token** = tx `create`/`CreateV2` de pump.fun (`6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`) del MINT = primero el índice de Helius `getTransactionsForAddress(mint, sortOrder: "asc")` (1 llamada aunque la curva tenga decenas de miles de operaciones); sin índice, la firma más antigua de la bonding curve paginando hasta el principio. La tx se verifica (toca el mint, participa pump.fun, instrucción `Create`/`CreateV2`); si no se logra, `layer2Status: UNVERIFIED` con la bandera `CREATOR_UNRESOLVED` (`BondingCurve.creator` ya no sustituye al firmante real). `tokenCreatorSigners` = firmantes de esa tx (sin la llave del mint); `poolCoinCreator` = `coin_creator` del pool. `curveSweepPct` = fichas netas que `tokenCreatorSigners` compraron a la bonding curve entre la creación y la migración ÷ suministro total del mint. `buyerCosignedCreate` = algún comprador/firmante de la ventana está en `tokenCreatorSigners` o es `poolCoinCreator`. Ventana = `getBlock` de `slot..slot+2`; absorción = fichas que salen de la bóveda en la ventana / fichas depositadas en la creación; `sameSlotSolIn` = SOL que entra a la bóveda en la ventana; `sameSlotBuyers` sin cuentas de sistema/polvo; `top1HolderPct` = mayor cuenta de `getTokenLargestAccounts` sin la bóveda. Los fallos de RPC de la auditoría alimentan el circuit breaker. `getTransaction`/`getBlock` con `maxSupportedTransactionVersion: 1`. Caché por pool (10 min, solo resultados verificados).
- **Importante**: el RPC público responde `HTTP 429` a `getTokenLargestAccounts`; sin Helius/RPC propio casi todas las auditorías quedan `UNVERIFIED` (fail-closed ⇒ no hay compras en papel). Para que KAIRO pueda comprar en papel, configura `HELIUS_API_KEY`.
- **Rechazados y sombra**: cada rechazo (deduplicado por pool + motivos durante 24 h) va a `rejects.jsonl` con `reason`, valores y `poolAddress`; a +15 min y +24 h se añade un evento `FOLLOWUP` con precio y % vs el precio de referencia. Los bloqueados por antiRug se compran en papel con `shadow: true` y `flags` (mismas reglas de salida, fuera del P&L principal); `/health` muestra `rejectsCount`, `shadowOpenCount`, `shadowClosedCount`, `pendingFollowups` y `flagStats`.
- **Replay de un pool real**: `KAIRO_MODE=paper node kairo.js --replay-pool <poolAddress> [--mint <mint>]` imprime el `antiRug` completo en JSON.

## Seguridad
- `.env`, `data/`, `audit/` y `audit-telegram-*` están en `.gitignore` y `.dockerignore`; nunca los subas. Revisado: ningún token ni chat id real en el historial de GitHub.
- Si alguna vez pegaste el token en un chat/log, regénéralo con @BotFather (`/revoke`) y actualiza la variable.


## Ronda 2 de auditoría (Brian)

- **Creador fail-closed**: `CREATOR_UNRESOLVED` ⇒ `UNVERIFIED` si no se verifica la tx `create`/`CreateV2` del mint (índice de Helius `getTransactionsForAddress` asc; sin índice, paginación de la curva).
- **WebSocket**: `source: "ws"` solo con `accountNotification` real; la semilla HTTP sale `poll`/`fallback`. Re-verificación por polling cada `KAIRO_WS_REVERIFY_MS` (5000 por defecto, nunca > 5000).
- **Prefiltro DexScreener**: la liquidez baja de DexScreener ya no descarta antes de auditar; decide `realLiqUsd` on-chain. El rechazo por liquidez queda en `rejects.jsonl` con seguimiento.
- **Ventana nocturna (18:00–06:00 COT)**: el candidato que solo falla por horario se audita igual; si `antiRug` lo bloquea → sombra con sus flags; si queda limpio → sombra `shadow: true`, `reason: "NIGHT_WINDOW"` (fuera del P&L principal, mismo tracking: WS, ticks, stop −8 %).
- **Presupuesto RPC**: `KAIRO_RPC_MAX_CALLS_PER_MIN` (240), `KAIRO_RPC_RESERVED_HIGH_PER_MIN` (60, monitor de stops), `KAIRO_RPC_RESERVED_NORMAL_PER_MIN` (60, auditorías); sombras = prioridad baja. HTTP 429 ⇒ backoff exponencial con jitter (respeta `Retry-After`; `KAIRO_RPC_429_RETRIES`=2, `KAIRO_RPC_BACKOFF_BASE_MS`=250, `KAIRO_RPC_BACKOFF_MAX_MS`=2000) antes del respaldo. `/health.rpc`: `callsLastMin`, `budgetPerMin`, `rateLimit429Count`, `deferredLow`, `deferredNormal`.
- **Panel**: `live` exige clave admin + `{ confirm: true, confirmText: "LIVE" }`; `TELEGRAM_CHAT_ID` enmascarado; `start-all.mjs` reinicia solo Nitro si el panel cae (el worker sigue con el mismo PID).
