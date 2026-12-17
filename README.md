# KAIRO — radar de trading (proceso independiente, archivo único)

KAIRO vive en un solo archivo, `kairo.js`, escrito en Node.js puro (Node 22 o más nuevo, **sin dependencias npm**).
Corre en el servidor como proceso independiente: **no depende del navegador, de ninguna página abierta ni del chat**.
El escáner de mercado y el vigilador de posiciones abiertas corren en el mismo proceso (el *worker*), y un
*supervisor* integrado lo relanza si muere.

> Modo **papel**: registra compras y cierres en el libro JSON, pero no firma ni envía órdenes on-chain.

## Comandos

```bash
cd /workspace/kairo

node kairo.js --daemon   # LANZAR en segundo plano: sigue vivo aunque cierres el chat, el navegador o la sesión
node kairo.js --status   # ¿sigue vivo? (código de salida 0 = sano, 1 = caído o heartbeat viejo)
node kairo.js --stop     # detener limpiamente (supervisor + worker, guarda el libro)
node kairo.js            # supervisor en primer plano (Ctrl+C para parar)
node kairo.js --telegram-chat-id   # muestra tu TELEGRAM_CHAT_ID (lee TELEGRAM_BOT_TOKEN del entorno o de .env)
npm test                 # pruebas (node:test, sin dependencias)
```

También: `npm run daemon`, `npm run status`, `npm run stop`, `npm start`.
`--daemon` es idempotente: si ya corre, no lanza un segundo proceso.

## Cómo confirmar que sigue vivo sin navegador

1. `node kairo.js --status` → debe decir `KAIRO: VIVO ✅`, con PID del supervisor y del worker, edad del heartbeat
   (unos segundos), último escaneo y último ciclo del vigilador.
2. `curl -s http://127.0.0.1:3098/health` → JSON con `status`, `mode`, `pid`, `uptimeSec`, `heartbeatFresh`, `lastScanAt`, `lastWatchAt`,
   `openPositions`, `openCount`, `closedCount`, `telegramConfigured` (solo `true`/`false`).
3. `cat data/heartbeat.json` (se reescribe cada 5 s) y `cat data/kairo.pid`.
4. `tail -f data/kairo.log` → arranques, ciclos de escaneo, alertas, rechazos con motivo, compras, activación del trailing,
   cierres, errores, caídas y reinicios, con hora de Bogotá (`-05:00`).
5. `ps -o pid,ppid,cmd -C node | grep kairo` → el supervisor tiene PPID 1 (desacoplado de la terminal).

## Archivos en disco (`data/`)

| Archivo | Contenido |
|---|---|
| `data/kairo.log` | Log de todo el proceso (rota al pasar 10 MB y guarda `kairo.log.1` … `kairo.log.5`). `KAIRO_LOG_FILE` lo cambia. |
| `data/trades.json` | Libro de operaciones (escritura atómica: temporal + fsync + rename). `KAIRO_BOOK_FILE` lo cambia. |
| `data/heartbeat.json` | Estado del worker: PIDs, uptime, últimos ciclos, posiciones. |
| `data/kairo.pid` | PID del supervisor. |

Cada operación guarda: `id`, `contract`, `symbol`, `poolAddress`, `chainId`, `sizeUsd`, `entryPrice`,
`entryLiquidityUsd`, `acceleration`, `poolCreatedAt` + `poolCreatedAtMs` (solo DexScreener), `entryTime` + `entryTimeMs`,
`partialTaken`, `partialPrice`, `partialTime`, `partialPnlUsd`, `remainingFraction`, `exitTime`, `exitTimeMs`,
`exitPrice`, `resultPct`, `resultUsd`, `exitReason`, `status`, y además
`alertPrice`, `vol5m`, `vol1h`, cambios de precio 5m/1h, hora de Bogotá de entrada, precio máximo y mínimo.
Telemetría del rediseño: `buyRatio`, `m5Buys`, `m5Sells` (flujo comprador en 5 min al entrar), `mfePct` (máxima ganancia
alcanzada), `maePct` (máxima caída), `maxTickDropPct` (mayor caída entre dos lecturas consecutivas de 2 s; separa
bajadas graduales de dumps en un bloque), `peakPrice`, `peakPnlPct`, `trailingActivated`, `trailingActivatedAt`,
`trailingStopPrice`. Los campos `partial*` se conservan solo para operaciones antiguas que vendieron la mitad en +20 %.

## Reglas

**Entrada** (todas obligatorias; en el log quedan todas las razones de rechazo):
- Aceleración = `vol5m / (vol1h / 12)`, válida en `4 ≤ x < 12`. Sin volumen de la hora → `NO_HOURLY_VOLUME_BASELINE`.
  El 12,00× falso (`vol5m ≥ vol1h`) y todo lo que sea ≥ 12× → `ACCEL_CAPPED_12X`.
- Liquidez real ≥ $100.000: `realLiqUsd = poolSol × 2 × SOL/USD` (no la liquidez USD de DexScreener).
- Precio desde la alerta estrictamente entre −10 % y +2 %.
- Fecha del pool **de DexScreener** obligatoria (Gecko no la rellena) y pool con al menos 1 hora.
- Sin compras de 18:00 a 06:00 hora de Bogotá (`bogotaHour >= 18 || bogotaHour < 6`, calculada con
  `Intl` en `America/Bogota`, sin importar la zona del servidor).
- Sin recompra del mismo contrato (comparado sin mayúsculas ni espacios).
- Descartes: lanzador bloqueado (`KAIRO_BLOCKED_LAUNCHERS`), |cambio 5m| > 35 %, o 1h > 80 % con |5m| ≤ 2 %.
- **Flujo comprador neto** (rediseño): con `txns.m5` de DexScreener, `buyRatio = compras / (compras + ventas)`.
  Exige `buyRatio ≥ 0,65` (`KAIRO_MIN_BUY_RATIO`) y al menos 10 compras en 5 min (`KAIRO_MIN_M5_BUYS`).
  Motivos: `BUY_RATIO_BELOW_MIN`, `M5_BUYS_BELOW_MIN`, `NO_M5_BUYS`, `NO_M5_TXNS`, `MISSING_M5_TXNS` (sin datos de txns).

**Salida** (vigilador cada 2 s; precio directo del par en DexScreener, Gecko solo al final):
1. −25 % → `emergency_stop_25pct`.
2. **Trailing stop** (rediseño, sustituye la venta de la mitad en +20 %): en cada lectura se guarda el máximo
   (`peakPrice`). Cuando el máximo llega a +20 % (`KAIRO_TRAILING_ACTIVATE_PCT`) se activa el trailing y el stop pasa a
   `max(entrada × 1,025, máximo × 0,88)` (suelo breakeven + fricción `KAIRO_TRAILING_FLOOR_PCT` = 2,5 %; 12 % bajo el
   máximo, `KAIRO_TRAILING_DROP_PCT`). Si el precio toca o baja de ese stop → cierre total `trailing_stop`.
   Mientras el trailing no está activo se conserva el −8 % → `stop_loss_8pct` **sin consultar Gecko**.
3. 4 h → `max_hold_4h`. 4. 60 min en negativo → `timeout_dead_trade`.
5. Solo si sigue abierta y bajo la entrada: Gecko; 3 o más billeteras distintas vendiendo en los últimos 60 s →
   `gecko_3_sellers`.

Nota: los nombres de motivo cambiaron a minúsculas; las operaciones antiguas en `trades.json` conservan los nombres
anteriores (`STOP_LOSS_8PCT`, etc.).

## Variables de entorno (opcionales)

| Variable | Defecto |
|---|---|
| `KAIRO_DATA_DIR` | `data` (relativo a la carpeta de `kairo.js`) |
| `KAIRO_LOG_FILE` / `KAIRO_BOOK_FILE` | `data/kairo.log` / `data/trades.json` |
| `KAIRO_SCAN_INTERVAL_MS` | `15000` |
| `KAIRO_EXIT_POLL_MS` | `2000` |
| `KAIRO_MODE` | `paper`. `live`/`real` se rechaza (código 2): no hay ejecución real implementada |
| `KAIRO_HEALTH_PORT` / `PORT` / `KAIRO_PORT` | `3098` (`0` desactiva `/health`). Prioridad: `KAIRO_HEALTH_PORT` > `PORT` > `KAIRO_PORT` |
| `KAIRO_HEALTH_HOST` | `127.0.0.1` (`0.0.0.0` para consultarlo desde fuera) |
| `KAIRO_LOG_MAX_BYTES` (o `KAIRO_MAX_LOG_BYTES`) | `10485760` (10 MB) |
| `KAIRO_LOG_MAX_FILES` | `5` rotados |
| `KAIRO_ENTRY_SIZE_USD` | `250` |
| `KAIRO_CHAINS` | vacío = todas (ej. `solana,base`) |
| `KAIRO_BLOCKED_LAUNCHERS` | vacío (dexId o etiquetas de DexScreener, ej. `pumpfun`) |
| `KAIRO_MAX_OPEN` | `0` = sin límite |
| `KAIRO_RESTART_BASE_MS` / `KAIRO_RESTART_MAX_MS` | `1000` / `30000` (backoff 1 s, 2 s, 4 s… máx 30 s) |
| `KAIRO_SELLERS_WINDOW_MS` | `60000` |
| `KAIRO_OFFLINE` | `1` = no consulta la red (pruebas) |
| `KAIRO_MIN_BUY_RATIO` | `0.65` |
| `KAIRO_MIN_M5_BUYS` | `10` |
| `KAIRO_ONLY_PUMP_SUFFIX` | `true` = solo contratos que terminan en `pump` (rechazo `NOT_PUMP_CONTRACT`) |
| `KAIRO_MIN_LIQUIDITY_USD` / `KAIRO_LIQ_MULT` | `100000` / `400` (solo si el absoluto es 0) ⇒ piso `$100.000` sobre `realLiqUsd` = control de ejecución |
| `KAIRO_LAYER2_SUPPLY_TRIGGER_PCT` | `5` = suministro en pool >= 5 % dispara verificación de capa 2 (nunca bloquea) |
| `KAIRO_SOLANA_RPC_URL` / `HELIUS_RPC_URL` / `HELIUS_API_KEY` / `HELIUS_WS_URL` / `FALLBACK_RPC_URL` | primario propio / Helius / respaldo `https://api.mainnet-beta.solana.com` (ver DEPLOY-RAILWAY-ORACLE.md, "Capa on-chain") |
| `KAIRO_RPC_TIMEOUT_MS` | `1500` (1 reintento contra el respaldo) |
| `KAIRO_TRAILING_ACTIVATE_PCT` / `KAIRO_TRAILING_FLOOR_PCT` / `KAIRO_TRAILING_DROP_PCT` | `20` / `2.5` / `12` |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | vacíos = alertas de Telegram desactivadas. **Nunca** los escribas en el código |
| `KAIRO_TELEGRAM_TIMEOUT_MS` | `5000` |
| `KAIRO_ENV_FILE` | `.env` junto a `kairo.js` |

## Alertas de Telegram

KAIRO manda un mensaje al comprar (papel) y al cerrar una posición, si **ambas** variables están definidas:
`TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID`. Se leen solo del entorno (o de un archivo `.env`), nunca del código.
Si falta alguna, al arrancar escribe `Telegram alerts disabled: missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID`
y sigue funcionando igual. Si Telegram falla o tarda más de 5 s, se registra un aviso (sin el token) y el escáner y el
vigilador siguen.

- Compra: `[PAPER] COMPRA TICKER (contrato corto)`, precio de entrada, tamaño, liquidez, aceleración y flujo comprador.
- Cierre: `[PAPER] CIERRE TICKER`, entrada → salida, resultado en USD y % con signo, motivo del cierre, duración, MFE/MAE.

**Archivo `.env`** (opcional, en la carpeta de `kairo.js`; está en `.gitignore` y `.dockerignore`):
```bash
cd /workspace/kairo
cat > .env <<'EOF'
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
EOF
chmod 600 .env
# edita .env y rellena los valores
```
Al arrancar, `kairo.js` lee `KAIRO_ENV_FILE` o `.env` y solo define las variables que no estén ya en el entorno.

**Conocer tu `TELEGRAM_CHAT_ID`:**
1. En Telegram, abre el chat con tu bot y envíale un mensaje (por ejemplo `/start` o `hola`).
   Para recibir alertas en un grupo, añade el bot al grupo y escribe algo allí (el ID será negativo, `-100…`).
2. Ejecuta:
   ```bash
   node kairo.js --telegram-chat-id
   ```
   (si el token no está en `.env`: `TELEGRAM_BOT_TOKEN=<tu token> node kairo.js --telegram-chat-id`).
   Imprime cada chat con su ID, tipo y nombre. Nunca imprime el token.
3. Pon ese valor en `TELEGRAM_CHAT_ID` y reinicia KAIRO. Comprueba con `curl -s http://127.0.0.1:3098/health`
   que `telegramConfigured` sea `true`.

## Reinicio automático

- Si el worker muere (excepción no capturada, código distinto de 0 o señal), el supervisor lo registra en el log
  (`CAÍDA del worker …`) y lo relanza con backoff exponencial. Si estuvo vivo más de 60 s, el backoff vuelve a 1 s.
- `SIGTERM`, `SIGINT` o `--stop` detienen el worker sin relanzarlo. `SIGHUP` (cerrar la sesión) se ignora.
- **Reinicio de la máquina:** un proceso no sobrevive a que se apague o reinicie el equipo. Para que vuelva solo,
  agrega a `crontab -e` (si hay cron): `@reboot cd /workspace/kairo && node kairo.js --daemon` y, como red de
  seguridad, `* * * * * cd /workspace/kairo && node kairo.js --daemon` (no duplica si ya corre).

## Servidor siempre encendido

Para instalarlo en un VPS (systemd) o en Docker / Railway / Fly.io, ver [DEPLOY.md](DEPLOY.md).
