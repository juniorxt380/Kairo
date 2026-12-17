#!/usr/bin/env node
// KAIRO — radar de trading autocontenido (archivo único, Node.js puro, sin dependencias npm).
//
//   node kairo.js            → supervisor en primer plano (lanza y reinicia el worker)
//   node kairo.js --daemon   → supervisor desacoplado del terminal/chat/sesión
//   node kairo.js --status   → comprueba desde consola que sigue vivo (sin navegador)
//   node kairo.js --stop     → detiene supervisor y worker limpiamente
//   node kairo.js --worker   → (interno) escáner + vigilador en el mismo proceso
//   node kairo.js --telegram-chat-id → muestra los chat ID que han escrito al bot (lee TELEGRAM_BOT_TOKEN del entorno)
//
// Telegram (opcional): TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID se leen SOLO del entorno (o de .env, nunca del código).
// Carga ligera de .env al arrancar: KAIRO_ENV_FILE o ./.env junto a kairo.js; no pisa variables ya definidas.
//
// Filtros de entrada (todos configurables por entorno, ver rulesFromEnv):
//   · Solo contratos Pump.fun (dirección termina en "pump", sensible a mayúsculas)  KAIRO_ONLY_PUMP_SUFFIX=true
//   · Aceleración >= 12,0× (incluye el 12,00× topeado) bloqueada: ACCEL_CAPPED_12X
//   · Piso de liquidez $100.000 sobre realLiqUsd = poolSol × 2 × SOL/USD (no la liquidez de DexScreener)  KAIRO_MIN_LIQUIDITY_USD
//   · Suministro en pool >= 5 % = DISPARADOR de verificación de capa 2 (NUNCA bloquea solo)  KAIRO_LAYER2_SUPPLY_TRIGGER_PCT
//   · Telemetría de entrada en trades.json: supplyInPool, poolSol, liquidityRatio, migratorSigner, sameSlotBuyer
//     (null si no hay dato; nunca inventado).
//
// Capa on-chain (Brian), ver DEPLOY-RAILWAY-ORACLE.md:
//   · RPC: KAIRO_SOLANA_RPC_URL > HELIUS_RPC_URL > HELIUS_API_KEY; respaldo FALLBACK_RPC_URL (mainnet-beta). 1,5 s + 1 reintento. rpcUsed redactado.
//   · Stop −8 % con precio on-chain del pool PumpSwap (solVault/tokenVault, getMultipleAccounts "confirmed") cada 2 s; DexScreener solo alerta.
//   · WS: accountSubscribe a las bóvedas (HELIUS_WS_URL o derivado de Helius), polling 2 s de respaldo; ticks con source ws|poll|fallback.
//   · Circuit breaker: 3 fallos (también los de la auditoría antiRug) o última lectura > 6 s ⇒ noBuy/rpcDegraded; recupera tras 60 s sanos.
//   · Sin precio > 10 s ⇒ RPC_BLIND_EXIT al primer precio válido (o estimado tras KAIRO_BLIND_MAX_WAIT_MS, exitPriceEstimated:true).
//   · /health: lastTickAt, openPositions {paper, shadow, total}, tickStall (> 6 s sin tick con posiciones ⇒ log + Telegram).
//   · antiRug FAIL-CLOSED (trade.antiRug): error RPC / dato faltante / > 8 s ⇒ UNVERIFIED ⇒ no compra (reintenta).
//   · rejects.jsonl (+15 min / +24 h), ticks.jsonl, shadow-tracker.json (compras sombra de bloqueadas) en KAIRO_DATA_DIR.
//   · node kairo.js --replay-pool <poolAddress> → auditoría antiRug real de un pool en JSON.
//
// Modo PAPEL: registra entradas/salidas simuladas en el libro JSON. No firma ni envía órdenes on-chain.
//   KAIRO_MODE=paper (defecto). KAIRO_MODE=live se rechaza: no hay ejecución real implementada.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(__filename);

// ───────────────────────────── Carga ligera de .env (sin dependencias) ─────────────────────────────
/** Parsea un archivo .env: KEY=VALUE, `export KEY=...`, comentarios #, comillas simples/dobles. */
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.startsWith('"') || v.startsWith("'")) {
      const q = v[0];
      const end = v.indexOf(q, 1);
      v = end > 0 ? v.slice(1, end) : v.slice(1);
    } else {
      v = v.replace(/\s+#.*$/, "").trim();
    }
    out[m[1]] = v;
  }
  return out;
}

/**
 * Carga KAIRO_ENV_FILE (si está definido) o <carpeta de kairo.js>/.env si existe.
 * Solo define process.env[key] cuando NO está ya definido (el entorno real tiene prioridad).
 * Devuelve { file, loaded, keys } — keys son solo NOMBRES, nunca valores.
 */
export function loadEnvFile(env = process.env, scriptDir = SCRIPT_DIR) {
  const explicit = String(env.KAIRO_ENV_FILE ?? "").trim();
  const file = explicit ? path.resolve(scriptDir, explicit) : path.join(scriptDir, ".env");
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return { file, loaded: false, keys: [] }; }
  const parsed = parseEnvFile(text);
  const keys = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (env[k] === undefined) { env[k] = v; keys.push(k); }
  }
  return { file, loaded: true, keys };
}
const ENV_FILE_RESULT = loadEnvFile();

// ───────────────────────────── Constantes de reglas ─────────────────────────────
export const RULES = Object.freeze({
  entrySizeUsd: 250,
  minAcceleration: 4,          // aceptado si >= 4
  maxAccelerationExclusive: 12, // rechazado si >= 12 (incluye el 12,00× falso)
  liquidityMultiple: 400,      // 400 × $250 = $100.000 (solo si minLiquidityUsd = 0)
  minLiquidityUsd: 100000,     // piso $100.000 sobre realLiqUsd = poolSol × 2 × SOL/USD (NO la liquidez de DexScreener). KAIRO_MIN_LIQUIDITY_USD
  onlyPumpSuffix: true,        // solo contratos Pump.fun: la dirección termina en "pump"
  pumpSuffix: "pump",
  layer2SupplyTriggerPct: 5,   // suministro en pool >= 5 % dispara verificación de capa 2 (no bloquea)
  maxRiseSinceAlertPct: 2,     // rechazado si sube >= 2 %
  maxDropSinceAlertPct: 10,    // rechazado si cae >= 10 %
  minPoolAgeMs: 60 * 60 * 1000,
  noBuyStartHour: 18,          // 18:00 Bogotá
  noBuyEndHour: 6,             // 06:00 Bogotá (cruza medianoche)
  maxPriceMove5mPct: 35,
  pump1hPct: 80,
  quiet5mMaxPct: 2,
  // rediseño: flujo comprador neto (txns.m5 de DexScreener)
  minBuyRatio: 0.65,           // compras / (compras + ventas) en 5 min >= 65 %
  minM5Buys: 10,               // mínimo de compras en 5 min
  // salidas
  partialFraction: 0.5,        // solo para calcular el resultado de operaciones antiguas con venta parcial
  stopLossRatio: 0.92,
  crashRatio: 0.75,
  negativeAfterMs: 60 * 60 * 1000,
  maxHoldMs: 4 * 60 * 60 * 1000,
  minDistinctSellers: 3,
  // rediseño: trailing stop (sustituye la venta de la mitad en +20 %)
  trailingActivatePct: 20,     // se activa cuando el máximo alcanzó >= +20 %
  trailingFloorPct: 2.5,       // suelo = breakeven + fricción (+2,5 %)
  trailingDropPct: 12,         // stop a 12 % por debajo del máximo
});

/** Reglas con valores configurables por entorno (KAIRO_MIN_BUY_RATIO, KAIRO_MIN_M5_BUYS, KAIRO_TRAILING_*, KAIRO_ONLY_PUMP_SUFFIX, KAIRO_MIN_LIQUIDITY_USD, KAIRO_LIQ_MULT, KAIRO_LAYER2_SUPPLY_TRIGGER_PCT). */
export function rulesFromEnv(env = process.env, base = RULES) {
  const num = (v, d) => {
    if (v === undefined || String(v).trim() === "") return d;
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  const bool = (v, d) => {
    if (v === undefined || String(v).trim() === "") return d;
    const t = String(v).trim().toLowerCase();
    if (["0", "false", "no", "off"].includes(t)) return false;
    if (["1", "true", "yes", "on"].includes(t)) return true;
    return d;
  };
  const posOr = (v, d) => { const n = num(v, d); return n > 0 ? n : d; };
  return Object.freeze({
    ...base,
    onlyPumpSuffix: bool(env.KAIRO_ONLY_PUMP_SUFFIX, base.onlyPumpSuffix),
    liquidityMultiple: posOr(env.KAIRO_LIQ_MULT, base.liquidityMultiple),
    minLiquidityUsd: Math.max(0, num(env.KAIRO_MIN_LIQUIDITY_USD, base.minLiquidityUsd)),
    layer2SupplyTriggerPct: posOr(env.KAIRO_LAYER2_SUPPLY_TRIGGER_PCT, base.layer2SupplyTriggerPct),
    minBuyRatio: num(env.KAIRO_MIN_BUY_RATIO, base.minBuyRatio),
    minM5Buys: Math.max(0, Math.floor(num(env.KAIRO_MIN_M5_BUYS, base.minM5Buys))),
    trailingActivatePct: num(env.KAIRO_TRAILING_ACTIVATE_PCT, base.trailingActivatePct),
    trailingFloorPct: num(env.KAIRO_TRAILING_FLOOR_PCT, base.trailingFloorPct),
    trailingDropPct: num(env.KAIRO_TRAILING_DROP_PCT, base.trailingDropPct),
    // Franja de no compra (Bogotá). KAIRO_NO_BUY_START_HOUR=24 y KAIRO_NO_BUY_END_HOUR=0 la desactivan (útil en pruebas).
    noBuyStartHour: Math.min(24, Math.max(0, Math.floor(num(env.KAIRO_NO_BUY_START_HOUR, base.noBuyStartHour)))),
    noBuyEndHour: Math.min(24, Math.max(0, Math.floor(num(env.KAIRO_NO_BUY_END_HOUR, base.noBuyEndHour)))),
  });
}

const EPS = 1e-9;
const round = (x, d = 6) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : x);
const isPosNum = (x) => typeof x === "number" && Number.isFinite(x) && x > 0;
const toNum = (x) => {
  if (x === null || x === undefined || x === "") return NaN;
  const n = typeof x === "number" ? x : Number(x);
  return Number.isFinite(n) ? n : NaN;
};

// ───────────────────────────── Hora de Bogotá ─────────────────────────────
const BOGOTA_HOUR_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Bogota",
  hour: "2-digit",
  hour12: false,
});

/** Hora local (0-23) en America/Bogota, independiente de la zona del servidor. */
export function bogotaHour(ms) {
  let h = Number(BOGOTA_HOUR_FMT.format(new Date(ms)));
  if (h === 24) h = 0;
  return h;
}

/** ISO con offset fijo -05:00 (Colombia no tiene horario de verano). */
export function toBogotaISO(ms) {
  return new Date(ms - 5 * 3600 * 1000).toISOString().replace("Z", "-05:00");
}

/** true si la hora cae en la franja de no compra 18:00–06:00 (cruza medianoche). */
export function isNoBuyWindow(ms, rules = RULES) {
  const h = bogotaHour(ms);
  return h >= rules.noBuyStartHour || h < rules.noBuyEndHour;
}

// ───────────────────────────── Filtros de entrada (puros) ─────────────────────────────
const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (reason, extra = {}) => ({ ok: false, reason, ...extra });

/** aceleración = vol5m / (vol1h / 12). Devuelve NaN si no hay base horaria. */
export function computeAcceleration(vol5m, vol1h) {
  if (!isPosNum(vol1h) || !isPosNum(vol5m)) return NaN;
  return round(vol5m / (vol1h / 12), 9);
}

export function checkAcceleration(vol5m, vol1h, rules = RULES) {
  if (!isPosNum(vol1h)) return fail("NO_HOURLY_VOLUME_BASELINE", { acceleration: null });
  if (!isPosNum(vol5m)) return fail("NO_5M_VOLUME", { acceleration: null });
  const acceleration = computeAcceleration(vol5m, vol1h);
  if (acceleration < rules.minAcceleration - EPS) return fail("ACCELERATION_BELOW_4X", { acceleration });
  // Bloqueo duro >= 12,0×: incluye el 12,00× topeado (vol5m >= vol1h ⇒ toda la hora ocurrió en 5 min).
  if (vol5m >= vol1h || acceleration >= rules.maxAccelerationExclusive - EPS) {
    return fail("ACCEL_CAPPED_12X", { acceleration });
  }
  return ok({ acceleration });
}

export const LIQUIDITY_REASON = "LIQUIDITY_BELOW_100K_REAL";
/**
 * Piso de liquidez = CONTROL DE EJECUCIÓN sobre la liquidez REAL del pool: realLiqUsd = poolSol × 2 × SOL/USD.
 * $100.000 por defecto. La liquidez en USD de DexScreener NUNCA decide (solo se guarda como dato informativo).
 */
export function checkLiquidity(realLiqUsd, entrySizeUsd = RULES.entrySizeUsd, rules = RULES) {
  const minLiquidityUsd = isPosNum(rules.minLiquidityUsd) ? rules.minLiquidityUsd : rules.liquidityMultiple * entrySizeUsd;
  if (!isPosNum(realLiqUsd) || realLiqUsd < minLiquidityUsd) {
    return fail(LIQUIDITY_REASON, { realLiqUsd: isPosNum(realLiqUsd) ? realLiqUsd : null, minLiquidityUsd });
  }
  return ok({ realLiqUsd, minLiquidityUsd });
}

/**
 * realLiqUsd = poolSol × 2 × SOL/USD. Prioridad: candidate.realLiqUsd (on-chain, de la auditoría) >
 * SOL del pool según DexScreener (liquidity.quote) × 2 × (priceUsd / priceNative) como prefiltro. Sin datos ⇒ null (no pasa).
 */
export function realLiquidityUsd(candidate) {
  const direct = toNum(candidate?.realLiqUsd);
  if (isPosNum(direct)) return { realLiqUsd: direct, source: candidate?.realLiqSource ?? "onchain_pool" };
  const poolSol = toNum(candidate?.poolSol), pUsd = toNum(candidate?.priceUsd), pNat = toNum(candidate?.priceNative);
  if (isPosNum(poolSol) && isPosNum(pUsd) && isPosNum(pNat)) return { realLiqUsd: round(2 * poolSol * (pUsd / pNat), 2), source: "dexscreener_pool_sol" };
  return { realLiqUsd: null, source: "unavailable" };
}

/** Solo contratos Pump.fun: la dirección (sensible a mayúsculas, sin normalizar) termina en "pump". */
export function checkPumpContract(contract, rules = RULES) {
  if (rules.onlyPumpSuffix === false) return ok({ skipped: true });
  const c = String(contract ?? "").trim();
  if (!c.endsWith(rules.pumpSuffix || "pump")) return fail("NOT_PUMP_CONTRACT");
  return ok();
}

export function priceDeltaPct(currentPrice, alertPrice) {
  if (!isPosNum(currentPrice) || !isPosNum(alertPrice)) return NaN;
  return round(((currentPrice - alertPrice) / alertPrice) * 100, 9);
}

export function checkPriceSinceAlert(currentPrice, alertPrice, rules = RULES) {
  if (!isPosNum(alertPrice)) return fail("MISSING_ALERT_PRICE");
  if (!isPosNum(currentPrice)) return fail("INVALID_CURRENT_PRICE");
  const deltaPct = priceDeltaPct(currentPrice, alertPrice);
  if (deltaPct >= rules.maxRiseSinceAlertPct) return fail("PRICE_UP_2PCT_SINCE_ALERT", { deltaPct });
  if (deltaPct <= -rules.maxDropSinceAlertPct) return fail("PRICE_DOWN_10PCT_SINCE_ALERT", { deltaPct });
  return ok({ deltaPct });
}

/** Solo vale la fecha de DexScreener. Gecko NO rellena (geckoPoolCreatedAt se ignora a propósito). */
export function checkPoolDate(candidate) {
  const ts = toNum(candidate?.dexScreenerPoolCreatedAt);
  if (!isPosNum(ts)) {
    return fail("MISSING_DEXSCREENER_POOL_DATE", {
      geckoHadDate: candidate?.geckoPoolCreatedAt != null && candidate?.geckoPoolCreatedAt !== "",
    });
  }
  return ok({ poolCreatedAtMs: ts });
}

export function checkPoolAge(poolCreatedAtMs, nowMs, rules = RULES) {
  if (!isPosNum(poolCreatedAtMs)) return fail("MISSING_DEXSCREENER_POOL_DATE");
  const poolAgeMs = nowMs - poolCreatedAtMs;
  if (poolAgeMs < rules.minPoolAgeMs) return fail("POOL_TOO_YOUNG", { poolAgeMs });
  return ok({ poolAgeMs });
}

export function checkSchedule(nowMs, rules = RULES) {
  const hour = bogotaHour(nowMs);
  if (isNoBuyWindow(nowMs, rules)) return fail("NO_BUY_WINDOW_18_TO_06_BOGOTA", { bogotaHour: hour });
  return ok({ bogotaHour: hour });
}

export function normalizeContract(contract) {
  return String(contract ?? "").trim().toLowerCase();
}

export function checkNoRebuy(contract, trades = []) {
  const c = normalizeContract(contract);
  if (!c) return fail("MISSING_CONTRACT");
  if (trades.some((t) => normalizeContract(t.contract) === c)) return fail("CONTRACT_ALREADY_TRADED");
  return ok();
}

export function checkDiscards(candidate, rules = RULES) {
  const reasons = [];
  if (candidate?.launcherBlocked === true) reasons.push("LAUNCHER_BLOCKED");
  const p5 = toNum(candidate?.priceChange5mPct);
  const p1h = toNum(candidate?.priceChange1hPct);
  if (Number.isFinite(p5) && Math.abs(p5) > rules.maxPriceMove5mPct) reasons.push("PRICE_MOVE_5M_OVER_35PCT");
  if (Number.isFinite(p1h) && Number.isFinite(p5) && p1h > rules.pump1hPct && Math.abs(p5) <= rules.quiet5mMaxPct) {
    reasons.push("PUMP_1H_OVER_80PCT_QUIET_5M");
  }
  return reasons.length ? { ok: false, reason: reasons[0], reasons } : { ok: true, reasons: [] };
}

const isCount = (x) => Number.isFinite(x) && x >= 0;

/**
 * Flujo comprador neto (rediseño): buyRatio = compras / (compras + ventas) en 5 min.
 * Exige buyRatio >= minBuyRatio (0,65) y compras >= minM5Buys (10).
 * Sin datos de txns.m5, sin operaciones o sin compras → rechazo (no hay dominancia compradora demostrable).
 */
export function checkBuyFlow(candidate, rules = RULES) {
  const buys = toNum(candidate?.m5Buys);
  const sells = toNum(candidate?.m5Sells);
  const info = { m5Buys: isCount(buys) ? buys : null, m5Sells: isCount(sells) ? sells : null, buyRatio: null };
  if (!isCount(buys) || !isCount(sells)) return fail("MISSING_M5_TXNS", info);
  const total = buys + sells;
  if (total <= 0) return fail("NO_M5_TXNS", { ...info, buyRatio: 0 });
  const buyRatio = round(buys / total, 6);
  info.buyRatio = buyRatio;
  if (buys <= 0) return fail("NO_M5_BUYS", info);
  if (buys < rules.minM5Buys) return fail("M5_BUYS_BELOW_MIN", info);
  if (buyRatio < rules.minBuyRatio - EPS) return fail("BUY_RATIO_BELOW_MIN", info);
  return ok(info);
}

/**
 * Evalúa TODOS los filtros y devuelve todas las razones de rechazo (útil para recontar después).
 * candidate: { contract, priceUsd, alertPrice, liquidityUsd, vol5m, vol1h, dexScreenerPoolCreatedAt,
 *              priceChange5mPct, priceChange1hPct, launcherBlocked, m5Buys, m5Sells }
 */
export function evaluateEntry(candidate, { nowMs = Date.now(), trades = [], entrySizeUsd = RULES.entrySizeUsd, rules = RULES } = {}) {
  const reasons = [];
  const metrics = {};
  const pump = checkPumpContract(candidate.contract, rules);
  if (!pump.ok) reasons.push(pump.reason);

  const acc = checkAcceleration(toNum(candidate.vol5m), toNum(candidate.vol1h), rules);
  metrics.acceleration = acc.acceleration ?? null;
  if (!acc.ok) reasons.push(acc.reason);

  const rl = realLiquidityUsd(candidate);
  const liq = checkLiquidity(rl.realLiqUsd, entrySizeUsd, rules);
  metrics.liquidityUsd = toNum(candidate.liquidityUsd);
  metrics.realLiqUsd = rl.realLiqUsd;
  metrics.executionControl = { minLiquidityUsd: liq.minLiquidityUsd, basis: "realLiqUsd", realLiqUsd: rl.realLiqUsd, realLiqSource: rl.source, dsLiquidityUsd: metrics.liquidityUsd, passed: liq.ok };
  if (!liq.ok) reasons.push(liq.reason);

  const px = checkPriceSinceAlert(toNum(candidate.priceUsd), toNum(candidate.alertPrice), rules);
  metrics.deltaPct = px.deltaPct ?? null;
  if (!px.ok) reasons.push(px.reason);

  const date = checkPoolDate(candidate);
  metrics.poolCreatedAtMs = date.poolCreatedAtMs ?? null;
  if (!date.ok) reasons.push(date.reason);
  else {
    const age = checkPoolAge(date.poolCreatedAtMs, nowMs, rules);
    metrics.poolAgeMs = age.poolAgeMs;
    if (!age.ok) reasons.push(age.reason);
  }

  const sch = checkSchedule(nowMs, rules);
  metrics.bogotaHour = sch.bogotaHour;
  if (!sch.ok) reasons.push(sch.reason);

  const rb = checkNoRebuy(candidate.contract, trades);
  if (!rb.ok) reasons.push(rb.reason);

  const dis = checkDiscards(candidate, rules);
  reasons.push(...dis.reasons);

  const flow = checkBuyFlow(candidate, rules);
  metrics.m5Buys = flow.m5Buys;
  metrics.m5Sells = flow.m5Sells;
  metrics.buyRatio = flow.buyRatio;
  if (!flow.ok) reasons.push(flow.reason);

  return { pass: reasons.length === 0, reasons, metrics };
}

// ───────────────────────────── Telemetría de entrada y verificación de capa 2 ─────────────────────────────
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** true si el token de cotización del par es SOL/WSOL (por dirección o símbolo). */
export function isSolQuote(pair) {
  const q = pair?.quoteToken;
  if (!q) return false;
  const sym = String(q.symbol ?? "").toUpperCase();
  return q.address === WSOL_MINT || sym === "SOL" || sym === "WSOL";
}

const UNAVAILABLE_NO_RPC = "unavailable_no_rpc_configured";

/**
 * Telemetría al entrar. NUNCA inventa datos: lo que no se puede derivar queda en null.
 *   supplyInPool   { tokens, pctOfTotal }  tokens = liquidity.base del par; total = RPC getTokenSupply o fdv / precio
 *   poolSol        liquidity.quote si la cotización es SOL/WSOL
 *   liquidityRatio { liqToOrder, liqToFdv }
 *   migratorSigner firmante de la creación del pool (metadatos del candidato o RPC opcional)
 *   sameSlotBuyer  { detected, buyers, slot }
 * `onchain` es el resultado opcional de fetchSolanaEntryOnchain (solo con KAIRO_SOLANA_RPC_URL).
 */
export function buildEntryTelemetry(candidate, { sizeUsd = RULES.entrySizeUsd, onchain = null } = {}) {
  const liquidityUsd = toNum(candidate?.liquidityUsd);
  const fdv = toNum(candidate?.fdv);
  const price = toNum(candidate?.priceUsd);
  const poolTokens = toNum(candidate?.liquidityBase);

  let totalSupply = null;
  let supplySource = null;
  if (isPosNum(onchain?.totalSupply)) { totalSupply = onchain.totalSupply; supplySource = "solana_rpc_getTokenSupply"; }
  else if (isPosNum(fdv) && isPosNum(price)) { totalSupply = fdv / price; supplySource = "dexscreener_fdv_div_price"; }
  const tokens = isPosNum(poolTokens) ? poolTokens : null;
  let pctOfTotal = tokens !== null && totalSupply !== null ? round((tokens / totalSupply) * 100, 6) : null;
  if (pctOfTotal !== null && pctOfTotal > 100 + 1e-6) pctOfTotal = null; // dato inconsistente: no se usa

  const poolSolRaw = toNum(candidate?.poolSol);
  const poolSol = Number.isFinite(poolSolRaw) && poolSolRaw >= 0 ? poolSolRaw : null;

  const liqToOrder = isPosNum(liquidityUsd) && isPosNum(toNum(sizeUsd)) ? round(liquidityUsd / toNum(sizeUsd), 4) : null;
  const liqToFdv = isPosNum(liquidityUsd) && isPosNum(fdv) ? round(liquidityUsd / fdv, 6) : null;

  let migratorSigner = null;
  let migratorSignerSource;
  if (typeof candidate?.migratorSigner === "string" && candidate.migratorSigner) {
    migratorSigner = candidate.migratorSigner; migratorSignerSource = "pair_metadata";
  } else if (typeof onchain?.migratorSigner === "string" && onchain.migratorSigner) {
    migratorSigner = onchain.migratorSigner; migratorSignerSource = "solana_rpc";
  } else {
    migratorSignerSource = onchain?.migratorSignerSource || UNAVAILABLE_NO_RPC;
  }

  let sameSlotBuyer = { detected: null, buyers: [], slot: null };
  let sameSlotBuyerSource;
  const cs = candidate?.sameSlotBuyer;
  const os = onchain?.sameSlotBuyer;
  const pick = (x) => ({
    detected: typeof x.detected === "boolean" ? x.detected : null,
    buyers: Array.isArray(x.buyers) ? x.buyers.map(String) : [],
    slot: Number.isFinite(Number(x.slot)) && x.slot !== null ? Number(x.slot) : null,
  });
  if (cs && typeof cs.detected === "boolean") { sameSlotBuyer = pick(cs); sameSlotBuyerSource = "pair_metadata"; }
  else if (os && typeof os.detected === "boolean") { sameSlotBuyer = pick(os); sameSlotBuyerSource = "solana_rpc"; }
  else sameSlotBuyerSource = onchain?.sameSlotBuyerSource || UNAVAILABLE_NO_RPC;

  return {
    supplyInPool: { tokens, pctOfTotal, totalSupply: totalSupply !== null ? round(totalSupply, 6) : null, source: supplySource },
    poolSol,
    liquidityRatio: { liqToOrder, liqToFdv },
    migratorSigner,
    migratorSignerSource,
    sameSlotBuyer,
    sameSlotBuyerSource,
  };
}

/**
 * Capa 2: el 5 % de suministro en pool es un DISPARADOR de verificación, NO un bloqueo automático.
 * autoBlocked es siempre false; la entrada sigue su curso y queda marcada como pendiente de revisión.
 */
export function buildLayer2Verification(telemetry, rules = RULES) {
  const thresholdPct = rules.layer2SupplyTriggerPct;
  const supplyPctObserved = telemetry?.supplyInPool?.pctOfTotal ?? null;
  const triggered = Number.isFinite(supplyPctObserved) && supplyPctObserved >= thresholdPct - EPS;
  return {
    triggered: Boolean(triggered),
    thresholdPct,
    supplyPctObserved,
    autoBlocked: false,
    status: triggered ? "pending_layer2_check" : "not_required",
    checks: {
      migratorSigner: {
        signer: telemetry?.migratorSigner ?? null,
        source: telemetry?.migratorSignerSource ?? null,
        dataAvailable: telemetry?.migratorSigner != null,
      },
      sameSlotBuyer: {
        detected: telemetry?.sameSlotBuyer?.detected ?? null,
        buyers: telemetry?.sameSlotBuyer?.buyers ?? [],
        slot: telemetry?.sameSlotBuyer?.slot ?? null,
        source: telemetry?.sameSlotBuyerSource ?? null,
        dataAvailable: typeof telemetry?.sameSlotBuyer?.detected === "boolean",
      },
    },
  };
}

// ── RPC de Solana opcional (KAIRO_SOLANA_RPC_URL). Solo lecturas; en papel no firma ni envía nada.
/**
 * Consulta opcional al RPC en el momento de la entrada: suministro total, firmante de la creación del pool
 * y compradores del mismo slot. Cualquier fallo deja el dato en null con la razón en *Source (sin la URL).
 * `fetchImpl` inyectable para pruebas.
 */
export async function fetchSolanaEntryOnchain({ rpcUrl, mint, poolAddress, fetchImpl = globalThis.fetch, timeoutMs = 4000, maxPages = 5, maxSameSlotTxs = 8 } = {}) {
  const out = {
    totalSupply: null,
    migratorSigner: null,
    migratorSignerSource: "unavailable_rpc_error",
    sameSlotBuyer: { detected: null, buyers: [], slot: null },
    sameSlotBuyerSource: "unavailable_rpc_error",
  };
  if (!rpcUrl) return { ...out, migratorSignerSource: UNAVAILABLE_NO_RPC, sameSlotBuyerSource: UNAVAILABLE_NO_RPC };
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`RPC ${method}: HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(`RPC ${method}: ${j.error.message || j.error.code}`);
    return j.result;
  };
  try {
    const sup = await rpc("getTokenSupply", [mint]);
    const ui = Number(sup?.value?.uiAmountString ?? sup?.value?.uiAmount);
    if (isPosNum(ui)) out.totalSupply = ui;
  } catch { /* suministro queda en null */ }
  if (!poolAddress) {
    out.migratorSignerSource = out.sameSlotBuyerSource = "unavailable_no_pool_address";
    return out;
  }
  try {
    let before;
    let last = null;
    let complete = false;
    for (let page = 0; page < maxPages; page++) {
      const sigs = await rpc("getSignaturesForAddress", [poolAddress, { limit: 1000, ...(before ? { before } : {}) }]);
      if (!Array.isArray(sigs) || sigs.length === 0) { complete = last !== null; break; }
      last = sigs;
      if (sigs.length < 1000) { complete = true; break; }
      before = sigs[sigs.length - 1].signature;
    }
    if (!last || !complete) {
      out.migratorSignerSource = out.sameSlotBuyerSource = `unavailable_pool_history_over_${maxPages * 1000}_txs`;
      return out;
    }
    const oldest = last[last.length - 1];
    const getTx = (signature) => rpc("getTransaction", [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
    const tx0 = await getTx(oldest.signature);
    const keys = tx0?.transaction?.message?.accountKeys || [];
    const signer = keys.find((k) => k?.signer === true)?.pubkey ?? (typeof keys[0] === "string" ? keys[0] : keys[0]?.pubkey);
    if (typeof signer === "string" && signer) { out.migratorSigner = signer; out.migratorSignerSource = "solana_rpc"; }
    else out.migratorSignerSource = "unavailable_signer_not_found";

    const slot = Number(oldest.slot);
    const sameSlot = last.filter((x) => x.slot === oldest.slot && x.signature !== oldest.signature && !x.err).slice(0, maxSameSlotTxs);
    const buyers = new Set();
    for (const sg of sameSlot) {
      const tx = await getTx(sg.signature);
      const pre = tx?.meta?.preTokenBalances || [];
      const post = tx?.meta?.postTokenBalances || [];
      for (const b of post) {
        if (b.mint !== mint || !b.owner) continue;
        const before = pre.find((x) => x.accountIndex === b.accountIndex);
        const delta = Number(b.uiTokenAmount?.uiAmount ?? 0) - Number(before?.uiTokenAmount?.uiAmount ?? 0);
        if (delta > 0 && b.owner !== poolAddress) buyers.add(b.owner);
      }
    }
    out.sameSlotBuyer = { detected: buyers.size > 0, buyers: [...buyers], slot: Number.isFinite(slot) ? slot : null };
    out.sameSlotBuyerSource = "solana_rpc";
  } catch {
    // migratorSigner / sameSlotBuyer quedan en null con *Source = unavailable_rpc_error
  }
  return out;
}

// ───────────────────────────── Libro de operaciones (JSON en disco) ─────────────────────────────
export function emptyBook() {
  return { version: 1, updatedAt: null, trades: [] };
}

export function loadBook(file, log) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.trades)) throw new Error("formato inválido (falta trades[])");
    return parsed;
  } catch (err) {
    if (err.code === "ENOENT") return emptyBook();
    const backup = `${file}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(file, backup); } catch {}
    log?.error?.(`Libro ilegible (${err.message}); copia guardada en ${backup}. Se arranca con libro vacío.`);
    return emptyBook();
  }
}

/** Escritura atómica: archivo temporal + fsync + rename. */
export function saveBook(file, book) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  book.updatedAt = toBogotaISO(Date.now());
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, JSON.stringify(book, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function createTrade(candidate, evaluation, { nowMs = Date.now(), sizeUsd = RULES.entrySizeUsd, rules = RULES, onchain = null } = {}) {
  const poolCreatedAtMs = evaluation.metrics.poolCreatedAtMs;
  if (!isPosNum(poolCreatedAtMs)) throw new Error("No se abre operación sin fecha de pool de DexScreener");
  const entryPrice = toNum(candidate.priceUsd);
  const entryTelemetry = buildEntryTelemetry(candidate, { sizeUsd, onchain });
  const layer2Verification = buildLayer2Verification(entryTelemetry, rules);
  return {
    id: `${nowMs}-${normalizeContract(candidate.contract).slice(0, 12)}`,
    mode: "paper", // kairo.js solo opera en papel (ver resolveMode)
    status: "open",
    contract: candidate.contract,
    symbol: candidate.symbol ?? null,
    poolAddress: candidate.poolAddress ?? null,
    chainId: candidate.chainId ?? null,
    dexId: candidate.dexId ?? null,
    sizeUsd,
    entryPrice,
    entryLiquidityUsd: toNum(candidate.liquidityUsd),
    acceleration: evaluation.metrics.acceleration,
    vol5m: toNum(candidate.vol5m),
    vol1h: toNum(candidate.vol1h),
    priceChange5mPct: Number.isFinite(toNum(candidate.priceChange5mPct)) ? toNum(candidate.priceChange5mPct) : null,
    priceChange1hPct: Number.isFinite(toNum(candidate.priceChange1hPct)) ? toNum(candidate.priceChange1hPct) : null,
    alertPrice: toNum(candidate.alertPrice),
    alertTime: candidate.alertTimeMs ? toBogotaISO(candidate.alertTimeMs) : null,
    deltaPctAtEntry: evaluation.metrics.deltaPct,
    poolCreatedAt: toBogotaISO(poolCreatedAtMs),
    poolCreatedAtMs,
    poolCreatedAtSource: "dexscreener",
    poolAgeMinAtEntry: round(evaluation.metrics.poolAgeMs / 60000, 2),
    entryTime: toBogotaISO(nowMs),
    entryTimeMs: nowMs,
    entryBogotaHour: evaluation.metrics.bogotaHour,
    // rediseño: flujo comprador neto en la entrada
    m5Buys: evaluation.metrics.m5Buys ?? null,
    m5Sells: evaluation.metrics.m5Sells ?? null,
    buyRatio: evaluation.metrics.buyRatio ?? null,
    // control de ejecución: piso de liquidez $100k sobre realLiqUsd (poolSol × 2 × SOL/USD)
    executionControl: evaluation.metrics.executionControl ?? { minLiquidityUsd: rules.minLiquidityUsd > 0 ? rules.minLiquidityUsd : rules.liquidityMultiple * sizeUsd, basis: "realLiqUsd", realLiqUsd: realLiquidityUsd(candidate).realLiqUsd, realLiqSource: realLiquidityUsd(candidate).source, dsLiquidityUsd: toNum(candidate.liquidityUsd), passed: true },
    // telemetría al entrar + disparador de verificación de capa 2 (no bloquea)
    entryTelemetry,
    layer2Verification,
    // rediseño: telemetría por operación
    peakPrice: entryPrice,
    peakPnlPct: 0,
    mfePct: 0,
    maePct: 0,
    maxTickDropPct: 0,
    trailingActivated: false,
    trailingActivatedAt: null,
    trailingStopPrice: null,
    prevTickPrice: entryPrice,
    ticks: 0,
    partialTaken: false,
    partialPrice: null,
    partialTime: null,
    partialTimeMs: null,
    partialPnlUsd: 0,
    remainingFraction: 1,
    lastPrice: entryPrice,
    lastPriceAt: toBogotaISO(nowMs),
    maxPrice: entryPrice,
    minPrice: entryPrice,
    exitTime: null,
    exitTimeMs: null,
    exitPrice: null,
    resultPct: null,
    resultUsd: null,
    exitReason: null,
    exitDetails: null,
  };
}

export function takePartial(trade, price, nowMs, rules = RULES) {
  trade.partialTaken = true;
  trade.partialPrice = price;
  trade.partialTime = toBogotaISO(nowMs);
  trade.partialTimeMs = nowMs;
  trade.partialPnlUsd = round(rules.partialFraction * trade.sizeUsd * (price / trade.entryPrice - 1));
  trade.remainingFraction = round(1 - rules.partialFraction, 9);
  return trade;
}

/** Resultado neto: P&L de la mitad vendida (si hubo) + fracción restante al precio de cierre. */
export function computeResult(trade, exitPrice) {
  const remainingPnl = trade.remainingFraction * trade.sizeUsd * (exitPrice / trade.entryPrice - 1);
  const resultUsd = round((trade.partialPnlUsd || 0) + remainingPnl);
  const resultPct = round((resultUsd / trade.sizeUsd) * 100, 4);
  return { resultUsd, resultPct };
}

export function closeTrade(trade, price, nowMs, reason, details = null) {
  const { resultUsd, resultPct } = computeResult(trade, price);
  Object.assign(trade, {
    status: "closed",
    exitPrice: price,
    exitTime: toBogotaISO(nowMs),
    exitTimeMs: nowMs,
    exitReason: reason,
    exitDetails: details,
    resultUsd,
    resultPct,
  });
  return trade;
}

// ───────────────────────────── Reglas de salida ─────────────────────────────
export const EXIT_REASONS = Object.freeze({
  emergency: "emergency_stop_25pct",
  stop: "stop_loss_8pct",
  trailing: "trailing_stop",
  maxHold: "max_hold_4h",
  dead: "timeout_dead_trade",
  sellers: "gecko_3_sellers",
  blind: "RPC_BLIND_EXIT",
});

/** Precio del trailing stop: max(entrada × (1 + suelo%), máximo × (1 − caída%)). */
export function trailingStopPrice(trade, rules = RULES) {
  const floor = trade.entryPrice * (1 + rules.trailingFloorPct / 100);
  const trail = (trade.peakPrice ?? trade.entryPrice) * (1 - rules.trailingDropPct / 100);
  return Math.max(floor, trail);
}

/** Actualiza telemetría (máximo, MFE, MAE, mayor caída entre lecturas consecutivas) con una lectura válida. */
export function updateTelemetry(trade, price, nowMs, rules = RULES) {
  const entry = trade.entryPrice;
  const prev = isPosNum(trade.prevTickPrice) ? trade.prevTickPrice : (isPosNum(trade.lastPrice) ? trade.lastPrice : entry);
  if (isPosNum(prev) && price < prev) {
    const dropPct = ((prev - price) / prev) * 100;
    trade.maxTickDropPct = round(Math.max(trade.maxTickDropPct ?? 0, dropPct), 4);
  }
  trade.prevTickPrice = price;
  trade.ticks = (trade.ticks ?? 0) + 1;
  trade.lastPrice = price;
  trade.lastPriceAt = toBogotaISO(nowMs);
  trade.maxPrice = Math.max(trade.maxPrice ?? price, price);
  trade.minPrice = Math.min(trade.minPrice ?? price, price);
  trade.peakPrice = Math.max(trade.peakPrice ?? entry, trade.maxPrice, price);
  const pnlPct = (price / entry - 1) * 100;
  trade.peakPnlPct = round((trade.peakPrice / entry - 1) * 100, 4);
  trade.mfePct = round(Math.max(trade.mfePct ?? 0, pnlPct, trade.peakPnlPct), 4);
  trade.maePct = round(Math.min(trade.maePct ?? 0, pnlPct), 4);
  if (trade.maxTickDropPct == null) trade.maxTickDropPct = 0;
  // Una operación antigua que ya vendió la mitad en +20 % se considera con trailing activo.
  if (!trade.trailingActivated && (trade.peakPnlPct >= rules.trailingActivatePct - EPS || trade.partialTaken === true)) {
    trade.trailingActivated = true;
    trade.trailingActivatedAt = toBogotaISO(nowMs);
  }
  if (trade.trailingActivated) trade.trailingStopPrice = round(trailingStopPrice(trade, rules), 12);
}

/**
 * Evalúa una posición abierta (cada 2 s). Orden:
 *  1) precio directo del pool (sin Gecko) + telemetría
 *  2) −25 % emergencia (emergency_stop_25pct)
 *  3) si el trailing está activo (máximo >= +20 %): cierre total si precio <= trailingStopPrice (trailing_stop).
 *     Ya NO se vende la mitad en +20 %.
 *     si no está activo: −8 % (stop_loss_8pct), sin consultar Gecko
 *  4) 4 h (max_hold_4h)  5) 60 min en negativo (timeout_dead_trade)
 *  6) solo si sigue abierta y bajo la entrada → Gecko (3 billeteras venden juntas → gecko_3_sellers).
 * Muta `trade` y devuelve { events: [...] }.
 */
export async function evaluateExit(trade, { nowMs = Date.now(), fetchDirectPoolPrice, fetchGeckoRecentSellers, rules = RULES, log, blindExitMs = null, blindMaxWaitMs = null } = {}) {
  const events = [];
  if (trade.status !== "open") return { events };
  let price;
  let reading = null;
  try {
    const v = await fetchDirectPoolPrice(trade);
    if (v && typeof v === "object") { reading = v; price = toNum(v.price); } else price = toNum(v);
  } catch (err) {
    log?.warn?.(`Vigilador: error leyendo precio directo de ${trade.symbol} (${err.message})`);
    price = NaN;
  }
  if (!isPosNum(price)) {
    // RPC_BLIND_EXIT: sin precio fresco > blindExitMs (10 s en el worker) ⇒ se DECIDE salir; se cierra al PRIMER precio válido que vuelva.
    // Si tras blindMaxWaitMs sigue sin precio, se cierra al último precio conocido marcado como ESTIMADO (nunca como precio exacto).
    const lastOk = Number.isFinite(trade.lastValidPriceMs) ? trade.lastValidPriceMs : trade.entryTimeMs;
    const px = isPosNum(trade.lastPrice) ? trade.lastPrice : trade.entryPrice;
    if (trade.blindExitPending) {
      const waited = nowMs - trade.blindExitTriggeredMs;
      const maxWait = isPosNum(blindMaxWaitMs) ? blindMaxWaitMs : (isPosNum(blindExitMs) ? blindExitMs * 3 : null);
      if (isPosNum(maxWait) && waited > maxWait) {
        closeTrade(trade, px, nowMs, EXIT_REASONS.blind, { lastValidPriceAgeMs: nowMs - lastOk, blindExitMs, blindWaitMs: waited, exitPriceSource: "estimated_last_known", exitPriceEstimated: true, lastKnownPrice: px });
        trade.exitPriceEstimated = true;
        trade.exitPriceSource = "estimated_last_known";
        events.push({ type: "CLOSE", reason: EXIT_REASONS.blind, price: px, estimated: true });
        return { events };
      }
      events.push({ type: "NO_PRICE", blindExitPending: true });
      return { events };
    }
    if (isPosNum(blindExitMs) && Number.isFinite(lastOk) && nowMs - lastOk > blindExitMs) {
      trade.blindExitPending = true;
      trade.blindExitTriggeredMs = nowMs;
      trade.blindExitLastValidAgeMs = nowMs - lastOk;
      trade.blindExitLastKnownPrice = px;
      log?.warn?.("RPC_BLIND_EXIT decidido para " + trade.symbol + ": sin precio fresco hace " + (nowMs - lastOk) + " ms; se cierra al primer precio válido (o estimado tras la espera máxima)");
      events.push({ type: "BLIND_EXIT_TRIGGERED", lastKnownPrice: px, lastValidPriceAgeMs: nowMs - lastOk });
      return { events };
    }
    events.push({ type: "NO_PRICE" });
    return { events };
  }
  trade.lastValidPriceMs = nowMs;
  if (reading) { trade.lastPoolSol = reading.poolSol ?? null; trade.lastPriceSource = reading.source ?? null; }
  if (trade.blindExitPending) {
    updateTelemetry(trade, price, nowMs, rules);
    closeTrade(trade, price, nowMs, EXIT_REASONS.blind, { lastValidPriceAgeMs: trade.blindExitLastValidAgeMs, blindExitMs, blindWaitMs: nowMs - trade.blindExitTriggeredMs, exitPriceSource: "first_valid_after_blind", exitPriceEstimated: false, lastKnownPrice: trade.blindExitLastKnownPrice, exitPrice: price, priceSource: reading?.source ?? null });
    trade.exitPriceEstimated = false;
    trade.exitPriceSource = "first_valid_after_blind";
    events.push({ type: "CLOSE", reason: EXIT_REASONS.blind, price });
    return { events };
  }
  const wasTrailing = trade.trailingActivated === true;
  updateTelemetry(trade, price, nowMs, rules);
  if (!wasTrailing && trade.trailingActivated) {
    events.push({ type: "TRAILING_ACTIVATED", price, peakPrice: trade.peakPrice, trailingStopPrice: trade.trailingStopPrice });
  }

  const ratio = price / trade.entryPrice;
  const elapsedMs = nowMs - trade.entryTimeMs;
  const close = (reason, details) => {
    closeTrade(trade, price, nowMs, reason, details);
    events.push({ type: "CLOSE", reason, price });
  };

  if (ratio <= rules.crashRatio + EPS) {
    // CRASH −25 %: también guarda precio de disparo, de salida y brecha frente al nivel −25 %.
    const stopPrice = trade.entryPrice * rules.crashRatio;
    const stopGapPct = round((price / stopPrice - 1) * 100, 4);
    trade.triggerPrice = price;
    trade.stopPrice = stopPrice;
    trade.stopGapPct = stopGapPct;
    close(EXIT_REASONS.emergency, { ratio: round(ratio), geckoConsulted: false, triggerPrice: price, stopPrice, exitPrice: price, stopGapPct, priceSource: reading?.source ?? null });
    return { events };
  }

  if (trade.trailingActivated) {
    const stop = trailingStopPrice(trade, rules);
    if (price <= stop + EPS * Math.max(1, stop)) {
      close(EXIT_REASONS.trailing, { peakPrice: trade.peakPrice, peakPnlPct: trade.peakPnlPct, trailingStopPrice: round(stop, 12) });
      return { events };
    }
  } else if (ratio <= rules.stopLossRatio + EPS) {
    // Primera lectura <= entrada x 0,92: precio de disparo, de salida (papel: misma lectura) y brecha vs el nivel del stop.
    const stopPrice = trade.entryPrice * rules.stopLossRatio;
    const stopGapPct = round((price / stopPrice - 1) * 100, 4);
    trade.triggerPrice = price;
    trade.stopPrice = stopPrice;
    trade.stopGapPct = stopGapPct;
    close(EXIT_REASONS.stop, { ratio: round(ratio), geckoConsulted: false, triggerPrice: price, stopPrice, exitPrice: price, stopGapPct, priceSource: reading?.source ?? null });
    return { events };
  }

  if (elapsedMs >= rules.maxHoldMs) { close(EXIT_REASONS.maxHold, { elapsedMin: round(elapsedMs / 60000, 2) }); return { events }; }
  if (elapsedMs >= rules.negativeAfterMs && price < trade.entryPrice) {
    close(EXIT_REASONS.dead, { elapsedMin: round(elapsedMs / 60000, 2) });
    return { events };
  }

  if (price < trade.entryPrice && typeof fetchGeckoRecentSellers === "function") {
    let sellers = null;
    try {
      sellers = await fetchGeckoRecentSellers(trade);
    } catch (err) {
      log?.warn?.(`Vigilador: Gecko no respondió para ${trade.symbol} (${err.message})`);
    }
    const distinct = Array.isArray(sellers) ? new Set(sellers.map((s) => String(s).toLowerCase())).size : toNum(sellers?.distinctSellers);
    if (Number.isFinite(distinct) && distinct >= rules.minDistinctSellers) {
      close(EXIT_REASONS.sellers, { distinctSellers: distinct });
    }
  }
  return { events };
}

// ───────────────────────────── Capa on-chain (Brian): RPC Solana + circuit breaker + precio del pool + antiRug ─────────────────────────────
// Solo LECTURAS por JSON-RPC (getMultipleAccounts, getSignaturesForAddress, getTransaction, getBlock, getTokenLargestAccounts).
// Nada se firma ni se envía: kairo.js sigue siendo SOLO papel.
export const PUMPSWAP_PROGRAM_ID = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
export const DEFAULT_FALLBACK_RPC_URL = "https://api.mainnet-beta.solana.com";
export const DEFAULT_OFFICIAL_MIGRATORS = Object.freeze(["9C4nRvhhVquCKATjDCx5FKvNS9PNgNqgyWy9AcoDjYv5"]);
export const PUMPFUN_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
/**
 * Cuentas que NO son compradores reales y se filtran de sameSlotBuyers (KAIRO_IGNORED_BUYERS añade más).
 * 27HFmP7cc… = billetera de sistema que hace una micro-compra (~0,01 fichas / 0,00006 SOL) en TODOS los pools recién migrados
 * (verificado on-chain en 4FVZJp…, y2SHoR… y en pools de control del migrador oficial).
 */
export const DEFAULT_IGNORED_BUYERS = Object.freeze(["27HFmP7ccLadGswvQfvea4o3juLw75cPF4V6jWpHM3MX"]);
export const ANTIRUG_RULES = Object.freeze({
  pumpSuffix: "pump",
  maxAccelerationExclusive: 12,   // accel >= 12 bloquea
  sameSlotAbsorbBlock: 0.80,      // sameSlotAbsorbPct >= 0.80 (escala 0..1) bloquea
  unofficialMigratorSolIn: 500,   // migrador no oficial con sameSlotSolIn >= 500 SOL bloquea
  unofficialCurveSweep: 0.75,     // … o curveSweepPct >= 0.75 bloquea
  top1HolderMax: 0.50,            // top1HolderPct > 0.50 (sin la bóveda del pool) bloquea
  layer2ForcePctSupply: 0.05,     // pctSupplyEnPool < 0.05 con poolSol >= 500 → fuerza capa 2 (NO bloquea solo)
  layer2ForcePoolSol: 500,
  maxAuditLatencyMs: 8000,        // auditoría > 8 s → UNVERIFIED → no compra
  sameSlotWindow: 2,              // slots slot..slot+2
  dustBuyerPct: 1e-6,             // compras < 0,0001 % de las fichas iniciales = polvo (no cuentan como comprador)
  maxCurveSigPages: 5,            // sin índice de Helius: historial de la bonding curve hasta la migración (1000 firmas/página); más ⇒ CREATOR_UNRESOLVED (UNVERIFIED)
  maxMintSigPages: 3,             // sin bonding curve: historial del mint
  maxCreatorTxs: 60,              // transacciones de las cuentas de fichas del creador entre creación y migración
});
export const ANTIRUG_FLAGS = Object.freeze({
  noPump: "NO_PUMP_SUFFIX",
  accel: "ACCEL_GE_12",
  absorb: "SAME_SLOT_ABSORB_GE_80PCT",
  cosign: "BUYER_COSIGNED_CREATE",
  migratorSol: "UNOFFICIAL_MIGRATOR_SOL_IN_GE_500",
  migratorSweep: "UNOFFICIAL_MIGRATOR_CURVE_SWEEP_GE_75PCT",
  top1: "TOP1_HOLDER_GT_50PCT",
  layer2Forced: "LAYER2_CHECK_FORCED_LOW_SUPPLY_HIGH_SOL",
  rpcError: "RPC_ERROR",
  latency: "AUDIT_LATENCY_GT_8S",
  missing: "ONCHAIN_DATA_MISSING",
  creatorUnresolved: "CREATOR_UNRESOLVED",
});
export const REJECT_REASONS = Object.freeze({
  rpcDegraded: "RPC_DEGRADED_NO_BUY",
  unverified: "ANTIRUG_UNVERIFIED_RETRY",
  blocked: "ANTIRUG_BLOCKED",
});

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Base58 (Bitcoin/Solana) sin dependencias. */
export function base58Encode(bytes) {
  const src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  const digits = [];
  for (const byte of src) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = "";
  for (const byte of src) { if (byte !== 0) break; out += "1"; }
  for (let i = digits.length - 1; i >= 0; i--) out += B58_ALPHABET[digits[i]];
  return out;
}

const trimStr = (v) => String(v ?? "").trim();
const hostOf = (url) => { try { return new URL(url).host; } catch { return "invalid-url"; } };

/**
 * Cadena de RPC: primario = KAIRO_SOLANA_RPC_URL || HELIUS_RPC_URL || Helius construido con HELIUS_API_KEY;
 * respaldo = FALLBACK_RPC_URL (|| KAIRO_PUBLIC_SOLANA_RPC_URL) || https://api.mainnet-beta.solana.com.
 * Timeout 1,5 s por llamada (KAIRO_RPC_TIMEOUT_MS) y 1 reintento contra el respaldo.
 * Las URL completas solo viven aquí; hacia fuera solo salen etiquetas redactadas (proveedor@host).
 */
export function rpcConfigFromEnv(env = process.env) {
  const int = (v, d) => (v !== undefined && String(v).trim() !== "" && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const custom = trimStr(env.KAIRO_SOLANA_RPC_URL);
  const heliusRpc = trimStr(env.HELIUS_RPC_URL);
  const heliusKey = trimStr(env.HELIUS_API_KEY);
  const helius = heliusRpc || (heliusKey ? "https://mainnet.helius-rpc.com/?api-key=" + encodeURIComponent(heliusKey) : "");
  const fallbackUrl = trimStr(env.FALLBACK_RPC_URL) || trimStr(env.KAIRO_PUBLIC_SOLANA_RPC_URL) || DEFAULT_FALLBACK_RPC_URL;
  const endpoints = [];
  if (custom) endpoints.push({ label: "custom_rpc", url: custom });
  else if (helius) endpoints.push({ label: "helius", url: helius });
  if (!endpoints.some((e) => e.url === fallbackUrl)) endpoints.push({ label: fallbackUrl === DEFAULT_FALLBACK_RPC_URL ? "public_rpc" : "fallback_rpc", url: fallbackUrl });
  // WS: HELIUS_WS_URL > HELIUS_RPC_URL de Helius (https → wss) > HELIUS_API_KEY. Solo lectura (accountSubscribe).
  let wsUrl = trimStr(env.HELIUS_WS_URL);
  if (!wsUrl && !custom && heliusRpc && /helius-rpc\.com/i.test(heliusRpc)) wsUrl = heliusRpc.replace(/^http/i, "ws");
  if (!wsUrl && !custom && !heliusRpc && heliusKey) wsUrl = "wss://mainnet.helius-rpc.com/?api-key=" + encodeURIComponent(heliusKey);
  return {
    endpoints,
    wsUrl,
    wsConfigured: Boolean(wsUrl),
    timeoutMs: int(env.KAIRO_RPC_TIMEOUT_MS, 1500),
    heavyTimeoutMs: int(env.KAIRO_RPC_HEAVY_TIMEOUT_MS, 4000),
    // Re-verificación por polling con WS vivo: <= 5000 ms (por debajo de los 10 s de RPC_BLIND_EXIT).
    wsReverifyMs: clampWsReverifyMs(int(env.KAIRO_WS_REVERIFY_MS, WS_REVERIFY_MAX_MS)),
    // Presupuesto RPC por minuto y backoff ante 429.
    budget: {
      maxCallsPerMin: int(env.KAIRO_RPC_MAX_CALLS_PER_MIN, 240),
      reservedHighPerMin: int(env.KAIRO_RPC_RESERVED_HIGH_PER_MIN, 60),
      reservedNormalPerMin: int(env.KAIRO_RPC_RESERVED_NORMAL_PER_MIN, 60),
      retries429: Math.floor(int(env.KAIRO_RPC_429_RETRIES, 2)),
      backoffBaseMs: int(env.KAIRO_RPC_BACKOFF_BASE_MS, 250),
      backoffMaxMs: int(env.KAIRO_RPC_BACKOFF_MAX_MS, 2000),
    },
    wsLabel: wsUrl ? (/helius/i.test(wsUrl) ? "helius_ws@" : "ws@") + hostOf(wsUrl.replace(/^ws/i, "http")) : null,
    secrets: [heliusKey, encodeURIComponent(heliusKey), heliusRpc, custom, helius, trimStr(env.FALLBACK_RPC_URL), wsUrl, trimStr(env.HELIUS_WS_URL)].filter((s) => s.length >= 4),
  };
}

/** Etiqueta pública de un endpoint: "helius@mainnet.helius-rpc.com" (nunca la query ni la ruta, donde viajan las claves). */
export function describeRpcEndpoint(ep) {
  return ep.label + "@" + hostOf(ep.url);
}

/** Quita claves y URLs completas de cualquier texto (deja solo el host). */
export function redactRpcText(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join("[oculto]");
  out = out.replace(/([?&](?:api[-_]?key|apikey|token|key)=)[^&\s"']+/gi, "$1[oculto]");
  out = out.replace(/(?:https?|wss?):\/\/[^\s"']+/gi, (u) => { try { return new URL(u).host; } catch { return "[url]"; } });
  return out;
}

export class RpcError extends Error {
  constructor(message, { method, attempts = [] } = {}) { super(message); this.name = "RpcError"; this.method = method; this.attempts = attempts; }
}

/** Presupuesto de llamadas RPC por minuto (ventana deslizante de 60 s) con prioridades. */
export const RPC_PRIORITIES = Object.freeze(["high", "normal", "low"]);
/**
 * Cliente JSON-RPC mínimo con timeout, 1 reintento contra el respaldo (HTTP 429/5xx, red, timeout o error JSON-RPC)
 * y rpcUsed (etiqueta redactada) en cada respuesta.
 * Control de uso (auditoría de Brian, ronda 2):
 *  · Presupuesto por minuto (ventana deslizante de 60 s, KAIRO_RPC_MAX_CALLS_PER_MIN, 240 por defecto) con prioridades:
 *      high   = monitor de precios/stops de las posiciones en papel → nunca se difiere;
 *      normal = auditoría antiRug y sonda de salud → hasta budget − reservedHighPerMin;
 *      low    = seguimiento de compras sombra (rechazos bloqueados) → hasta budget − reservedHighPerMin − reservedNormalPerMin.
 *    Sin cupo, la llamada NO sale: RpcError { budgetExceeded: true } (el llamador la difiere; no alimenta el circuit breaker).
 *  · HTTP 429: backoff exponencial con jitter (respeta Retry-After, con tope) y reintento en el mismo endpoint antes de caer al respaldo.
 */
export function createSolanaRpc({
  endpoints, timeoutMs = 1500, heavyTimeoutMs = 4000, heavyMethods = ["getBlock"], fetchImpl = globalThis.fetch, secrets = [], now = Date.now,
  maxCallsPerMin = 240, reservedHighPerMin = 60, reservedNormalPerMin = 60, retries429 = 2, backoffBaseMs = 250, backoffMaxMs = 2000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), random = Math.random,
} = {}) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) throw new Error("createSolanaRpc: sin endpoints");
  let id = 0;
  const primary = endpoints[0];
  const fallback = endpoints[endpoints.length - 1];
  const attemptsPlan = [primary, fallback]; // 1 intento + 1 reintento contra el respaldo (si solo hay respaldo, se reintenta en él)
  const stats = { calls: 0, ok: 0, failures: 0, fallbackUsed: 0, lastRpcUsed: null, lastError: null, lastOkMs: null, lastLatencyMs: null, rateLimit429Count: 0, backoffRetries: 0, budgetDeferred: { normal: 0, low: 0 }, lastBackoffMs: null };
  const redact = (t) => redactRpcText(t, secrets);
  const budgetPerMin = Math.max(1, Math.floor(maxCallsPerMin));
  const reserveHigh = Math.max(0, Math.min(budgetPerMin, Math.floor(reservedHighPerMin)));
  const reserveNormal = Math.max(0, Math.min(budgetPerMin - reserveHigh, Math.floor(reservedNormalPerMin)));
  const caps = { high: Infinity, normal: budgetPerMin - reserveHigh, low: budgetPerMin - reserveHigh - reserveNormal };
  const window = []; // marcas de tiempo de cada petición HTTP enviada (últimos 60 s)
  const prune = (t = now()) => { while (window.length && t - window[0] >= 60000) window.shift(); };
  const callsLastMin = () => { prune(); return window.length; };
  const prio = (p) => (RPC_PRIORITIES.includes(p) ? p : "normal");
  /** ¿Hay cupo para n peticiones con esta prioridad? */
  const canSpend = (priority = "normal", n = 1) => { const p = prio(priority); return p === "high" || callsLastMin() + n <= caps[p]; };
  const isHelius = (ep) => /helius/i.test(ep.label) || /helius-rpc\.com/i.test(hostOf(ep.url));
  async function callOne(ep, method, params) {
    const to = heavyMethods.includes(method) ? Math.max(timeoutMs, heavyTimeoutMs) : timeoutMs;
    window.push(now());
    const res = await fetchImpl(ep.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(to),
    });
    if (!res.ok) {
      const ra = res.headers?.get?.("retry-after");
      throw Object.assign(new Error("HTTP " + res.status), { httpStatus: res.status, retryAfter: ra ?? null });
    }
    const j = await res.json();
    if (j?.error) throw Object.assign(new Error(("JSON-RPC " + (j.error.code ?? "") + " " + (j.error.message ?? "")).trim()), { rpcCode: j.error.code });
    return j.result;
  }
  /** Espera ante 429: Retry-After (s o fecha HTTP) con tope backoffMaxMs; si no, base·2^k con jitter (50–100 %). */
  const backoffMs = (attempt, retryAfter) => {
    if (retryAfter !== null && retryAfter !== undefined && String(retryAfter).trim() !== "") {
      const secs = Number(retryAfter);
      const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(String(retryAfter)) - now();
      if (Number.isFinite(ms)) return Math.max(0, Math.min(backoffMaxMs, Math.round(ms)));
    }
    const exp = Math.min(backoffMaxMs, backoffBaseMs * 2 ** attempt);
    return Math.max(1, Math.round(exp * (0.5 + random() * 0.5)));
  };
  /**
   * opts.priority = "high" | "normal" | "low" (presupuesto); opts.primaryOnly = true ⇒ sin respaldo (métodos exclusivos de Helius).
   */
  async function call(method, params = [], opts = {}) {
    const priority = prio(opts.priority);
    if (!canSpend(priority)) {
      if (priority !== "high") stats.budgetDeferred[priority]++;
      throw Object.assign(new RpcError(method + ": presupuesto RPC agotado (" + callsLastMin() + "/" + budgetPerMin + " por minuto, prioridad " + priority + "); se difiere", { method, attempts: [] }), { budgetExceeded: true, priority });
    }
    stats.calls++;
    const attempts = [];
    const plan = opts.primaryOnly ? [primary] : attemptsPlan;
    for (let i = 0; i < plan.length; i++) {
      const ep = plan[i];
      for (let k = 0; ; k++) {
        const t0 = now();
        try {
          const result = await callOne(ep, method, params);
          const rpcUsed = describeRpcEndpoint(ep);
          stats.ok++; stats.lastRpcUsed = rpcUsed; stats.lastOkMs = now(); stats.lastLatencyMs = now() - t0;
          if (i > 0) stats.fallbackUsed++;
          return { result, rpcUsed, fallback: i > 0, attempts, latencyMs: now() - t0 };
        } catch (e) {
          attempts.push({ rpcUsed: describeRpcEndpoint(ep), error: redact(e?.message || e), rpcCode: e?.rpcCode ?? null, httpStatus: e?.httpStatus ?? null });
          if (e?.httpStatus === 429) {
            stats.rateLimit429Count++;
            // Backoff + reintento en el MISMO endpoint (si queda cupo); agotados los reintentos se cae al respaldo.
            if (k < retries429 && canSpend(priority)) {
              const w = backoffMs(k, e.retryAfter);
              stats.backoffRetries++; stats.lastBackoffMs = w;
              await sleep(w);
              continue;
            }
          }
          break;
        }
      }
    }
    stats.failures++;
    const msg = method + ": " + attempts.map((a) => a.rpcUsed + " → " + a.error).join(" | ");
    stats.lastError = msg;
    throw new RpcError(msg, { method, attempts });
  }
  const budget = () => ({
    callsLastMin: callsLastMin(), budgetPerMin, reservedHighPerMin: reserveHigh, reservedNormalPerMin: reserveNormal,
    capNormalPerMin: caps.normal, capLowPerMin: caps.low, rateLimit429Count: stats.rateLimit429Count, backoffRetries: stats.backoffRetries,
    lastBackoffMs: stats.lastBackoffMs, deferredNormal: stats.budgetDeferred.normal, deferredLow: stats.budgetDeferred.low,
  });
  return {
    call, stats, redact, canSpend, budget, callsLastMin,
    primaryIsHelius: isHelius(primary),
    endpoints: endpoints.map(describeRpcEndpoint), primary: describeRpcEndpoint(primary), fallback: describeRpcEndpoint(fallback),
  };
}

/**
 * Circuit breaker del RPC: 3 fallos consecutivos O última lectura válida hace > 6 s ⇒ OPEN (noBuy=true, rpcDegraded=true).
 * Con lecturas sanas pasa a HALF_OPEN y solo vuelve a CLOSED tras 60 s seguidos sanos (un fallo en HALF_OPEN reabre).
 */
export function createRpcCircuitBreaker({ failThreshold = 3, staleMs = 6000, recoveryMs = 60000, now = Date.now } = {}) {
  const createdMs = now();
  const s = { state: "CLOSED", consecutiveFailures: 0, lastOkMs: null, lastFailMs: null, openedAtMs: null, healthySinceMs: null, trips: 0, lastTripReason: null, lastTransitionMs: createdMs };
  const set = (st, t) => { if (s.state !== st) { s.state = st; s.lastTransitionMs = t; } };
  const trip = (reason, t) => {
    if (s.state !== "OPEN") { s.trips++; s.openedAtMs = t; }
    set("OPEN", t); s.healthySinceMs = null; s.lastTripReason = reason;
  };
  const maybeClose = (t) => {
    if (s.state === "HALF_OPEN" && s.healthySinceMs !== null && t - s.healthySinceMs >= recoveryMs && s.lastOkMs !== null && t - s.lastOkMs <= staleMs) {
      set("CLOSED", t); s.healthySinceMs = null; s.openedAtMs = null;
    }
  };
  const snapshot = (t = now()) => ({
    state: s.state,
    noBuy: s.state !== "CLOSED",
    rpcDegraded: s.state !== "CLOSED",
    consecutiveFailures: s.consecutiveFailures,
    lastOkAgeMs: s.lastOkMs === null ? null : Math.max(0, t - s.lastOkMs),
    healthyForMs: s.healthySinceMs === null ? null : Math.max(0, t - s.healthySinceMs),
    trips: s.trips,
    lastTripReason: s.lastTripReason,
    thresholds: { failThreshold, staleMs, recoveryMs },
  });
  return {
    recordSuccess(t = now()) {
      s.consecutiveFailures = 0; s.lastOkMs = t;
      if (s.state === "OPEN") { set("HALF_OPEN", t); s.healthySinceMs = t; }
      maybeClose(t);
      return snapshot(t);
    },
    recordFailure(t = now()) {
      s.consecutiveFailures++; s.lastFailMs = t;
      if (s.consecutiveFailures >= failThreshold) trip("consecutive_failures_" + failThreshold, t);
      else if (s.state === "HALF_OPEN") trip("failure_during_recovery", t);
      return snapshot(t);
    },
    /** Comprueba la antigüedad de la última lectura válida (> staleMs ⇒ OPEN) y la recuperación de 60 s. */
    evaluate(t = now()) {
      const ref = s.lastOkMs ?? createdMs;
      if (s.state !== "OPEN" && t - ref > staleMs) trip("last_valid_reading_gt_" + staleMs + "ms", t);
      maybeClose(t);
      return snapshot(t);
    },
    snapshot,
    get state() { return s.state; },
  };
}

// ── Layouts on-chain (PumpSwap AMM, SPL Token)
/** Pool de PumpSwap: 8 discriminador · bump u8 · index u16 · creator · base_mint · quote_mint · lp_mint · pool_base_token_account · pool_quote_token_account · lp_supply u64 … */
export function parsePumpSwapPool(base64Data) {
  const buf = Buffer.from(String(base64Data ?? ""), "base64");
  if (buf.length < 211) throw new Error("cuenta de pool PumpSwap demasiado corta (" + buf.length + " bytes)");
  const pk = (o) => base58Encode(buf.subarray(o, o + 32));
  return {
    creator: pk(11),
    baseMint: pk(43),
    quoteMint: pk(75),
    lpMint: pk(107),
    poolBaseTokenAccount: pk(139),
    poolQuoteTokenAccount: pk(171),
    // coin_creator (desde la actualización de comisiones del creador): offset 211, tras lp_supply u64. null si no existe o es la cuenta por defecto.
    coinCreator: buf.length >= 243 && pk(211) !== SYSTEM_PROGRAM_ID ? pk(211) : null,
  };
}

/** Cuenta SPL Token: mint(32) · owner(32) · amount u64 LE. */
export function parseTokenAccount(base64Data) {
  const buf = Buffer.from(String(base64Data ?? ""), "base64");
  if (buf.length < 72) throw new Error("cuenta de token demasiado corta (" + buf.length + " bytes)");
  return { mint: base58Encode(buf.subarray(0, 32)), owner: base58Encode(buf.subarray(32, 64)), amount: buf.readBigUInt64LE(64) };
}

/** Mint SPL: supply u64 LE en 36, decimals u8 en 44. */
export function parseMintAccount(base64Data) {
  const buf = Buffer.from(String(base64Data ?? ""), "base64");
  if (buf.length < 45) throw new Error("cuenta mint demasiado corta (" + buf.length + " bytes)");
  return { supply: buf.readBigUInt64LE(36), decimals: buf.readUInt8(44) };
}

const uiAmount = (raw, decimals) => Number(raw) / 10 ** decimals;

/** Precio del pool = solVault / tokenVault (SOL por token, en unidades de UI). */
export function poolPriceFromVaults({ tokenAmountRaw, solAmountRaw, tokenDecimals, solDecimals = 9 }) {
  const poolTokens = uiAmount(tokenAmountRaw, tokenDecimals);
  const poolSol = uiAmount(solAmountRaw, solDecimals);
  if (!(poolTokens > 0) || !(poolSol > 0)) throw new Error("bóvedas vacías: no hay precio de pool");
  return { price: poolSol / poolTokens, poolSol, poolTokens };
}

const B64_CONFIRMED = Object.freeze({ encoding: "base64", commitment: "confirmed" });

/** Resuelve la orientación del pool (cuál bóveda es SOL) y los decimales del token. */
async function resolvePumpSwapMeta(call, poolAddress) {
  const pv = await call("getMultipleAccounts", [[poolAddress], B64_CONFIRMED]);
  const acc = pv?.value?.[0];
  if (!acc) throw new Error("pool " + shortAddress(poolAddress) + " no encontrado on-chain");
  if (acc.owner !== PUMPSWAP_PROGRAM_ID) throw Object.assign(new Error("el pool no pertenece a PumpSwap (owner " + acc.owner + ")"), { notPumpSwap: true });
  const p = parsePumpSwapPool(acc.data?.[0]);
  let mint, tokenVault, solVault;
  if (p.quoteMint === WSOL_MINT) { mint = p.baseMint; tokenVault = p.poolBaseTokenAccount; solVault = p.poolQuoteTokenAccount; }
  else if (p.baseMint === WSOL_MINT) { mint = p.quoteMint; tokenVault = p.poolQuoteTokenAccount; solVault = p.poolBaseTokenAccount; }
  else throw new Error("el pool no cotiza contra WSOL");
  return { poolAddress, mint, tokenVault, solVault, lpMint: p.lpMint, poolCreator: p.creator, coinCreator: p.coinCreator ?? null };
}

/** Re-verificación por polling con WS vivo: 5 s por defecto y NUNCA más de 5 s (por debajo de los 10 s de RPC_BLIND_EXIT). */
export const WS_REVERIFY_MAX_MS = 5000;
export function clampWsReverifyMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return WS_REVERIFY_MAX_MS;
  return Math.max(500, Math.min(WS_REVERIFY_MAX_MS, Math.floor(n)));
}

/** Metadata mínima de un pool PumpSwap para leer su precio por WS sin RPC. */
export function poolMetaOf(m) {
  if (!isPoolMeta(m)) return null;
  return { poolAddress: m.poolAddress ?? null, mint: m.mint, tokenVault: m.tokenVault, solVault: m.solVault, tokenDecimals: m.tokenDecimals, quoteDecimals: 9, lpMint: m.lpMint ?? null };
}
const isPoolMeta = (m) => Boolean(m && typeof m.tokenVault === "string" && typeof m.solVault === "string" && typeof m.mint === "string" && Number.isInteger(m.tokenDecimals));

/**
 * Lector del precio on-chain del pool (cada 2 s desde el vigilador): getMultipleAccounts(tokenVault, solVault, commitment "confirmed").
 * Alimenta el circuit breaker. DexScreener NUNCA se usa aquí.
 * source: "ws" SOLO si ambos saldos vienen de una accountNotification real; la lectura sembrada por HTTP siempre sale "poll"/"fallback".
 * Con WS vivo se re-verifica por polling cada wsVerifyMs (<= 5000 ms).
 * read(pool, { priority }) usa el presupuesto RPC (high = posiciones en papel, low = sombras). Un aplazamiento por presupuesto no
 * alimenta el circuit breaker.
 */
export function createPoolPriceReader({ rpc, breaker = null, now = Date.now, ws = null, wsVerifyMs = WS_REVERIFY_MAX_MS } = {}) {
  const verifyMs = clampWsReverifyMs(wsVerifyMs);
  const lastPoll = new Map();
  const metaCache = new Map();
  const call = async (m, p, priority = "normal") => (await rpc.call(m, p, { priority }));
  async function meta(poolAddress, priority = "normal") {
    if (metaCache.has(poolAddress)) return metaCache.get(poolAddress);
    const out = await resolvePumpSwapMeta(async (m, p) => (await call(m, p, priority)).result, poolAddress);
    const mintAcc = (await call("getMultipleAccounts", [[out.mint], B64_CONFIRMED], priority)).result?.value?.[0];
    if (!mintAcc) throw new Error("mint no encontrado");
    out.tokenDecimals = parseMintAccount(mintAcc.data?.[0]).decimals;
    metaCache.set(poolAddress, out);
    return out;
  }
  /** opts.allowRpc=false: solo se sirve un precio WS real (notificación); si haría falta RPC se lanza budgetDeferred sin llamar al RPC. */
  async function read(poolAddress, opts = {}) {
    const priority = opts.priority ?? "normal";
    const deferred = () => Object.assign(new Error("lectura RPC diferida por presupuesto (prioridad " + priority + "): SHADOW_UNMEASURED"), { budgetDeferred: true, budgetExceeded: true });
    try {
      if (!poolAddress) throw new Error("operación sin poolAddress");
      // Caché fría (p. ej. sombra restaurada tras reinicio) sin RPC permitido: se hidrata con la metadata guardada en la sombra
      // (poolMeta) y se consulta el WS directamente, sin gastar cupo.
      if (opts.allowRpc === false && !metaCache.has(poolAddress) && isPoolMeta(opts.poolMeta)) metaCache.set(poolAddress, { ...opts.poolMeta, poolAddress });
      if (opts.allowRpc === false && !metaCache.has(poolAddress)) throw deferred();
      const m = await meta(poolAddress, priority);
      if (ws?.configured) {
        ws.ensure([m.tokenVault, m.solVault]);
        const wt = ws.get(m.tokenVault), wsol = ws.get(m.solVault);
        const lp = lastPoll.get(poolAddress) ?? 0;
        // Lectura WS: socket conectado + ambas suscripciones confirmadas + AMBOS saldos llegados por accountNotification real
        // (una semilla del polling nunca sale como "ws").
        const viaWs = Boolean(wt && wsol && wt.viaWs === true && wsol.viaWs === true);
        if (opts.allowRpc === false) {
          // Sin RPC (sombra con cupo low agotado): la frescura se mide por la última accountNotification REAL de CADA bóveda
          // (< verifyMs, 5 s), no por el último sondeo RPC (que no se renueva sin cupo).
          const fresh = viaWs && Number.isFinite(wt.updatedMs) && Number.isFinite(wsol.updatedMs) && now() - wt.updatedMs < verifyMs && now() - wsol.updatedMs < verifyMs;
          if (fresh) {
            const px = poolPriceFromVaults({ tokenAmountRaw: wt.amount, solAmountRaw: wsol.amount, tokenDecimals: m.tokenDecimals });
            breaker?.recordSuccess(now());
            return { ...px, source: "ws", rpcUsed: ws.label, tsMs: now(), wsSlot: Math.max(wt.slot ?? 0, wsol.slot ?? 0) || null };
          }
          throw deferred(); // WS vencido o ausente ⇒ SHADOW_UNMEASURED ⇒ RPC_BLIND_EXIT si dura > 10 s
        }
        // Con RPC permitido (posiciones principales): cada verifyMs (<= 5 s) se re-verifica por polling.
        if (viaWs && now() - lp < verifyMs) {
          const px = poolPriceFromVaults({ tokenAmountRaw: wt.amount, solAmountRaw: wsol.amount, tokenDecimals: m.tokenDecimals });
          breaker?.recordSuccess(now());
          return { ...px, source: "ws", rpcUsed: ws.label, tsMs: now(), wsSlot: Math.max(wt.slot ?? 0, wsol.slot ?? 0) || null };
        }
      }
      if (opts.allowRpc === false) throw deferred();
      const r = await call("getMultipleAccounts", [[m.tokenVault, m.solVault], B64_CONFIRMED], priority);
      const [tv, sv] = r.result?.value ?? [];
      if (!tv || !sv) throw new Error("bóvedas del pool no disponibles");
      const tok = parseTokenAccount(tv.data?.[0]);
      const sol = parseTokenAccount(sv.data?.[0]);
      const px = poolPriceFromVaults({ tokenAmountRaw: tok.amount, solAmountRaw: sol.amount, tokenDecimals: m.tokenDecimals });
      breaker?.recordSuccess(now());
      lastPoll.set(poolAddress, now());
      const ctxSlot = Number(r.result?.context?.slot);
      if (ws?.configured) { ws.seed(m.tokenVault, tok.amount, ctxSlot); ws.seed(m.solVault, sol.amount, ctxSlot); }
      return { ...px, source: r.fallback ? "fallback" : "poll", rpcUsed: r.rpcUsed, tsMs: now() };
    } catch (e) {
      if (!e?.budgetExceeded) breaker?.recordFailure(now());
      throw e;
    }
  }
  /** Bóvedas a mantener suscritas por WS (las de las posiciones abiertas). */
  const retainPools = (pools) => { if (!ws?.configured) return; const keep = []; for (const p of pools) { const m = metaCache.get(p); if (m) keep.push(m.tokenVault, m.solVault); } ws.retain(keep); };
  /** Hidrata la caché y suscribe por WS las bóvedas de un pool con metadata conocida, sin llamadas RPC. */
  const primeAndSubscribe = (poolAddress, m) => {
    if (!poolAddress || !isPoolMeta(m)) return false;
    if (!metaCache.has(poolAddress)) metaCache.set(poolAddress, { ...m, poolAddress });
    const mm = metaCache.get(poolAddress);
    if (ws?.configured) ws.ensure([mm.tokenVault, mm.solVault]);
    return true;
  };
  return { read, meta, prime: (poolAddress, m) => metaCache.set(poolAddress, m), primeAndSubscribe, cache: metaCache, retainPools, wsVerifyMs: verifyMs };
}

/**
 * Evaluación PURA y determinista del antiRug sobre los datos auditados (escala 0..1 en porcentajes).
 * Prioridad: cualquier regla de bloqueo con dato real ⇒ BLOCKED; si no, error RPC / latencia > 8 s / dato faltante ⇒ UNVERIFIED; si no, CLEAN.
 * allowBuy solo si capa 1 y capa 2 están CLEAN (fail-closed).
 */
export function evaluateAntiRug(a, { acceleration = null, contract = a?.mint, rules = ANTIRUG_RULES } = {}) {
  const F = ANTIRUG_FLAGS;
  const l1 = [];
  if (!String(contract ?? "").endsWith(rules.pumpSuffix)) l1.push(F.noPump);
  if (Number.isFinite(acceleration) && acceleration >= rules.maxAccelerationExclusive - EPS) l1.push(F.accel);
  const fin = (x) => typeof x === "number" && Number.isFinite(x);
  const blocks = [];
  if (fin(a?.sameSlotAbsorbPct) && a.sameSlotAbsorbPct >= rules.sameSlotAbsorbBlock - EPS) blocks.push(F.absorb);
  if (a?.buyerCosignedCreate === true) blocks.push(F.cosign);
  if (a?.migratorIsOfficial === false) {
    if (fin(a?.sameSlotSolIn) && a.sameSlotSolIn >= rules.unofficialMigratorSolIn - EPS) blocks.push(F.migratorSol);
    if (fin(a?.curveSweepPct) && a.curveSweepPct >= rules.unofficialCurveSweep - EPS) blocks.push(F.migratorSweep);
  }
  if (fin(a?.top1HolderPct) && a.top1HolderPct > rules.top1HolderMax + EPS) blocks.push(F.top1);
  const info = [];
  if (fin(a?.pctSupplyEnPool) && fin(a?.poolSol) && a.pctSupplyEnPool < rules.layer2ForcePctSupply && a.poolSol >= rules.layer2ForcePoolSol - EPS) info.push(F.layer2Forced);
  const unverified = [];
  if (a?.rpcError) unverified.push(F.rpcError);
  if (fin(a?.auditLatencyMs) && a.auditLatencyMs > rules.maxAuditLatencyMs) unverified.push(F.latency);
  const missing = [];
  if (!fin(a?.sameSlotAbsorbPct)) missing.push("sameSlotAbsorbPct");
  if (typeof a?.buyerCosignedCreate !== "boolean") missing.push("buyerCosignedCreate");
  if (typeof a?.migratorIsOfficial !== "boolean") missing.push("migratorIsOfficial");
  if (a?.migratorIsOfficial === false && (!fin(a?.sameSlotSolIn) || (!fin(a?.curveSweepPct) && a?.creatorUnresolved !== true))) missing.push("sameSlotSolIn|curveSweepPct");
  // Fail-closed (ronda 2): sin la tx create/CreateV2 verificada no hay tokenCreatorSigners ⇒ curveSweepPct y co-firma no verificables.
  if (a?.creatorUnresolved === true) unverified.push(F.creatorUnresolved);
  if (!fin(a?.top1HolderPct)) missing.push("top1HolderPct");
  if (missing.length && !a?.rpcError) unverified.push(F.missing);
  const layer1Status = l1.length ? "BLOCKED" : "CLEAN";
  const layer2Status = blocks.length ? "BLOCKED" : unverified.length || missing.length ? "UNVERIFIED" : "CLEAN";
  const flags = [...l1, ...blocks, ...unverified, ...info];
  return {
    layer1Status,
    layer2Status,
    flags,
    blockingFlags: [...l1, ...blocks],
    missing,
    layer2Forced: info.includes(F.layer2Forced),
    allowBuy: layer1Status === "CLEAN" && layer2Status === "CLEAN",
    retryable: layer1Status === "CLEAN" && layer2Status === "UNVERIFIED",
  };
}

const balDelta = (meta, keys, account) => {
  let pre = 0, post = 0, seen = false;
  for (const b of meta?.preTokenBalances || []) if (keys[b.accountIndex] === account) { pre = Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0); seen = true; }
  for (const b of meta?.postTokenBalances || []) if (keys[b.accountIndex] === account) { post = Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0); seen = true; }
  return seen ? post - pre : 0;
};
const keyList = (tx) => (tx?.transaction?.message?.accountKeys ?? tx?.transaction?.accountKeys ?? []).map((k) => (typeof k === "string" ? { pubkey: k, signer: false } : k));

/** Objeto trade.antiRug vacío (todos los campos de Brian, null hasta tener dato real). */
export function emptyAntiRug(poolAddress = null, mint = null) {
  return {
    poolAddress, mint, poolCreateSig: null, poolCreateSlot: null, poolCreateTimeMs: null,
    migratorSigner: null, migratorIsOfficial: null, creatorSigners: [], curveSweepPct: null,
    tokenCreatorSigners: [], tokenCreatorSource: null, tokenCreateSig: null, tokenCreateSlot: null, tokenCreateResolvedVia: null, creatorUnresolved: null, bondingCurve: null, poolCoinCreator: null,
    creatorCurveTokens: null, totalSupply: null, curveSweepSource: null,
    sameSlotBuyers: [], sameSlotIgnoredBuyers: [], sameSlotAbsorbPct: null, sameSlotSolIn: null, buyerCosignedCreate: null, cosignedBy: [],
    poolTokens: null, poolSol: null, pctSupplyEnPool: null, realLiqUsd: null, dsLiqUsd: null, ratioDsReal: null,
    top1HolderPct: null, layer1Status: null, layer2Status: null, flags: [], auditLatencyMs: null, rpcUsed: [], rpcError: null,
  };
}

const rawAmount = (b) => {
  const u = b?.uiTokenAmount;
  if (u?.amount !== undefined && Number.isFinite(Number(u.decimals))) return Number(u.amount) / 10 ** Number(u.decimals);
  return Number(u?.uiAmountString ?? u?.uiAmount ?? 0);
};
/** Cambio neto de fichas del mint por dueño en una transacción ({ owner → delta UI }), incluidas cuentas cerradas en la tx. */
export function mintDeltasByOwner(meta, keys, mint) {
  const byIdx = new Map();
  for (const b of meta?.preTokenBalances || []) if (b.mint === mint) byIdx.set(b.accountIndex, { owner: b.owner, pre: rawAmount(b), post: 0, account: keys[b.accountIndex] });
  for (const b of meta?.postTokenBalances || []) {
    if (b.mint !== mint) continue;
    const e = byIdx.get(b.accountIndex) || { owner: b.owner, pre: 0, post: 0, account: keys[b.accountIndex] };
    e.post = rawAmount(b); e.owner = e.owner || b.owner;
    byIdx.set(b.accountIndex, e);
  }
  const out = new Map();
  for (const e of byIdx.values()) if (e.owner) out.set(e.owner, (out.get(e.owner) || 0) + (e.post - e.pre));
  return { byOwner: out, accounts: [...byIdx.values()] };
}

/** BondingCurve de pump.fun: 8 discriminador · 5 × u64 (reservas y suministro) · complete u8 (48) · creator (49..81). */
export function parseBondingCurveCreator(base64Data) {
  const buf = Buffer.from(String(base64Data ?? ""), "base64");
  if (buf.length < 81) return null;
  const c = base58Encode(buf.subarray(49, 81));
  return c === SYSTEM_PROGRAM_ID ? null : c;
}

/**
 * Bonding curve de pump.fun a partir de la transacción de migración: la cuenta de fichas del mint que la migración vacía (pre > 0, post = 0)
 * y cuyo dueño no es el pool. Solo si el programa de pump.fun aparece en la transacción.
 */
export function findBondingCurveInMigration(tx, { mint, poolAddress }) {
  const keys = keyList(tx).map((k) => k.pubkey);
  if (!keys.includes(PUMPFUN_PROGRAM_ID)) return null;
  const post = new Map((tx?.meta?.postTokenBalances || []).filter((b) => b.mint === mint).map((b) => [b.accountIndex, rawAmount(b)]));
  for (const b of tx?.meta?.preTokenBalances || []) {
    if (b.mint !== mint || !b.owner || b.owner === poolAddress) continue;
    if (rawAmount(b) > 0 && !(post.get(b.accountIndex) > 0)) return { curve: b.owner, curveTokenAccount: keys[b.accountIndex], tokensAtMigration: rawAmount(b) };
  }
  return null;
}

/**
 * Auditoría antiRug on-chain de un pool PumpSwap (fail-closed). Definiciones (documentadas en DEPLOY-RAILWAY-ORACLE.md):
 *  · creación del pool (= migración) = la transacción más antigua del lp_mint del pool (debe tocar el pool); creatorSigners = sus firmantes; migratorSigner = su pagador.
 *  · creación del TOKEN = tx create/CreateV2 de pump.fun del MINT: primero el índice de Helius getTransactionsForAddress(mint, sortOrder "asc");
 *    sin índice, la firma más antigua de la bonding curve (paginando hasta el principio, máx. maxCurveSigPages) o del mint. La tx se verifica
 *    (mint + pump.fun + Create/CreateV2). Sin create verificada ⇒ creatorUnresolved ⇒ CREATOR_UNRESOLVED ⇒ UNVERIFIED (fail-closed).
 *    tokenCreatorSigners = firmantes de esa tx (sin la llave del propio mint). poolCoinCreator = coin_creator del pool PumpSwap.
 *  · curveSweepPct = fichas netas que tokenCreatorSigners compraron a la bonding curve entre la creación del token y la migración ÷ suministro total del mint.
 *  · ventana = transacciones de getBlock en slot..slot+2 que tocan el pool (sin la creación).
 *  · sameSlotAbsorbPct = fichas que salieron de la bóveda en la ventana / fichas depositadas en la creación (0..1).
 *  · sameSlotSolIn = SOL que entró a la bóveda de SOL en la ventana.
 *  · sameSlotBuyers = compradores reales de la ventana (sin cuentas de sistema/comisión ni polvo < dustBuyerPct).
 *  · buyerCosignedCreate = algún comprador o firmante de la ventana es tokenCreatorSigners o poolCoinCreator.
 *  · top1HolderPct = mayor cuenta de getTokenLargestAccounts sin la bóveda del pool / suministro.
 * Todas las llamadas getTransaction/getBlock usan maxSupportedTransactionVersion: 1. Los fallos del RPC alimentan el circuit breaker.
 */
export async function auditPumpSwapPool({ rpc, poolAddress, expectedMint = null, candidate = null, acceleration = null, officialMigrators = DEFAULT_OFFICIAL_MIGRATORS, ignoredBuyers = DEFAULT_IGNORED_BUYERS, rules = ANTIRUG_RULES, now = Date.now, maxSigPages = 3, breaker = null } = {}) {
  const t0 = now();
  const a = emptyAntiRug(poolAddress, expectedMint);
  a.dsLiqUsd = isPosNum(toNum(candidate?.liquidityUsd)) ? toNum(candidate.liquidityUsd) : null;
  const used = new Set();
  let meta = null;
  const deadline = () => { if (now() - t0 > rules.maxAuditLatencyMs) throw new Error("auditoría superó " + rules.maxAuditLatencyMs + " ms"); };
  const benign = (e) => e?.attempts?.length && e.attempts.every((x) => [-32007, -32009].includes(x.rpcCode));
  const call = async (m, p, opts = {}) => {
    deadline();
    let r;
    try { r = await rpc.call(m, p, { priority: "normal", ...opts }); }
    catch (e) { if (!benign(e) && !e?.budgetExceeded) breaker?.recordFailure?.(now()); throw e; } // el RPC caído durante la auditoría también abre el breaker
    breaker?.recordSuccess?.(now());
    used.add(r.rpcUsed);
    return r.result;
  };
  // Llamada opcional (índice de Helius, dato informativo): su fallo NO alimenta el breaker ni tumba la auditoría.
  const softCall = async (m, p, opts = {}) => {
    deadline();
    const r = await rpc.call(m, p, { priority: "normal", ...opts });
    used.add(r.rpcUsed);
    return r.result;
  };
  const TX = { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" };
  try {
    meta = await resolvePumpSwapMeta(call, poolAddress);
    if (expectedMint && expectedMint !== meta.mint) throw new Error("mint del pool (" + meta.mint + ") distinto del candidato");
    a.mint = meta.mint;
    a.poolCoinCreator = meta.coinCreator ?? null;
    const vv = await call("getMultipleAccounts", [[meta.tokenVault, meta.solVault, meta.mint], B64_CONFIRMED]);
    const [tv, sv, mv] = vv?.value ?? [];
    if (!tv || !sv || !mv) throw new Error("bóvedas o mint no disponibles");
    const mint = parseMintAccount(mv.data?.[0]);
    meta.tokenDecimals = mint.decimals;
    const px = poolPriceFromVaults({ tokenAmountRaw: parseTokenAccount(tv.data?.[0]).amount, solAmountRaw: parseTokenAccount(sv.data?.[0]).amount, tokenDecimals: mint.decimals });
    meta.price = px.price;
    const supplyUi = uiAmount(mint.supply, mint.decimals);
    a.totalSupply = round(supplyUi, 6);
    a.poolTokens = round(px.poolTokens, 6);
    a.poolSol = round(px.poolSol, 9);
    a.pctSupplyEnPool = supplyUi > 0 ? round(px.poolTokens / supplyUi, 6) : null;
    const pUsd = toNum(candidate?.priceUsd), pNat = toNum(candidate?.priceNative);
    if (isPosNum(pUsd) && isPosNum(pNat)) {
      const solUsd = pUsd / pNat;
      a.solUsd = round(solUsd, 6);
      a.realLiqUsd = round(2 * px.poolSol * solUsd, 2);
      if (a.dsLiqUsd !== null && a.realLiqUsd > 0) a.ratioDsReal = round(a.dsLiqUsd / a.realLiqUsd, 4);
    }
    // Creación del pool: la firma más antigua del lp_mint.
    let before, oldest = null;
    for (let page = 0; page < maxSigPages; page++) {
      const sigs = await call("getSignaturesForAddress", [meta.lpMint, { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}) }]);
      if (!Array.isArray(sigs) || sigs.length === 0) break;
      oldest = sigs[sigs.length - 1];
      if (sigs.length < 1000) { before = null; break; }
      before = oldest.signature;
      if (page === maxSigPages - 1) throw new Error("historial del lp_mint > " + maxSigPages * 1000 + " firmas");
    }
    if (!oldest) throw new Error("no se encontró la transacción de creación del pool");
    const tx = await call("getTransaction", [oldest.signature, TX]);
    const ck = keyList(tx);
    const ckeys = ck.map((k) => k.pubkey);
    if (!ckeys.includes(poolAddress)) throw new Error("la transacción más antigua del lp_mint no toca el pool");
    a.poolCreateSig = oldest.signature;
    a.poolCreateSlot = Number(tx.slot ?? oldest.slot);
    a.poolCreateTimeMs = Number.isFinite(Number(tx.blockTime ?? oldest.blockTime)) ? Number(tx.blockTime ?? oldest.blockTime) * 1000 : null;
    a.creatorSigners = ck.filter((k) => k.signer).map((k) => k.pubkey);
    a.migratorSigner = a.creatorSigners[0] ?? null;
    a.migratorIsOfficial = a.migratorSigner ? officialMigrators.includes(a.migratorSigner) : null;
    const initialTokens = balDelta(tx.meta, ckeys, meta.tokenVault);
    if (!(initialTokens > 0)) throw new Error("no se pudo leer el depósito inicial de fichas en la creación");

    // Creación del TOKEN (create/CreateV2 de pump.fun) → tokenCreatorSigners. Resolución robusta (ronda 2 de Brian):
    //  1) índice de Helius getTransactionsForAddress(mint, sortOrder "asc", limit 1, solo exitosas): 1 llamada aunque la curva tenga
    //     decenas de miles de operaciones; 2) si no hay índice, paginar la bonding curve (o el mint) hasta el principio.
    //  La tx candidata se VERIFICA (toca el mint, participa pump.fun e instrucción Create/CreateV2). Sin create verificada ⇒
    //  CREATOR_UNRESOLVED ⇒ layer2Status UNVERIFIED (fail-closed). BondingCurve.creator ya NO sustituye al firmante real.
    const bc = findBondingCurveInMigration(tx, { mint: meta.mint, poolAddress });
    a.bondingCurve = bc?.curve ?? null;
    const createIxOf = (t) => ((t?.meta?.logMessages || []).map((l) => /Instruction: (CreateV2|Create)\b/.exec(l)?.[1]).find(Boolean)) ?? null;
    const isVerifiedCreate = (t) => {
      if (!t || t.meta?.err) return false;
      const ks = keyList(t).map((k) => k.pubkey);
      return ks.includes(meta.mint) && ks.includes(PUMPFUN_PROGRAM_ID) && Boolean(createIxOf(t));
    };
    let tokenCreate = null, ctx = null, cKeys = [];
    const attemptsLog = [];
    if (rpc?.primaryIsHelius === true) {
      try {
        const idx = await softCall("getTransactionsForAddress", [meta.mint, { transactionDetails: "signatures", sortOrder: "asc", limit: 1, filters: { status: "succeeded" } }], { primaryOnly: true });
        const first = idx?.data?.[0];
        if (first?.signature) {
          const t = first.signature === a.poolCreateSig ? tx : await call("getTransaction", [first.signature, TX]);
          if (isVerifiedCreate(t)) { tokenCreate = { signature: first.signature, slot: first.slot }; ctx = t; a.tokenCreateResolvedVia = "helius_getTransactionsForAddress_asc"; }
          else attemptsLog.push("helius_index_first_tx_not_create");
        } else attemptsLog.push("helius_index_empty");
      } catch (e) {
        if (e?.budgetExceeded) throw e;
        attemptsLog.push("helius_index_unavailable");
      }
    }
    if (!tokenCreate) {
      const addr = bc ? bc.curve : meta.mint;
      const pages = bc ? rules.maxCurveSigPages : rules.maxMintSigPages;
      let bef = bc ? a.poolCreateSig : undefined, oldestSig = null, reachedStart = false;
      for (let page = 0; page < pages; page++) {
        const sigs = await call("getSignaturesForAddress", [addr, { limit: 1000, commitment: "confirmed", ...(bef ? { before: bef } : {}) }]);
        if (!Array.isArray(sigs) || sigs.length === 0) { reachedStart = true; break; }
        oldestSig = sigs[sigs.length - 1];
        if (sigs.length < 1000) { reachedStart = true; break; }
        bef = oldestSig.signature;
      }
      if (!reachedStart) attemptsLog.push((bc ? "curve" : "mint") + "_history_gt_" + pages * 1000 + "_sigs");
      else if (!oldestSig && bc) attemptsLog.push("curve_no_signatures_before_migration"); // la tx de migración NUNCA sustituye al create ⇒ CREATOR_UNRESOLVED
      else if (oldestSig) {
        if (bc && oldestSig.signature === a.poolCreateSig) attemptsLog.push("oldest_curve_signature_is_migration"); // tampoco sustituye ⇒ CREATOR_UNRESOLVED
        else {
          const t = await call("getTransaction", [oldestSig.signature, TX]);
          if (isVerifiedCreate(t)) { tokenCreate = oldestSig; ctx = t; a.tokenCreateResolvedVia = (bc ? "curve" : "mint") + "_signatures_paginated"; }
          else attemptsLog.push("oldest_" + (bc ? "curve" : "mint") + "_tx_not_create");
        }
      }
    }
    if (tokenCreate && ctx) {
      const cks = keyList(ctx);
      cKeys = cks.map((k) => k.pubkey);
      a.tokenCreateSig = tokenCreate.signature;
      a.tokenCreateSlot = Number(ctx.slot ?? tokenCreate.slot);
      a.tokenCreateIx = createIxOf(ctx);
      a.tokenCreatorSigners = cks.filter((k) => k.signer && k.pubkey !== meta.mint).map((k) => k.pubkey);
      a.tokenCreatorSource = "create_tx_signers";
      a.creatorUnresolved = false;
    } else {
      ctx = null;
      a.creatorUnresolved = true;
      a.tokenCreatorSigners = [];
      a.tokenCreatorSource = "unresolved";
      a.tokenCreateResolveAttempts = attemptsLog;
      // Solo informativo (NO se usa como firmante): creator de la cuenta de la bonding curve.
      if (bc) {
        try {
          const cv = (await softCall("getMultipleAccounts", [[bc.curve], B64_CONFIRMED]))?.value?.[0];
          a.bondingCurveAccountCreator = cv && cv.owner === PUMPFUN_PROGRAM_ID ? parseBondingCurveCreator(cv.data?.[0]) : null;
        } catch (e) { if (e?.budgetExceeded) throw e; a.bondingCurveAccountCreator = null; }
      }
    }
    const tokenCreators = new Set(a.tokenCreatorSigners);

    // curveSweepPct: fichas netas que tokenCreatorSigners compraron a la bonding curve entre creación y migración ÷ suministro total.
    const sweepTask = (async () => {
    if (a.creatorUnresolved) {
      a.creatorCurveTokens = null;
      a.curveSweepSource = "creator_unresolved";
    } else if (bc && tokenCreators.size) {
      const accounts = new Set();
      if (ctx) for (const e of mintDeltasByOwner(ctx.meta, cKeys, meta.mint).accounts) if (tokenCreators.has(e.owner) && e.account) accounts.add(e.account);
      const owned = await Promise.all([...tokenCreators].map((o) => call("getTokenAccountsByOwner", [o, { mint: meta.mint }, { encoding: "jsonParsed", commitment: "confirmed" }])));
      for (const r of owned) for (const v of r?.value ?? []) if (v?.pubkey) accounts.add(v.pubkey);
      const sigSet = new Map();
      const indexedTxs = [];
      // Índice de Helius: las tx completas de cada cuenta del creador en [creación, migración] en 1 llamada (en vez de 1 getTransaction por tx).
      const legacyAccounts = [];
      await Promise.all([...accounts].map(async (acct) => {
        if (rpc?.primaryIsHelius === true && a.tokenCreateSlot !== null) {
          try {
            const r = await softCall("getTransactionsForAddress", [acct, { transactionDetails: "full", sortOrder: "asc", limit: 100, encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed", filters: { slot: { gte: a.tokenCreateSlot, lte: a.poolCreateSlot }, status: "succeeded" } }], { primaryOnly: true });
            const data = Array.isArray(r?.data) ? r.data : null;
            if (data && data.length < 100) { indexedTxs.push(...data); return; }
          } catch (e) { if (e?.budgetExceeded) throw e; }
        }
        legacyAccounts.push(acct);
      }));
      await Promise.all(legacyAccounts.map(async (acct) => {
        let bef2;
        for (let page = 0; page < 3; page++) {
          const sigs = await call("getSignaturesForAddress", [acct, { limit: 1000, commitment: "confirmed", ...(a.tokenCreateSig ? { until: a.tokenCreateSig } : {}), ...(bef2 ? { before: bef2 } : {}) }]);
          if (!Array.isArray(sigs) || !sigs.length) break;
          const lo = a.tokenCreateSlot ?? 0;
          for (const s of sigs) if (!s.err && s.signature !== a.tokenCreateSig && Number(s.slot) >= lo && Number(s.slot) <= a.poolCreateSlot) sigSet.set(s.signature, s);
          if (sigs.length < 1000 || Number(sigs[sigs.length - 1].slot) < lo) break;
          bef2 = sigs[sigs.length - 1].signature;
        }
      }));
      const nCreatorTxs = sigSet.size + new Set(indexedTxs.map((t) => t?.transaction?.signatures?.[0])).size;
      if (nCreatorTxs > rules.maxCreatorTxs) throw new Error("demasiadas transacciones del creador antes de la migración (" + nCreatorTxs + ")");
      a.creatorTxsSource = indexedTxs.length && !legacyAccounts.length ? "helius_getTransactionsForAddress_full" : legacyAccounts.length && !indexedTxs.length ? "signatures_plus_getTransaction" : "mixed";
      const txs = ctx ? [ctx, ...indexedTxs] : [...indexedTxs];
      const haveSig = new Set(txs.map((t) => t?.transaction?.signatures?.[0]).filter(Boolean));
      const list = [...sigSet.keys()].filter((sg) => sg !== a.poolCreateSig && !haveSig.has(sg));
      for (let i = 0; i < list.length; i += 5) txs.push(...(await Promise.all(list.slice(i, i + 5).map((sg) => call("getTransaction", [sg, TX])))));
      let net = 0;
      const seen = new Set();
      for (const t of txs) {
        const sig = t?.transaction?.signatures?.[0] ?? null;
        if (!t || t.meta?.err || (sig && seen.has(sig))) continue;
        if (sig) seen.add(sig);
        const keys = keyList(t).map((k) => k.pubkey);
        if (!keys.includes(bc.curve)) continue; // solo operaciones contra la bonding curve
        for (const [owner, d] of mintDeltasByOwner(t.meta, keys, meta.mint).byOwner) if (tokenCreators.has(owner)) net += d;
      }
      a.creatorCurveTokens = round(Math.max(0, net), 6);
      a.curveSweepSource = "bonding_curve_creator_buys";
    } else {
      a.creatorCurveTokens = 0;
      a.curveSweepSource = bc ? "no_token_creators" : "no_bonding_curve_in_migration";
    }
    a.curveSweepPct = a.creatorUnresolved ? null : supplyUi > 0 ? round(Math.min(1, a.creatorCurveTokens / supplyUi), 6) : null;
    })();
    const blocksTask = Promise.all(Array.from({ length: rules.sameSlotWindow + 1 }, (_, i) => a.poolCreateSlot + i).map(async (s) => {
      try {
        return await call("getBlock", [s, { encoding: "jsonParsed", transactionDetails: "accounts", maxSupportedTransactionVersion: 1, rewards: false, commitment: "confirmed" }]);
      } catch (e) {
        if (benign(e)) return null; // slot saltado / sin bloque: ventana vacía
        throw e;
      }
    }));
    const largestTask = call("getTokenLargestAccounts", [meta.mint, { commitment: "confirmed" }]);
    const [, blocks, la] = await Promise.all([sweepTask, blocksTask, largestTask]);

    // Ventana slot..slot+2 (getBlock, detalle "accounts").
    const buyers = new Map();
    // Con el creador sin resolver se compara también contra BondingCurve.creator: un match es evidencia real (bloquea); su ausencia NO limpia.
    const creators = new Set([...tokenCreators, ...(a.poolCoinCreator ? [a.poolCoinCreator] : []), ...(a.creatorUnresolved && a.bondingCurveAccountCreator ? [a.bondingCurveAccountCreator] : [])]);
    const ignored = new Set(ignoredBuyers);
    const cosignedBy = new Set();
    let absorbed = 0, solIn = 0;
    for (const blk of blocks) {
      for (const t of blk?.transactions ?? []) {
        if (t?.meta?.err) continue;
        const ks = keyList(t);
        const keys = ks.map((k) => k.pubkey);
        if (!keys.includes(poolAddress)) continue;
        const sig = t.transaction?.signatures?.[0];
        if (sig === a.poolCreateSig) continue;
        const vaultDelta = balDelta(t.meta, keys, meta.tokenVault);
        if (!(vaultDelta < 0)) continue; // solo compras (salen fichas de la bóveda)
        absorbed += -vaultDelta;
        solIn += Math.max(0, balDelta(t.meta, keys, meta.solVault));
        for (const x of ks) if (x.signer && creators.has(x.pubkey)) cosignedBy.add(x.pubkey);
        for (const b of t.meta?.postTokenBalances || []) {
          if (b.mint !== meta.mint || !b.owner || b.owner === poolAddress) continue;
          const d = balDelta(t.meta, keys, keys[b.accountIndex]);
          if (d > 0) {
            buyers.set(b.owner, (buyers.get(b.owner) || 0) + d);
            if (creators.has(b.owner)) cosignedBy.add(b.owner);
          }
        }
      }
    }
    const dust = initialTokens * rules.dustBuyerPct;
    a.sameSlotBuyers = [...buyers.entries()].filter(([o, v]) => !ignored.has(o) && v >= dust).map(([o]) => o);
    a.sameSlotIgnoredBuyers = [...buyers.entries()].filter(([o, v]) => ignored.has(o) || v < dust).map(([o]) => o);
    a.sameSlotBuyerTokens = Object.fromEntries([...buyers.entries()].map(([o, v]) => [o, round(v, 6)]));
    a.sameSlotAbsorbPct = round(Math.min(1, absorbed / initialTokens), 6);
    a.sameSlotSolIn = round(solIn, 9);
    a.cosignedBy = [...cosignedBy];
    a.buyerCosignedCreate = cosignedBy.size > 0;
    // Concentración: mayor tenedor sin la bóveda del pool.
    const top = (la?.value ?? []).filter((x) => x.address !== meta.tokenVault).map((x) => Number(x.uiAmountString ?? x.uiAmount ?? 0)).sort((x, y) => y - x)[0] ?? 0;
    a.top1HolderPct = supplyUi > 0 ? round(top / supplyUi, 6) : null;
  } catch (e) {
    a.rpcError = rpc?.redact ? rpc.redact(e?.message || e) : redactRpcText(e?.message || e);
    if (e?.notPumpSwap) a.poolNotPumpSwap = true;
  }
  a.auditLatencyMs = now() - t0;
  a.rpcUsed = [...used];
  const evaluation = evaluateAntiRug(a, { acceleration, contract: a.mint ?? candidate?.contract, rules });
  a.layer1Status = evaluation.layer1Status;
  a.layer2Status = evaluation.layer2Status;
  a.flags = evaluation.flags;
  return { antiRug: a, evaluation, meta };
}

// ───────────────────────────── Puerta de entrada on-chain (ronda 2: prefiltro de liquidez y ventana nocturna en sombra) ─────────────────────────────
export const NIGHT_WINDOW_REASON = "NIGHT_WINDOW";
export const NO_BUY_WINDOW_REASON = "NO_BUY_WINDOW_18_TO_06_BOGOTA";
export const RPC_BUDGET_REASON = "RPC_BUDGET_DEFERRED";
/**
 * Antes de la auditoría antiRug: qué razones de evaluateEntry NO descartan al candidato.
 *  · LIQUIDITY_BELOW_100K_REAL calculada con el prefiltro de DexScreener (no on-chain) ⇒ se audita igual y decide realLiqUsd on-chain.
 *  · NO_BUY_WINDOW (18:00–06:00 COT) ⇒ se audita igual; si queda limpio se abre como compra SOMBRA "NIGHT_WINDOW" (fuera del P&L).
 * Cualquier otra razón ⇒ rechazo inmediato (con seguimiento en rejects.jsonl).
 */
export function prefilterGate(ev) {
  const reasons = ev?.reasons ?? [];
  const liqSource = ev?.metrics?.executionControl?.realLiqSource ?? null;
  const deferrable = (r) => r === NO_BUY_WINDOW_REASON || (r === LIQUIDITY_REASON && liqSource !== "onchain_pool");
  const hard = reasons.filter((r) => !deferrable(r));
  const nightWindow = reasons.includes(NO_BUY_WINDOW_REASON);
  const liquidityPrefilterFailed = reasons.includes(LIQUIDITY_REASON) && liqSource !== "onchain_pool";
  if (hard.length) return { audit: false, rejectReasons: reasons, nightWindow, liquidityPrefilterFailed };
  return { audit: true, rejectReasons: [], nightWindow, liquidityPrefilterFailed };
}
/**
 * Después de la auditoría: decisión pura.
 *  retry        = antiRug UNVERIFIED (fail-closed, reintentable)
 *  block_shadow = antiRug BLOCKED ⇒ rechazo + compra sombra con sus flags (también de noche)
 *  reject       = liquidez real on-chain < piso ⇒ rechazo en rejects.jsonl con seguimiento +15m/+24h
 *  night_shadow = limpio pero en la ventana nocturna ⇒ compra SOMBRA shadow:true reason "NIGHT_WINDOW"
 *  buy          = limpio, liquidez real OK y de día ⇒ compra en papel normal
 */
export function decideAfterAudit({ gate, evaluation, antiRug, entrySizeUsd = RULES.entrySizeUsd, rules = RULES }) {
  if (!evaluation?.allowBuy) {
    if (evaluation?.retryable) return { action: "retry", reasons: [REJECT_REASONS.unverified], flags: antiRug?.flags ?? [] };
    return { action: "block_shadow", reasons: [REJECT_REASONS.blocked, ...(gate?.nightWindow ? [NO_BUY_WINDOW_REASON] : [])], flags: evaluation?.blockingFlags ?? [], shadowReason: "ANTIRUG_BLOCKED" };
  }
  const liq = checkLiquidity(antiRug?.realLiqUsd, entrySizeUsd, rules);
  if (!liq.ok) return { action: "reject", reasons: [liq.reason, ...(gate?.nightWindow ? [NO_BUY_WINDOW_REASON] : [])], flags: [], liq, retryable: antiRug?.realLiqUsd == null };
  if (gate?.nightWindow) return { action: "night_shadow", reasons: [NO_BUY_WINDOW_REASON], flags: [NIGHT_WINDOW_REASON], liq, shadowReason: NIGHT_WINDOW_REASON };
  return { action: "buy", reasons: [], flags: antiRug?.flags ?? [], liq };
}
/** Compra sombra (fuera del libro / P&L principal) con el mismo seguimiento que una real (ticks, WS, stop −8 % on-chain, salida). */
export function buildShadowTrade(cand, ev, { price, poolSol = null, priceUsd = null, flags = [], reason, antiRug = null, nowMs = Date.now(), sizeUsd = RULES.entrySizeUsd, rules = RULES } = {}) {
  const sh = createTrade(cand, ev, { nowMs, sizeUsd, rules });
  sh.id = "shadow-" + sh.id;
  sh.shadow = true;
  sh.reason = reason;
  sh.shadowReason = reason;
  sh.flags = flags;
  sh.antiRug = antiRug;
  applyPoolEntryPrice(sh, { price, poolSol, nowMs, priceUsd });
  return sh;
}

/** Auditor con caché por poolAddress (solo resultados verificados; UNVERIFIED se reintenta en el siguiente ciclo). */
export function createAntiRugAuditor({ rpc, officialMigrators = DEFAULT_OFFICIAL_MIGRATORS, ignoredBuyers = DEFAULT_IGNORED_BUYERS, rules = ANTIRUG_RULES, ttlMs = 10 * 60 * 1000, now = Date.now, audit = auditPumpSwapPool, breaker = null } = {}) {
  const cache = new Map();
  return {
    cache,
    async audit(candidate, { acceleration = null } = {}) {
      const pool = candidate?.poolAddress;
      const hit = cache.get(pool);
      if (hit && now() - hit.atMs < ttlMs) {
        const antiRug = structuredClone(hit.antiRug);
        const evaluation = evaluateAntiRug(antiRug, { acceleration, contract: antiRug.mint ?? candidate?.contract, rules });
        Object.assign(antiRug, { layer1Status: evaluation.layer1Status, layer2Status: evaluation.layer2Status, flags: evaluation.flags });
        return { antiRug, evaluation, meta: hit.meta, cached: true };
      }
      const res = await audit({ rpc, poolAddress: pool, expectedMint: candidate?.contract ?? null, candidate, acceleration, officialMigrators, ignoredBuyers, rules, now, breaker });
      if (res.evaluation.layer2Status !== "UNVERIFIED") cache.set(pool, { atMs: now(), antiRug: structuredClone(res.antiRug), meta: res.meta });
      for (const [k, v] of cache) if (now() - v.atMs >= ttlMs) cache.delete(k);
      return { ...res, cached: false };
    },
  };
}


// ───────────────────────────── ticks.jsonl: escritor con estado recuperable + detector de atasco (tickStall) ─────────────────────────────
/** Última línea JSON válida de un .jsonl (lee solo la cola del archivo). */
export function readLastJsonlLine(file, tailBytes = 64 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    if (!size) return null;
    const len = Math.min(size, tailBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch {} }
    return null;
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
/** Cuenta líneas de un archivo sin cargarlo entero en memoria. */
export function countFileLines(file) {
  let fd, n = 0;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(1 << 16);
    let r;
    while ((r = fs.readSync(fd, buf, 0, buf.length, null)) > 0) for (let i = 0; i < r; i++) if (buf[i] === 10) n++;
    return n;
  } catch { return 0; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

/**
 * Escritor de ticks.jsonl (append-only, rotación por tamaño). Al crearse recupera lastTickAt y el total de líneas del archivo
 * existente (sobrevive reinicios: el volumen conserva ticks.jsonl).
 */
export function createTickLog({ ticksFile, maxBytes = 50 * 1024 * 1024, log, now = Date.now } = {}) {
  const last = readLastJsonlLine(ticksFile);
  const st = {
    lastTickAtMs: Number.isFinite(Number(last?.tsMs)) ? Number(last.tsMs) : null,
    lastTickTradeId: last?.tradeId ?? null,
    ticksInFile: countFileLines(ticksFile),
    ticksWritten: 0,
    restoredFromFile: Boolean(last),
  };
  const byTrade = new Map();
  return {
    write(tick) {
      try {
        rotateLogIfNeeded(ticksFile, maxBytes, 3);
        if (!fs.existsSync(ticksFile)) st.ticksInFile = 0;
        appendJsonl(ticksFile, tick);
        st.ticksWritten++; st.ticksInFile++;
        const ts = Number.isFinite(Number(tick?.tsMs)) ? Number(tick.tsMs) : now();
        st.lastTickAtMs = ts; st.lastTickTradeId = tick?.tradeId ?? null;
        if (tick?.tradeId) byTrade.set(tick.tradeId, ts);
        return true;
      } catch (e) { log?.error?.("No se pudo escribir tick: " + e.message); return false; }
    },
    lastTickFor(tradeId) { return byTrade.get(tradeId) ?? null; },
    forget(tradeId) { byTrade.delete(tradeId); },
    state() { return { ...st, lastTickAt: st.lastTickAtMs !== null ? toBogotaISO(st.lastTickAtMs) : null }; },
  };
}

/**
 * Salud de ticks: openPositions { paper, shadow, total } y tickStall = hay posiciones abiertas y alguna lleva > stallMs sin tick
 * (referencia por posición = su último tick, o el último tick global / su apertura / el arranque del proceso, lo más reciente).
 */
export function computeTickHealth({ paper = [], shadow = [], tickLog = null, lastTickAtMs = null, nowMs = Date.now(), stallMs = 6000, startedAtMs = 0 } = {}) {
  const lastGlobal = tickLog ? tickLog.state().lastTickAtMs : lastTickAtMs;
  const all = [...paper.map((t) => ({ t, shadow: false })), ...shadow.map((t) => ({ t, shadow: true }))];
  const stalled = [];
  let maxAgeMs = 0;
  for (const { t } of all) {
    const own = tickLog?.lastTickFor?.(t.id) ?? null;
    const ref = Math.max(own ?? (Number.isFinite(lastGlobal) ? lastGlobal : -Infinity), Number(t.entryTimeMs) || 0, Number(startedAtMs) || 0);
    const age = nowMs - ref;
    maxAgeMs = Math.max(maxAgeMs, age);
    if (age > stallMs) stalled.push(t.id);
  }
  const openPositions = { paper: paper.length, shadow: shadow.length, total: all.length };
  return {
    lastTickAt: Number.isFinite(lastGlobal) ? toBogotaISO(lastGlobal) : null,
    lastTickAtMs: Number.isFinite(lastGlobal) ? lastGlobal : null,
    openPositions,
    tickStall: all.length > 0 && stalled.length > 0,
    tickStallMs: stallMs,
    tickStalledTradeIds: stalled,
    tickMaxAgeMs: all.length ? maxAgeMs : null,
  };
}

/** Avisa (log + Telegram) cuando tickStall pasa a true, y repite como mucho cada cooldownMs mientras siga atascado. */
export function createTickStallAlerter({ log, notify = null, now = Date.now, cooldownMs = 5 * 60 * 1000 } = {}) {
  let stalled = false, lastAlertMs = null, alerts = 0;
  return {
    check(h) {
      const t = now();
      if (h.tickStall) {
        if (!stalled || lastAlertMs === null || t - lastAlertMs >= cooldownMs) {
          const msg = "TICK_STALL: " + h.openPositions.total + " posiciones abiertas (papel " + h.openPositions.paper + ", sombra " + h.openPositions.shadow + ") sin tick en > " + h.tickStallMs + " ms · lastTickAt " + (h.lastTickAt ?? "nunca") + " · " + h.tickStalledTradeIds.join(",");
          log?.warn?.(msg);
          alerts++; lastAlertMs = t;
          if (notify) { try { void Promise.resolve(notify("⚠️ KAIRO " + msg)).catch(() => {}); } catch {} }
        }
        stalled = true;
      } else {
        if (stalled) log?.info?.("TICK_STALL resuelto: ticks de nuevo al día · lastTickAt " + (h.lastTickAt ?? "nunca"));
        stalled = false;
      }
      return { stalled, alerts, lastAlertMs };
    },
    get alerts() { return alerts; },
  };
}

// ───────────────────────────── WebSocket (accountSubscribe a las bóvedas) — Node 22: WebSocket nativo, cero dependencias ─────────────────────────────
/**
 * Cliente WS de Solana: accountSubscribe (base64, confirmed) a solVault/tokenVault de cada posición abierta. Guarda el último saldo
 * de cada bóveda. El polling cada 2 s sigue siendo el respaldo: si el WS no está conectado o una bóveda no tiene suscripción
 * confirmada + valor, el lector usa getMultipleAccounts (source "poll"/"fallback").
 */
export function createVaultWsClient({ url, WebSocketImpl = globalThis.WebSocket, log, now = Date.now, reconnectMs = 3000, label = null, redact = (t) => String(t) } = {}) {
  const subs = new Map(); // account → { reqId, subId, amount, slot, updatedMs, viaWs }
  const pending = new Map(); // reqId → account
  const bySubId = new Map();
  const st = { connected: false, opens: 0, closes: 0, messages: 0, notifications: 0, lastMessageAtMs: null, lastError: null };
  let ws = null, reqId = 0, closedByUser = false, timer = null;
  const wsLabel = label || (url ? "ws@" + hostOf(String(url).replace(/^ws/, "http")) : null);
  const sendSub = (acct) => {
    const s = subs.get(acct);
    if (!ws || !st.connected || !s) return;
    const id = ++reqId;
    s.reqId = id; s.subId = null;
    pending.set(id, acct);
    try { ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "accountSubscribe", params: [acct, { encoding: "base64", commitment: "confirmed" }] })); }
    catch (e) { st.lastError = redact(e?.message || e); }
  };
  const connect = () => {
    if (!url || typeof WebSocketImpl !== "function" || closedByUser) return;
    try { ws = new WebSocketImpl(url); } catch (e) { st.lastError = redact(e?.message || e); schedule(); return; }
    ws.onopen = () => { st.connected = true; st.opens++; for (const acct of subs.keys()) sendSub(acct); log?.info?.("WS conectado (" + wsLabel + "), " + subs.size + " bóvedas"); };
    ws.onmessage = (ev) => {
      st.messages++; st.lastMessageAtMs = now();
      let m; try { m = JSON.parse(typeof ev?.data === "string" ? ev.data : String(ev?.data)); } catch { return; }
      if (m && m.id !== undefined && pending.has(m.id)) {
        const acct = pending.get(m.id); pending.delete(m.id);
        const s = subs.get(acct);
        if (s && typeof m.result === "number") { s.subId = m.result; bySubId.set(m.result, acct); }
        else if (m.error) st.lastError = redact(JSON.stringify(m.error));
        return;
      }
      if (m?.method === "accountNotification") {
        const acct = bySubId.get(m.params?.subscription);
        const s = acct ? subs.get(acct) : null;
        const v = m.params?.result?.value;
        if (!s || !v?.data?.[0]) return;
        try {
          const nslot = m.params.result.context?.slot ?? null;
          if (nslot !== null && s.slot !== null && nslot < s.slot && !s.viaWs) return; // notificación más vieja que el polling
          s.amount = parseTokenAccount(v.data[0]).amount; s.slot = nslot; s.updatedMs = now(); s.viaWs = true;
          st.notifications++;
        } catch (e) { st.lastError = redact(e?.message || e); }
      }
    };
    ws.onerror = (e) => { st.lastError = redact(e?.message || e?.error?.message || "error WS"); };
    ws.onclose = () => {
      const was = st.connected;
      st.connected = false; st.closes++;
      for (const s of subs.values()) { s.subId = null; s.viaWs = false; }
      bySubId.clear(); pending.clear();
      if (was) log?.warn?.("WS desconectado (" + wsLabel + "): el polling cada 2 s sigue como respaldo; reconexión en " + reconnectMs + " ms");
      schedule();
    };
  };
  const schedule = () => { if (closedByUser || timer) return; timer = setTimeout(() => { timer = null; connect(); }, reconnectMs); timer.unref?.(); };
  return {
    configured: Boolean(url && typeof WebSocketImpl === "function"),
    label: wsLabel,
    /** Asegura suscripción a estas cuentas (abre el socket la primera vez). */
    ensure(accounts) {
      if (!url || typeof WebSocketImpl !== "function") return;
      for (const a of accounts) if (!subs.has(a)) { subs.set(a, { reqId: null, subId: null, amount: null, slot: null, updatedMs: null, viaWs: false }); sendSub(a); }
      if (!ws && !timer) connect();
    },
    /**
     * Semilla desde el polling HTTP: NUNCA cuenta como lectura WS (viaWs=false). Si el polling es igual o más nuevo (slot) que la
     * última notificación, la reemplaza; una notificación posterior vuelve a marcar viaWs=true.
     */
    seed(account, amount, slot = null) {
      const s = subs.get(account);
      if (!s) return;
      const sl = Number.isFinite(Number(slot)) && Number(slot) > 0 ? Number(slot) : null;
      if (s.amount === null || !s.viaWs || (sl !== null && (s.slot === null || sl >= s.slot))) { s.amount = amount; s.updatedMs = now(); s.viaWs = false; if (sl !== null) s.slot = sl; }
    },
    /** Valor vivo: socket conectado + suscripción confirmada + saldo conocido. */
    get(account) { const s = subs.get(account); return st.connected && s && s.subId !== null && s.amount !== null ? { amount: s.amount, slot: s.slot, updatedMs: s.updatedMs, viaWs: s.viaWs } : null; },
    /** Se queda solo con estas cuentas (accountUnsubscribe del resto). */
    retain(accounts) {
      const keep = new Set(accounts);
      for (const [a, s] of subs) if (!keep.has(a)) {
        if (s.subId !== null && ws && st.connected) { try { ws.send(JSON.stringify({ jsonrpc: "2.0", id: ++reqId, method: "accountUnsubscribe", params: [s.subId] })); } catch {} }
        if (s.subId !== null) bySubId.delete(s.subId);
        subs.delete(a);
      }
    },
    status() { return { configured: Boolean(url), url: wsLabel, connected: st.connected, subscriptions: [...subs.values()].filter((s) => s.subId !== null).length, tracked: subs.size, opens: st.opens, closes: st.closes, messages: st.messages, notifications: st.notifications, lastMessageAt: st.lastMessageAtMs ? toBogotaISO(st.lastMessageAtMs) : null, lastError: st.lastError }; },
    close() { closedByUser = true; if (timer) clearTimeout(timer); timer = null; try { ws?.close(); } catch {} },
    _subs: subs,
  };
}

// ───────────────────────────── Persistencia: rejects.jsonl, ticks.jsonl y shadow-tracker.json ─────────────────────────────
/** Añade una línea JSON (append-only) creando la carpeta si hace falta. */
export function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + "\n");
}

/** Crea (sin truncar) los archivos JSONL del volumen para que existan desde el arranque. */
export function ensureDataFiles(files) {
  for (const f of files) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.closeSync(fs.openSync(f, "a"));
  }
}

/** Tick del vigilador con los campos de Brian: { tradeId, tsMs, price, poolSol, source: "ws"|"poll"|"fallback", stale }. */
export const SHADOW_UNMEASURED = "SHADOW_UNMEASURED";

export function buildTick(trade, reading, { tsMs = Date.now(), error = null } = {}) {
  if (reading && isPosNum(toNum(reading.price))) {
    return { tradeId: trade.id, tsMs, price: reading.price, poolSol: reading.poolSol ?? null, source: reading.source ?? "poll", stale: false, shadow: trade.shadow === true, rpcUsed: reading.rpcUsed ?? null };
  }
  return { tradeId: trade.id, tsMs, price: isPosNum(trade.lastPrice) ? trade.lastPrice : null, poolSol: trade.lastPoolSol ?? null, source: "poll", stale: true, shadow: trade.shadow === true, error: error ?? "no_price" };
}

const emptyShadowState = () => ({ version: 1, updatedAtMs: null, rejectsCount: 0, followups: [], shadows: [], shadowedPools: {}, dedup: {}, flagStats: {} });
const emptyFlagStat = () => ({ rejects: 0, shadowOpened: 0, shadowClosed: 0, shadowWins: 0, shadowLosses: 0, shadowPnlUsdTotal: 0, shadowPnlPctSum: 0, followup15mCount: 0, followup15mReturnSum: 0, followup24hCount: 0, followup24hReturnSum: 0 });

/** Resumen por bandera: P&L sombra positivo = costo de oportunidad de la bandera; negativo = pérdida evitada. */
export function summarizeFlagStats(flagStats) {
  const out = {};
  for (const [flag, s] of Object.entries(flagStats || {})) {
    out[flag] = {
      rejects: s.rejects,
      shadowOpened: s.shadowOpened,
      shadowClosed: s.shadowClosed,
      shadowWins: s.shadowWins,
      shadowLosses: s.shadowLosses,
      shadowPnlUsdTotal: round(s.shadowPnlUsdTotal, 4),
      shadowPnlPctAvg: s.shadowClosed ? round(s.shadowPnlPctSum / s.shadowClosed, 4) : null,
      avgReturn15mPct: s.followup15mCount ? round(s.followup15mReturnSum / s.followup15mCount, 4) : null,
      avgReturn24hPct: s.followup24hCount ? round(s.followup24hReturnSum / s.followup24hCount, 4) : null,
      followup15mCount: s.followup15mCount,
      followup24hCount: s.followup24hCount,
      interpretation: s.shadowClosed ? (s.shadowPnlUsdTotal > 0 ? "opportunity_cost" : "loss_avoided") : null,
    };
  }
  return out;
}

/**
 * Registro de rechazados + seguimiento a +15 min y +24 h + compras sombra (fuera del libro principal).
 * rejects.jsonl = eventos append-only (REJECT, FOLLOWUP, SHADOW_OPEN, SHADOW_CLOSE). shadow-tracker.json = estado durable (sobrevive reinicios).
 */
export function createRejectsStore({ rejectsFile, shadowFile, now = Date.now, followup15mMs = 15 * 60 * 1000, followup24hMs = 24 * 60 * 60 * 1000, dedupMs = 24 * 60 * 60 * 1000, maxPending = 5000, maxClosedShadows = 500, autoSave = true, log } = {}) {
  let st = emptyShadowState();
  try {
    const raw = JSON.parse(fs.readFileSync(shadowFile, "utf8"));
    if (raw && Array.isArray(raw.followups) && Array.isArray(raw.shadows)) st = { ...emptyShadowState(), ...raw };
  } catch (e) {
    if (e.code !== "ENOENT") {
      try { fs.copyFileSync(shadowFile, shadowFile + ".corrupt-" + Date.now()); } catch {}
      log?.error?.("shadow-tracker ilegible (" + e.message + "); se arranca vacío.");
    }
  }
  let dirty = false;
  const save = () => { st.updatedAtMs = now(); writeJsonAtomic(shadowFile, st); dirty = false; };
  // autoSave=false (worker): rechazos/seguimientos marcan "sucio" y se escriben una vez por ciclo con flush() (evita reescribir el archivo por cada rechazo).
  const touch = () => { if (autoSave) save(); else dirty = true; };
  const fstat = (flag) => (st.flagStats[flag] ??= emptyFlagStat());
  const flagsOf = (r) => [...new Set([...(r.reasons || []), ...(r.flags || [])])];
  let dropped = 0;
  const api = {
    get state() { return st; },
    save,
    flush() { if (dirty) save(); return !dirty; },
    /** Registra un rechazo (deduplicado por pool+motivos durante 24 h). Devuelve el registro o null si era duplicado. */
    recordReject(rec) {
      const t = now();
      const reasons = Array.isArray(rec.reasons) && rec.reasons.length ? rec.reasons : [rec.reason ?? "UNKNOWN"];
      const key = (rec.poolAddress ?? rec.contract ?? "?") + "|" + reasons.join(",");
      for (const [k, v] of Object.entries(st.dedup)) if (t - v >= dedupMs) delete st.dedup[k];
      if (st.dedup[key] && t - st.dedup[key] < dedupMs) return null;
      st.dedup[key] = t;
      const id = t + "-" + String(rec.poolAddress ?? rec.contract ?? "x").slice(0, 8) + "-" + (st.rejectsCount + 1);
      const refPrice = isPosNum(toNum(rec.alertPrice)) ? toNum(rec.alertPrice) : isPosNum(toNum(rec.priceUsd)) ? toNum(rec.priceUsd) : null;
      const line = {
        type: "REJECT", id, tsMs: t, ts: toBogotaISO(t), reason: reasons[0], reasons, flags: rec.flags ?? [], retryable: rec.retryable === true,
        contract: rec.contract ?? null, symbol: rec.symbol ?? null, chainId: rec.chainId ?? null, poolAddress: rec.poolAddress ?? null,
        refPrice, values: rec.values ?? {}, antiRug: rec.antiRug ?? null,
        followup15mDueMs: refPrice ? t + followup15mMs : null, followup24hDueMs: refPrice ? t + followup24hMs : null,
      };
      appendJsonl(rejectsFile, line);
      st.rejectsCount++;
      for (const f of flagsOf({ reasons, flags: line.flags })) fstat(f).rejects++;
      if (refPrice && rec.contract) {
        if (st.followups.length >= maxPending) { dropped++; }
        else st.followups.push({ id, contract: rec.contract, chainId: rec.chainId ?? null, poolAddress: rec.poolAddress ?? null, symbol: rec.symbol ?? null, reasons, flags: line.flags, refPrice, createdMs: t, due15mMs: t + followup15mMs, due24hMs: t + followup24hMs, followup15m: null, followup24h: null });
      }
      touch();
      return line;
    },
    dueFollowups(t = now(), limit = 90) {
      const out = [];
      for (const f of st.followups) {
        if (!f.followup15m && t >= f.due15mMs) out.push({ f, horizon: "15m" });
        else if (f.followup15m && !f.followup24h && t >= f.due24hMs) out.push({ f, horizon: "24h" });
        if (out.length >= limit) break;
      }
      return out;
    },
    applyFollowup(id, horizon, price, { source = "dexscreener_followup", error = null } = {}) {
      const t = now();
      const f = st.followups.find((x) => x.id === id);
      if (!f) return null;
      const p = toNum(price);
      const returnPct = isPosNum(p) && isPosNum(f.refPrice) ? round((p / f.refPrice - 1) * 100, 4) : null;
      const res = { tsMs: t, price: isPosNum(p) ? p : null, returnPct, source, error };
      if (horizon === "15m") f.followup15m = res; else f.followup24h = res;
      appendJsonl(rejectsFile, { type: "FOLLOWUP", rejectId: id, horizon, tsMs: t, ts: toBogotaISO(t), contract: f.contract, poolAddress: f.poolAddress, refPrice: f.refPrice, ...res, reasons: f.reasons, flags: f.flags });
      if (returnPct !== null) for (const fl of flagsOf(f)) {
        const s = fstat(fl);
        if (horizon === "15m") { s.followup15mCount++; s.followup15mReturnSum += returnPct; } else { s.followup24hCount++; s.followup24hReturnSum += returnPct; }
      }
      if (f.followup15m && f.followup24h) st.followups = st.followups.filter((x) => x.id !== id);
      touch();
      return res;
    },
    hasShadowForPool(pool) { return Boolean(st.shadowedPools[pool]); },
    openShadows() { return st.shadows.filter((s) => s.status === "open"); },
    addShadow(trade) {
      st.shadows.push(trade);
      st.shadowedPools[trade.poolAddress] = trade.entryTimeMs;
      for (const f of trade.flags || []) fstat(f).shadowOpened++;
      appendJsonl(rejectsFile, { type: "SHADOW_OPEN", tsMs: now(), ts: toBogotaISO(now()), tradeId: trade.id, shadow: true, contract: trade.contract, poolAddress: trade.poolAddress, entryPrice: trade.entryPrice, priceUnit: trade.priceUnit ?? null, flags: trade.flags ?? [] });
      save();
    },
    onShadowClosed(trade) {
      for (const f of trade.flags || []) {
        const s = fstat(f);
        s.shadowClosed++;
        if (trade.resultUsd > 0) s.shadowWins++; else s.shadowLosses++;
        s.shadowPnlUsdTotal += trade.resultUsd || 0;
        s.shadowPnlPctSum += trade.resultPct || 0;
      }
      appendJsonl(rejectsFile, { type: "SHADOW_CLOSE", tsMs: now(), ts: toBogotaISO(now()), tradeId: trade.id, shadow: true, contract: trade.contract, poolAddress: trade.poolAddress, exitReason: trade.exitReason, exitPrice: trade.exitPrice, resultPct: trade.resultPct, resultUsd: trade.resultUsd, mfePct: trade.mfePct, maePct: trade.maePct, flags: trade.flags ?? [] });
      const closed = st.shadows.filter((s) => s.status === "closed");
      if (closed.length > maxClosedShadows) {
        const drop = new Set(closed.slice(0, closed.length - maxClosedShadows).map((s) => s.id));
        st.shadows = st.shadows.filter((s) => !drop.has(s.id));
      }
      save();
    },
    summary() {
      return {
        rejectsCount: st.rejectsCount,
        shadowOpenCount: st.shadows.filter((s) => s.status === "open").length,
        shadowClosedCount: st.shadows.filter((s) => s.status === "closed").length,
        pendingFollowups: st.followups.reduce((n, f) => n + (f.followup15m ? 0 : 1) + (f.followup24h ? 0 : 1), 0),
        followupsDroppedOverCap: dropped,
        flagStats: summarizeFlagStats(st.flagStats),
      };
    },
  };
  return api;
}

/** Fija el precio de entrada al precio on-chain del pool (SOL por token) para que el stop −8 % se mida contra el pool. */
export function applyPoolEntryPrice(trade, { price, poolSol = null, nowMs = Date.now(), priceUsd = null } = {}) {
  if (!isPosNum(price)) throw new Error("precio de pool inválido");
  Object.assign(trade, {
    priceUnit: "SOL_PER_TOKEN",
    entryPriceSource: "pumpswap_pool_solVault_div_tokenVault",
    entryPriceUsdDexscreener: isPosNum(toNum(priceUsd)) ? toNum(priceUsd) : null,
    entryPrice: price, peakPrice: price, prevTickPrice: price, lastPrice: price, maxPrice: price, minPrice: price,
    entryPoolSol: poolSol, lastPoolSol: poolSol, lastValidPriceMs: nowMs, lastPriceSource: "poll",
  });
  return trade;
}

// ───────────────────────────── Configuración ─────────────────────────────
function resolvePath(p) {
  return path.isAbsolute(p) ? p : path.resolve(SCRIPT_DIR, p);
}

export function getConfig(env = process.env) {
  const dataDir = resolvePath(env.KAIRO_DATA_DIR || "data");
  const int = (v, d) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    dataDir,
    logFile: env.KAIRO_LOG_FILE ? resolvePath(env.KAIRO_LOG_FILE) : path.join(dataDir, "kairo.log"),
    bookFile: env.KAIRO_BOOK_FILE ? resolvePath(env.KAIRO_BOOK_FILE) : path.join(dataDir, "trades.json"),
    heartbeatFile: path.join(dataDir, "heartbeat.json"),
    pidFile: path.join(dataDir, "kairo.pid"),
    scanIntervalMs: int(env.KAIRO_SCAN_INTERVAL_MS, 15000),
    exitPollMs: int(env.KAIRO_EXIT_POLL_MS, 2000),
    // Puerto de /health: KAIRO_HEALTH_PORT > PORT (Railway/Fly.io) > KAIRO_PORT (compatibilidad) > 3098. 0 = desactivado.
    port: int(env.KAIRO_HEALTH_PORT, int(env.PORT, int(env.KAIRO_PORT, 3098))),
    healthHost: (env.KAIRO_HEALTH_HOST || "").trim() || "127.0.0.1",
    entrySizeUsd: int(env.KAIRO_ENTRY_SIZE_USD, RULES.entrySizeUsd),
    chains: (env.KAIRO_CHAINS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    blockedLaunchers: (env.KAIRO_BLOCKED_LAUNCHERS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    maxOpen: int(env.KAIRO_MAX_OPEN, 0), // 0 = sin límite
    alertTtlMs: int(env.KAIRO_ALERT_TTL_MS, 30 * 60 * 1000),
    universeTtlMs: int(env.KAIRO_UNIVERSE_TTL_MS, 2 * 60 * 60 * 1000),
    maxUniverse: int(env.KAIRO_MAX_UNIVERSE, 300),
    httpTimeoutMs: int(env.KAIRO_HTTP_TIMEOUT_MS, 8000),
    priceTimeoutMs: int(env.KAIRO_PRICE_TIMEOUT_MS, 1500),
    geckoTimeoutMs: int(env.KAIRO_GECKO_TIMEOUT_MS, 1500),
    sellersWindowMs: int(env.KAIRO_SELLERS_WINDOW_MS, 60000),
    restartBaseMs: int(env.KAIRO_RESTART_BASE_MS, 1000),
    restartMaxMs: int(env.KAIRO_RESTART_MAX_MS, 30000),
    heartbeatMs: int(env.KAIRO_HEARTBEAT_MS, 5000),
    // Rotación integrada: KAIRO_LOG_MAX_BYTES (o KAIRO_MAX_LOG_BYTES por compatibilidad), defecto 10 MB; guarda 5 rotados.
    maxLogBytes: int(env.KAIRO_LOG_MAX_BYTES, int(env.KAIRO_MAX_LOG_BYTES, 10 * 1024 * 1024)),
    maxLogFiles: Math.max(0, Math.floor(int(env.KAIRO_LOG_MAX_FILES, 5))),
    solanaRpcUrl: (env.KAIRO_SOLANA_RPC_URL || "").trim(),   // opcional: suministro total, firmante del migrador, mismo slot
    rpcTimeoutMs: int(env.KAIRO_RPC_TIMEOUT_MS, 4000),
    rpcMaxPages: Math.max(1, Math.floor(int(env.KAIRO_RPC_MAX_PAGES, 5))),
    // Capa on-chain de Brian
    rejectsFile: env.KAIRO_REJECTS_FILE ? resolvePath(env.KAIRO_REJECTS_FILE) : path.join(dataDir, "rejects.jsonl"),
    ticksFile: env.KAIRO_TICKS_FILE ? resolvePath(env.KAIRO_TICKS_FILE) : path.join(dataDir, "ticks.jsonl"),
    shadowFile: env.KAIRO_SHADOW_FILE ? resolvePath(env.KAIRO_SHADOW_FILE) : path.join(dataDir, "shadow-tracker.json"),
    ticksMaxBytes: int(env.KAIRO_TICKS_MAX_BYTES, 50 * 1024 * 1024),
    rpc: rpcConfigFromEnv(env),
    officialMigrators: (env.KAIRO_OFFICIAL_MIGRATORS || "").split(",").map((s) => s.trim()).filter(Boolean).length
      ? (env.KAIRO_OFFICIAL_MIGRATORS || "").split(",").map((s) => s.trim()).filter(Boolean)
      : [...DEFAULT_OFFICIAL_MIGRATORS],
    blindExitMs: int(env.KAIRO_BLIND_EXIT_MS, 10000),
    blindMaxWaitMs: int(env.KAIRO_BLIND_MAX_WAIT_MS, 30000),
    tickStallMs: int(env.KAIRO_TICK_STALL_MS, 6000),
    tickStallAlertCooldownMs: int(env.KAIRO_TICK_STALL_ALERT_COOLDOWN_MS, 5 * 60 * 1000),
    ignoredBuyers: [...new Set([...DEFAULT_IGNORED_BUYERS, ...(env.KAIRO_IGNORED_BUYERS || "").split(",").map((s) => s.trim()).filter(Boolean)])],
    cbFailThreshold: Math.max(1, Math.floor(int(env.KAIRO_RPC_CB_FAIL_THRESHOLD, 3))),
    cbStaleMs: int(env.KAIRO_RPC_CB_STALE_MS, 6000),
    cbRecoveryMs: int(env.KAIRO_RPC_CB_RECOVERY_MS, 60000),
    followupPollMs: int(env.KAIRO_FOLLOWUP_POLL_MS, 60000),
    // Bases de API (descubrimiento/alertas y seguimiento; NUNCA precio de stop). Sobrescribibles solo para pruebas.
    dexscreenerApi: (env.KAIRO_DEXSCREENER_API || "https://api.dexscreener.com").replace(/\/+$/, ""),
    geckoApi: (env.KAIRO_GECKO_API || "https://api.geckoterminal.com").replace(/\/+$/, ""),
    mode: resolveMode(env).mode,
    offline: env.KAIRO_OFFLINE === "1",
    testCrashOnce: env.KAIRO_TEST_CRASH_ONCE === "1",
    rules: rulesFromEnv(env),
    telegram: telegramConfig(env),
  };
}

// ───────────────────────────── Telegram (alertas de compra/cierre) ─────────────────────────────
const TELEGRAM_API = "https://api.telegram.org";

/** Lee token y chat ID SOLO del entorno, recortados. El chat ID se conserva como STRING (p. ej. "-100…"). */
export function telegramConfig(env = process.env) {
  const token = String(env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const chatId = String(env.TELEGRAM_CHAT_ID ?? "").trim();
  const t = Number(env.KAIRO_TELEGRAM_TIMEOUT_MS);
  return {
    token,
    chatId,
    configured: Boolean(token && chatId),
    timeoutMs: Number.isFinite(t) && t > 0 ? t : 5000,
    // Solo para pruebas de integración (servidor simulado); en producción siempre https://api.telegram.org.
    ...(String(env.KAIRO_TELEGRAM_API_BASE ?? "").trim() ? { apiBase: String(env.KAIRO_TELEGRAM_API_BASE).trim() } : {}),
  };
}

export const TELEGRAM_DISABLED_NOTICE = "Telegram alerts disabled: missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID";

/** Quita el token de cualquier texto antes de registrarlo (la URL de la API lo contiene). */
export function redactSecrets(text, ...secrets) {
  let out = String(text ?? "");
  for (const sec of secrets) if (sec) out = out.split(sec).join("[oculto]");
  return out.replace(/bot\d{5,}:[A-Za-z0-9_-]+/g, "bot[oculto]");
}

const fmtPrice = (p) => {
  const n = toNum(p);
  if (!Number.isFinite(n)) return "?";
  if (n === 0) return "0";
  const a = Math.abs(n);
  if (a >= 1) return n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return n.toPrecision(6).replace(/0+$/, "").replace(/\.$/, "");
};
const fmtUsd = (n) => {
  const v = toNum(n);
  if (!Number.isFinite(v)) return "?";
  return `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
};
const signed = (n, d = 2, prefix = "", suffix = "") => {
  const v = toNum(n);
  if (!Number.isFinite(v)) return "?";
  const r = round(v, d);
  return `${r > 0 ? "+" : r < 0 ? "-" : ""}${prefix}${Math.abs(r).toFixed(d)}${suffix}`;
};
export function shortAddress(addr) {
  const a = String(addr ?? "");
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}
const modeBadge = (trade) => `[${String(trade?.mode || "paper").toUpperCase()}]`;

export function formatBuyAlert(trade) {
  const ratio = toNum(trade.buyRatio);
  const flow = Number.isFinite(ratio)
    ? `${Math.round(ratio * 100)} % compras (${trade.m5Buys ?? "?"} compras / ${trade.m5Sells ?? "?"} ventas en 5m)`
    : "sin datos";
  const lines = [
    `🟢 ${modeBadge(trade)} COMPRA ${trade.symbol ?? "?"} (${shortAddress(trade.contract)})`,
    `Entrada: ${fmtPrice(trade.entryPrice)} USD`,
    `Tamaño: ${fmtUsd(trade.sizeUsd)}`,
    `Liquidez: ${fmtUsd(trade.entryLiquidityUsd)} · Aceleración: ${trade.acceleration ?? "?"}×`,
    `Flujo comprador: ${flow}`,
  ];
  const l2 = trade.layer2Verification;
  if (l2?.triggered === true) {
    const slotChk = l2.checks?.sameSlotBuyer;
    const same = slotChk?.detected === true ? `sí (${slotChk.buyers.length})` : slotChk?.detected === false ? "no" : "sin dato";
    lines.push(`🔎 Capa 2: verificación pendiente — suministro en pool ${l2.supplyPctObserved}% ≥ ${l2.thresholdPct}% (NO bloquea la entrada) · migrador: ${l2.checks?.migratorSigner?.signer ? shortAddress(l2.checks.migratorSigner.signer) : "sin dato"} · mismo slot: ${same}`);
  }
  lines.push(`Hora: ${trade.entryTime ?? ""}`.trim());
  return lines.join("\n");
}

export function formatCloseAlert(trade) {
  const heldMin = isPosNum(trade.exitTimeMs) && isPosNum(trade.entryTimeMs) ? Math.round((trade.exitTimeMs - trade.entryTimeMs) / 60000) : null;
  const lines = [
    `🔴 ${modeBadge(trade)} CIERRE ${trade.symbol ?? "?"} (${shortAddress(trade.contract)})`,
    `Entrada: ${fmtPrice(trade.entryPrice)} USD → Salida: ${fmtPrice(trade.exitPrice)} USD`,
    `Resultado: ${signed(trade.resultUsd, 2, "$")} (${signed(trade.resultPct, 2, "", " %")})`,
    `Motivo del cierre: ${trade.exitReason ?? "?"}`,
  ];
  if (heldMin !== null) lines.push(`Duración: ${heldMin} min`);
  if (Number.isFinite(toNum(trade.mfePct))) lines.push(`MFE ${signed(trade.mfePct, 2, "", " %")} · MAE ${signed(trade.maePct, 2, "", " %")}`);
  return lines.join("\n");
}

/**
 * Notificador de Telegram. `fetchImpl` es inyectable para pruebas.
 * send() NUNCA lanza ni rechaza: devuelve { ok, skipped?, error? }. Timeout corto (5 s).
 */
export function createTelegramNotifier({ token = "", chatId = "", fetchImpl = globalThis.fetch, timeoutMs = 5000, log, apiBase = TELEGRAM_API } = {}) {
  token = String(token ?? "").trim();
  chatId = String(chatId ?? "").trim(); // string: conserva el "-" de supergrupos/canales
  const configured = Boolean(token && chatId);
  const post = async (text) => {
    try {
      const res = await fetchImpl(`${apiBase}/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      let body = null;
      try { body = await res.json(); } catch {}
      if (!res.ok || body?.ok === false) {
        const err = redactSecrets(`HTTP ${res.status}${body?.description ? ": " + body.description : ""}`, token);
        log?.warn?.(`Telegram: no se pudo enviar la alerta (${err})`);
        return { ok: false, error: err };
      }
      return { ok: true };
    } catch (e) {
      const err = redactSecrets(e?.name === "TimeoutError" ? `timeout ${timeoutMs} ms` : (e?.message || e), token);
      log?.warn?.(`Telegram: no se pudo enviar la alerta (${err})`);
      return { ok: false, error: err };
    }
  };
  const send = (text) => (configured ? post(text) : Promise.resolve({ ok: false, skipped: true }));
  return {
    configured,
    send,
    notifyBuy: (trade) => send(formatBuyAlert(trade)),
    notifyClose: (trade) => send(formatCloseAlert(trade)),
  };
}

/** Extrae chats únicos de la respuesta de getUpdates. */
export function extractChatsFromUpdates(updates) {
  const out = new Map();
  for (const u of Array.isArray(updates) ? updates : []) {
    for (const key of ["message", "edited_message", "channel_post", "edited_channel_post", "my_chat_member", "chat_member"]) {
      const chat = u?.[key]?.chat;
      if (!chat || chat.id === undefined || chat.id === null) continue;
      const id = String(chat.id);
      if (out.has(id)) continue;
      const name = chat.username ? `@${chat.username}` : [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.title || "";
      out.set(id, { id, type: chat.type ?? "", name });
    }
  }
  return [...out.values()];
}

async function runTelegramChatId() {
  const tg = telegramConfig(process.env);
  if (!tg.token) {
    console.log("Falta TELEGRAM_BOT_TOKEN en el entorno.");
    console.log("Ejecuta:  TELEGRAM_BOT_TOKEN=<token del bot> node kairo.js --telegram-chat-id");
    console.log("(o pon TELEGRAM_BOT_TOKEN=... en el archivo .env junto a kairo.js)");
    process.exitCode = 1;
    return;
  }
  let data;
  try {
    const res = await fetch(`${TELEGRAM_API}/bot${tg.token}/getUpdates`, { signal: AbortSignal.timeout(10000), headers: { accept: "application/json" } });
    data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      console.log(`Telegram respondió con error (HTTP ${res.status})${data?.description ? ": " + redactSecrets(data.description, tg.token) : ""}.`);
      if (res.status === 401 || res.status === 404) console.log("Revisa que TELEGRAM_BOT_TOKEN sea correcto.");
      if (res.status === 409) console.log("El bot tiene un webhook activo; getUpdates no funciona mientras exista.");
      process.exitCode = 1;
      return;
    }
  } catch (e) {
    console.log(`No se pudo consultar Telegram: ${redactSecrets(e?.message || e, tg.token)}`);
    process.exitCode = 1;
    return;
  }
  const chats = extractChatsFromUpdates(data.result);
  if (!chats.length) {
    console.log("No hay mensajes recientes para este bot.");
    console.log("1) Abre Telegram, busca tu bot y envíale un mensaje (por ejemplo /start o hola).");
    console.log("   Si quieres alertas en un grupo: añade el bot al grupo y escribe algo allí.");
    console.log("2) Vuelve a ejecutar:  node kairo.js --telegram-chat-id");
    console.log("Nota: Telegram solo guarda los updates pendientes ~24 h.");
    process.exitCode = 1;
    return;
  }
  console.log("Chats que han escrito al bot:");
  for (const c of chats) console.log(`  TELEGRAM_CHAT_ID=${c.id}   tipo=${c.type || "?"}   ${c.name}`);
  console.log("Copia el TELEGRAM_CHAT_ID que corresponda (los supergrupos/canales empiezan por -100) en tu entorno o .env y reinicia KAIRO.");
}

// ───────────────────────────── Modo de operación ─────────────────────────────
/**
 * KAIRO solo opera en PAPEL. KAIRO_MODE vacío o "paper" → paper.
 * "live"/"real" se rechaza siempre: esta versión no tiene ejecución on-chain (no firma ni envía órdenes),
 * así que nunca debe aparentar que opera con dinero real. Cualquier otro valor también se rechaza.
 */
export function resolveMode(env = process.env) {
  const raw = String(env.KAIRO_MODE ?? "").trim().toLowerCase();
  if (raw === "" || raw === "paper") return { ok: true, mode: "paper" };
  if (raw === "live" || raw === "real") {
    return { ok: false, mode: raw, error: `KAIRO_MODE=${raw} rechazado: esta versión de kairo.js no implementa ejecución real (no firma ni envía órdenes on-chain). KAIRO sigue siendo solo papel; usa KAIRO_MODE=paper.` };
  }
  return { ok: false, mode: raw, error: `KAIRO_MODE="${raw}" no reconocido. Usa KAIRO_MODE=paper (valor por defecto).` };
}

function enforceModeOrExit() {
  const m = resolveMode(process.env);
  if (!m.ok) {
    console.error(`KAIRO: ${m.error}`);
    process.exit(2);
  }
}

// ───────────────────────────── Logging a archivo ─────────────────────────────
/**
 * Rotación integrada (sin dependencias): si kairo.log supera maxBytes, desplaza
 * kairo.log.(n-1) → kairo.log.n … kairo.log.1 → kairo.log.2, kairo.log → kairo.log.1,
 * y borra lo que pase de maxFiles rotados. maxFiles = 0 → simplemente se descarta el log lleno.
 * Devuelve true si rotó.
 */
export function rotateLogIfNeeded(logFile, maxBytes, maxFiles = 5) {
  const st = fs.statSync(logFile, { throwIfNoEntry: false });
  if (!st || !(maxBytes > 0) || st.size <= maxBytes) return false;
  const keep = Math.max(0, Math.floor(maxFiles));
  if (keep === 0) { fs.rmSync(logFile, { force: true }); return true; }
  fs.rmSync(`${logFile}.${keep}`, { force: true });
  for (let i = keep - 1; i >= 1; i--) {
    try { fs.renameSync(`${logFile}.${i}`, `${logFile}.${i + 1}`); } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  try { fs.renameSync(logFile, `${logFile}.1`); } catch (e) { if (e.code !== "ENOENT") throw e; }
  return true;
}

export function createLogger(cfg, role) {
  fs.mkdirSync(path.dirname(cfg.logFile), { recursive: true });
  const write = (level, msg, data) => {
    const line = `${toBogotaISO(Date.now())} [${level}] [${role} ${process.pid}] ${msg}${data !== undefined ? " " + JSON.stringify(data) : ""}\n`;
    try { rotateLogIfNeeded(cfg.logFile, cfg.maxLogBytes, cfg.maxLogFiles ?? 5); } catch {}
    try { fs.appendFileSync(cfg.logFile, line); } catch {}
    try { process.stdout.write(line); } catch {}
  };
  return {
    info: (m, d) => write("INFO", m, d),
    warn: (m, d) => write("WARN", m, d),
    error: (m, d) => write("ERROR", m, d),
  };
}
process.stdout.on?.("error", () => {});
process.stderr.on?.("error", () => {});

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function isAlive(pid) {
  if (!isPosNum(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function readPid(cfg) {
  try { return Number(fs.readFileSync(cfg.pidFile, "utf8").trim()); } catch { return NaN; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────────── Acceso a mercado (DexScreener / Gecko) ─────────────────────────────
async function getJson(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
  return res.json();
}

const GECKO_NETWORK = { ethereum: "eth", bsc: "bsc", base: "base", solana: "solana", arbitrum: "arbitrum", polygon: "polygon_pos", avalanche: "avax", optimism: "optimism" };

export function pairToCandidate(pair, cfg = { blockedLaunchers: [] }) {
  const labels = (pair.labels || []).map((l) => String(l).toLowerCase());
  const dexId = String(pair.dexId || "").toLowerCase();
  return {
    contract: pair.baseToken?.address,
    symbol: pair.baseToken?.symbol,
    poolAddress: pair.pairAddress,
    chainId: pair.chainId,
    dexId: pair.dexId,
    priceUsd: toNum(pair.priceUsd),
    priceNative: toNum(pair.priceNative), // precio en SOL (DexScreener): solo para SOL/USD de realLiqUsd, nunca para el stop
    liquidityUsd: toNum(pair.liquidity?.usd),
    vol5m: toNum(pair.volume?.m5),
    vol1h: toNum(pair.volume?.h1),
    priceChange5mPct: toNum(pair.priceChange?.m5),
    priceChange1hPct: toNum(pair.priceChange?.h1),
    m5Buys: toNum(pair.txns?.m5?.buys),    // flujo comprador neto (rediseño)
    m5Sells: toNum(pair.txns?.m5?.sells),
    fdv: toNum(pair.fdv),
    liquidityBase: toNum(pair.liquidity?.base),   // fichas en el pool (telemetría de entrada)
    poolSol: isSolQuote(pair) ? toNum(pair.liquidity?.quote) : null, // SOL en el pool (solo si la cotización es SOL/WSOL)
    dexScreenerPoolCreatedAt: pair.pairCreatedAt ?? null, // solo DexScreener
    launcherBlocked: cfg.blockedLaunchers.length > 0 && (cfg.blockedLaunchers.includes(dexId) || labels.some((l) => cfg.blockedLaunchers.includes(l))),
  };
}

function makeMarket(cfg) {
  return {
    async latestTokens() {
      const lists = await Promise.allSettled([
        getJson(cfg.dexscreenerApi + "/token-profiles/latest/v1", cfg.httpTimeoutMs),
        getJson(cfg.dexscreenerApi + "/token-boosts/latest/v1", cfg.httpTimeoutMs),
      ]);
      const out = [];
      for (const r of lists) if (r.status === "fulfilled" && Array.isArray(r.value)) out.push(...r.value);
      if (lists.every((r) => r.status === "rejected")) throw lists[0].reason;
      return out.filter((t) => t.chainId && t.tokenAddress).map((t) => ({ chainId: String(t.chainId).toLowerCase(), tokenAddress: t.tokenAddress }));
    },
    async pairsForTokens(chainId, addresses) {
      const pairs = [];
      for (let i = 0; i < addresses.length; i += 30) {
        const chunk = addresses.slice(i, i + 30);
        const data = await getJson(`${cfg.dexscreenerApi}/tokens/v1/${chainId}/${chunk.join(",")}`, cfg.httpTimeoutMs);
        if (Array.isArray(data)) pairs.push(...data);
      }
      return pairs;
    },
    async directPoolPrice(trade) {
      const data = await getJson(`${cfg.dexscreenerApi}/latest/dex/pairs/${trade.chainId}/${trade.poolAddress}`, cfg.priceTimeoutMs);
      const pair = data?.pairs?.[0] ?? data?.pair;
      return toNum(pair?.priceUsd);
    },
    async followupPrices(chainId, contracts) {
      const out = new Map();
      for (let i = 0; i < contracts.length; i += 30) {
        const chunk = contracts.slice(i, i + 30);
        const data = await getJson(cfg.dexscreenerApi + "/tokens/v1/" + chainId + "/" + chunk.join(","), cfg.httpTimeoutMs);
        for (const p of Array.isArray(data) ? data : []) {
          const c = p?.baseToken?.address;
          if (!c) continue;
          if (!out.has(c)) out.set(c, []);
          out.get(c).push(p);
        }
      }
      return out;
    },
    async entryOnchain(cand) {
      return fetchSolanaEntryOnchain({ rpcUrl: cfg.solanaRpcUrl, mint: cand.contract, poolAddress: cand.poolAddress, timeoutMs: cfg.rpcTimeoutMs, maxPages: cfg.rpcMaxPages });
    },
    async geckoRecentSellers(trade) {
      const net = GECKO_NETWORK[trade.chainId] || trade.chainId;
      const data = await getJson(`${cfg.geckoApi}/api/v2/networks/${net}/pools/${trade.poolAddress}/trades`, cfg.geckoTimeoutMs);
      const since = Date.now() - cfg.sellersWindowMs;
      return (data?.data || [])
        .map((d) => d.attributes || {})
        .filter((a) => a.kind === "sell" && Date.parse(a.block_timestamp) >= since && a.tx_from_address)
        .map((a) => a.tx_from_address);
    },
  };
}

// ───────────────────────────── Worker: escáner + vigilador ─────────────────────────────
async function runWorker() {
  const cfg = getConfig();
  const log = createLogger(cfg, "worker");
  const market = makeMarket(cfg);
  const rules = cfg.rules;
  const telegram = createTelegramNotifier({ ...cfg.telegram, log });
  // Capa on-chain (Brian): RPC con respaldo, circuit breaker, precio del pool, antiRug fail-closed, rechazados + sombra.
  const rpcCfg = cfg.rpc;
  const rpc = createSolanaRpc({ endpoints: rpcCfg.endpoints, timeoutMs: rpcCfg.timeoutMs, heavyTimeoutMs: rpcCfg.heavyTimeoutMs, secrets: rpcCfg.secrets, ...rpcCfg.budget });
  const breaker = createRpcCircuitBreaker({ failThreshold: cfg.cbFailThreshold, staleMs: cfg.cbStaleMs, recoveryMs: cfg.cbRecoveryMs });
  // WebSocket nativo (Node 22) a las bóvedas de las posiciones abiertas; el polling cada 2 s queda como respaldo.
  const wsClient = rpcCfg.wsUrl && typeof globalThis.WebSocket === "function" && !cfg.offline
    ? createVaultWsClient({ url: rpcCfg.wsUrl, log, label: rpcCfg.wsLabel, redact: rpc.redact })
    : null;
  const poolReader = createPoolPriceReader({ rpc, breaker, ws: wsClient, wsVerifyMs: rpcCfg.wsReverifyMs });
  // Los fallos del RPC durante la auditoría antiRug también alimentan el circuit breaker.
  const auditor = createAntiRugAuditor({ rpc, officialMigrators: cfg.officialMigrators, ignoredBuyers: cfg.ignoredBuyers, breaker });
  try { ensureDataFiles([cfg.rejectsFile, cfg.ticksFile]); } catch (e) { log.error("No se pudieron crear rejects.jsonl / ticks.jsonl: " + e.message); }
  const store = createRejectsStore({ rejectsFile: cfg.rejectsFile, shadowFile: cfg.shadowFile, autoSave: false, log });
  try { if (!fs.existsSync(cfg.shadowFile)) store.save(); } catch (e) { log.error("No se pudo crear shadow-tracker.json: " + e.message); }
  // ticks.jsonl: lastTickAt y total de líneas se recuperan del archivo del volumen al arrancar.
  const tickLog = createTickLog({ ticksFile: cfg.ticksFile, maxBytes: cfg.ticksMaxBytes, log });
  const writeTick = (tick) => tickLog.write(tick);
  const stallAlerter = createTickStallAlerter({ log, notify: (text) => telegram.send(text), cooldownMs: cfg.tickStallAlertCooldownMs });
  const candValues = (cand, extra = {}) => ({
    priceUsd: cand.priceUsd ?? null, alertPrice: cand.alertPrice ?? null, liquidityUsd: cand.liquidityUsd ?? null, vol5m: cand.vol5m ?? null, vol1h: cand.vol1h ?? null,
    acceleration: computeAcceleration(cand.vol5m, cand.vol1h), priceChange5mPct: cand.priceChange5mPct ?? null, priceChange1hPct: cand.priceChange1hPct ?? null,
    m5Buys: cand.m5Buys ?? null, m5Sells: cand.m5Sells ?? null, fdv: cand.fdv ?? null, dexId: cand.dexId ?? null, poolCreatedAtMs: cand.dexScreenerPoolCreatedAt ?? null, ...extra,
  });
  const recordReject = (cand, reasons, { flags = [], retryable = false, antiRug = null, metrics = null, extra = {} } = {}) => {
    try {
      return store.recordReject({ reasons, flags, retryable, antiRug, contract: cand.contract, symbol: cand.symbol, chainId: cand.chainId, poolAddress: cand.poolAddress, alertPrice: cand.alertPrice, priceUsd: cand.priceUsd, values: candValues(cand, { metrics, ...extra }) });
    } catch (e) { log.error("No se pudo registrar rechazo en rejects.jsonl: " + e.message); return null; }
  };
  const startedAt = Date.now();
  const restarts = Number(process.env.KAIRO_WORKER_RESTARTS || 0);
  let book = loadBook(cfg.bookFile, log);
  let stopping = false;
  const state = {
    lastScanAt: null, lastScanStatus: null, lastScanStats: null, scanCycles: 0,
    lastWatchAt: null, watchCycles: 0, lastError: null,
  };
  const universe = new Map(); // key chain:token → lastSeenMs
  const alerts = new Map();   // key pool → { alertPrice, alertTimeMs }
  const lastReasons = new Map();
  const inFlight = new Set();

  process.on("uncaughtException", (err) => {
    log.error(`Excepción no capturada en worker: ${err.stack || err.message}`);
    try { saveBook(cfg.bookFile, book); } catch {}
    process.exit(1);
  });
  process.on("unhandledRejection", (err) => {
    log.error(`Promesa rechazada sin manejar en worker: ${err?.stack || err}`);
    try { saveBook(cfg.bookFile, book); } catch {}
    process.exit(1);
  });
  process.on("SIGHUP", () => log.warn("SIGHUP recibido (sesión cerrada) — se ignora, el worker sigue."));

  const openTrades = () => book.trades.filter((t) => t.status === "open");
  const persist = () => saveBook(cfg.bookFile, book);
  // El libro existe en disco desde el primer arranque (aunque no haya operaciones todavía).
  if (!fs.existsSync(cfg.bookFile)) { try { persist(); } catch (e) { log.error(`No se pudo crear el libro ${cfg.bookFile}: ${e.message}`); } }

  let lastHeartbeatWriteMs = Date.now();
  const tickHealthNow = (nowMs = Date.now()) => computeTickHealth({ paper: openTrades(), shadow: store.openShadows(), tickLog, nowMs, stallMs: cfg.tickStallMs, startedAtMs: startedAt });
  const checkTickStall = () => { try { if (!cfg.offline || openTrades().length || store.openShadows().length) stallAlerter.check(tickHealthNow()); } catch (e) { log.error("tickStall: " + e.message); } };
  const healthPayload = () => {
    const now = Date.now();
    const ageMs = Math.max(0, now - lastHeartbeatWriteMs);
    const freshLimitMs = Math.max(30000, cfg.heartbeatMs * 3);
    const fresh = !stopping && ageMs <= freshLimitMs;
    return {
      ok: fresh,
      status: stopping ? "stopping" : fresh ? "ok" : "stale",
      pid: process.pid,
      supervisorPid: Number(process.env.KAIRO_SUPERVISOR_PID) || null,
      role: "worker",
      startedAt: toBogotaISO(startedAt),
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      restarts,
      mode: "paper",
      offline: cfg.offline,
      telegramConfigured: Boolean(cfg.telegram.configured),
      lastScanAt: state.lastScanAt ? toBogotaISO(state.lastScanAt) : null,
      lastScanStatus: state.lastScanStatus,
      lastScanStats: state.lastScanStats,
      scanCycles: state.scanCycles,
      lastWatchAt: state.lastWatchAt ? toBogotaISO(state.lastWatchAt) : null,
      watchCycles: state.watchCycles,
      noBuyWindowNow: isNoBuyWindow(Date.now()),
      ...tickHealthNow(now),
      openPositionsDetail: [...openTrades(), ...store.openShadows()].map((t) => ({ id: t.id, shadow: t.shadow === true, symbol: t.symbol, contract: t.contract, entryPrice: t.entryPrice, lastPrice: t.lastPrice, lastPriceSource: t.lastPriceSource ?? null, peakPrice: t.peakPrice ?? null, trailingActivated: t.trailingActivated === true, trailingStopPrice: t.trailingStopPrice ?? null, blindExitPending: t.blindExitPending === true, entryTime: t.entryTime })),
      openCount: openTrades().length,
      closedCount: book.trades.filter((t) => t.status === "closed").length,
      noBuy: breaker.snapshot().noBuy,
      rpcDegraded: breaker.snapshot().rpcDegraded,
      rpc: {
        primary: rpc.primary,
        fallback: rpc.fallback,
        endpoints: rpc.endpoints,
        heliusConfigured: rpcCfg.endpoints.some((e) => e.label === "helius"),
        wsConfigured: rpcCfg.wsConfigured,
        ws: wsClient ? wsClient.status() : { configured: rpcCfg.wsConfigured, active: false },
        timeoutMs: rpcCfg.timeoutMs,
        probing: !cfg.offline,
        circuitBreaker: breaker.snapshot(),
        calls: rpc.stats.calls,
        failures: rpc.stats.failures,
        fallbackUsed: rpc.stats.fallbackUsed,
        lastRpcUsed: rpc.stats.lastRpcUsed,
        lastLatencyMs: rpc.stats.lastLatencyMs,
        lastError: rpc.stats.lastError,
        wsReverifyMs: poolReader.wsVerifyMs,
        ...rpc.budget(),
        shadowReadsDeferred: state.shadowReadsDeferred || 0,
      },
      antiRug: { failClosed: true, officialMigrators: cfg.officialMigrators, cachedPools: auditor.cache.size },
      stopLoss: { priceSource: "pumpswap_pool_getMultipleAccounts_confirmed", pollMs: cfg.exitPollMs, stopPct: -8, blindExitMs: cfg.blindExitMs },
      persistence: { dataDir: cfg.dataDir, tradesFile: cfg.bookFile, rejectsFile: cfg.rejectsFile, ticksFile: cfg.ticksFile, shadowFile: cfg.shadowFile, ticksWritten: tickLog.state().ticksWritten, ticksInFile: tickLog.state().ticksInFile, ticksRestoredFromFile: tickLog.state().restoredFromFile },
      ...store.summary(),
      lastError: state.lastError,
      heartbeatAgeSec: Math.round(ageMs / 1000),
      heartbeatFresh: fresh,
      heartbeatIntervalMs: cfg.heartbeatMs,
      updatedAt: toBogotaISO(now),
      updatedAtMs: now,
    };
  };
  const writeHeartbeat = () => {
    lastHeartbeatWriteMs = Date.now();
    checkTickStall();
    try { if (store.openShadows().length) store.save(); else store.flush(); } catch (e) { log.error("No se pudo guardar shadow-tracker.json: " + e.message); } // sobrevive reinicios
    try { writeJsonAtomic(cfg.heartbeatFile, healthPayload()); } catch (e) { log.error(`No se pudo escribir heartbeat: ${e.message}`); }
  };

  if (telegram.configured) log.info("Alertas de Telegram activas (TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID configurados).");
  else log.warn(TELEGRAM_DISABLED_NOTICE);
  log.info(`Reglas: flujo comprador >= ${Math.round(rules.minBuyRatio * 100)} % y >= ${rules.minM5Buys} compras en 5m · trailing desde +${rules.trailingActivatePct} % (suelo +${rules.trailingFloorPct} %, ${rules.trailingDropPct} % bajo el máximo) · stop -8 % · emergencia -25 %.`);
  log.info(`Filtros: solo contratos "${rules.pumpSuffix}" ${rules.onlyPumpSuffix ? "ACTIVO" : "desactivado"} · aceleración >= ${rules.maxAccelerationExclusive}× bloqueada · piso de liquidez $${rules.minLiquidityUsd > 0 ? rules.minLiquidityUsd : rules.liquidityMultiple * cfg.entrySizeUsd} (control de ejecución) · suministro en pool >= ${rules.layer2SupplyTriggerPct} % dispara capa 2 (sin bloqueo automático) · antiRug on-chain fail-closed (ver línea RPC Solana).`);
  log.info("RPC Solana: primario " + rpc.primary + " · respaldo " + rpc.fallback + " · timeout " + rpcCfg.timeoutMs + " ms + 1 reintento · WS " + (rpcCfg.wsConfigured ? (wsClient ? "accountSubscribe a las bóvedas (" + rpcCfg.wsLabel + ") + polling 2 s de respaldo" : "configurado pero inactivo") : "no configurado") + " · antiRug FAIL-CLOSED · stop -8 % con precio on-chain del pool (solVault/tokenVault) · circuit breaker " + cfg.cbFailThreshold + " fallos / >" + cfg.cbStaleMs + " ms → noBuy, recupera tras " + cfg.cbRecoveryMs + " ms sanos · RPC_BLIND_EXIT > " + cfg.blindExitMs + " ms.");
  log.info("Persistencia: " + cfg.bookFile + " · " + cfg.rejectsFile + " · " + cfg.ticksFile + " · " + cfg.shadowFile);
  log.info(`Worker arrancado (reinicio #${restarts}) en modo PAPEL. Escáner cada ${cfg.scanIntervalMs} ms, vigilador cada ${cfg.exitPollMs} ms. Libro: ${cfg.bookFile} (${book.trades.length} operaciones, ${openTrades().length} abiertas).`);

  // ── Escáner
  async function scanOnce() {
    const nowMs = Date.now();
    if (cfg.offline) { state.lastScanStatus = "offline (KAIRO_OFFLINE=1)"; return; }
    const tokens = await market.latestTokens();
    for (const t of tokens) {
      if (cfg.chains.length && !cfg.chains.includes(t.chainId)) continue;
      universe.set(`${t.chainId}:${t.tokenAddress}`, nowMs);
    }
    for (const [k, seen] of universe) if (nowMs - seen > cfg.universeTtlMs) universe.delete(k);
    const keys = [...universe.entries()].sort((a, b) => b[1] - a[1]).slice(0, cfg.maxUniverse).map(([k]) => k);
    const byChain = new Map();
    for (const k of keys) {
      const i = k.indexOf(":");
      const chain = k.slice(0, i);
      if (!byChain.has(chain)) byChain.set(chain, []);
      byChain.get(chain).push(k.slice(i + 1));
    }
    const best = new Map();
    for (const [chain, addrs] of byChain) {
      let pairs = [];
      try { pairs = await market.pairsForTokens(chain, addrs); } catch (e) { log.warn(`Escáner: error DexScreener en ${chain}: ${e.message}`); continue; }
      for (const p of pairs) {
        const c = normalizeContract(p.baseToken?.address);
        if (!c) continue;
        const prev = best.get(c);
        if (!prev || toNum(p.liquidity?.usd) > toNum(prev.liquidity?.usd)) best.set(c, p);
      }
    }
    const stats = { tokens: best.size, alerts: 0, bought: 0, rejected: {} };
    for (const [ak, a] of alerts) if (Date.now() - a.alertTimeMs > cfg.alertTtlMs) alerts.delete(ak);
    for (const pair of best.values()) {
      if (stopping) break;
      const cand = pairToCandidate(pair, cfg);
      const pumpChk = checkPumpContract(cand.contract, rules);
      if (!pumpChk.ok) { stats.rejected[pumpChk.reason] = (stats.rejected[pumpChk.reason] || 0) + 1; recordReject(cand, [pumpChk.reason]); continue; } // ni alerta ni compra
      const acc = checkAcceleration(cand.vol5m, cand.vol1h, rules);
      const akey = `${cand.chainId}:${cand.poolAddress}`;
      if (acc.ok && !alerts.has(akey) && isPosNum(cand.priceUsd)) {
        alerts.set(akey, { alertPrice: cand.priceUsd, alertTimeMs: Date.now() });
        stats.alerts++;
        log.info(`ALERTA ${cand.symbol} (${cand.contract}) aceleración ${acc.acceleration}× precio ${cand.priceUsd}`);
      }
      const alert = alerts.get(akey);
      if (!alert) {
        stats.rejected[acc.reason] = (stats.rejected[acc.reason] || 0) + 1;
        recordReject(cand, [acc.reason]);
        continue; // sin alerta de aceleración no se evalúa compra
      }
      cand.alertPrice = alert.alertPrice;
      cand.alertTimeMs = alert.alertTimeMs;
      const ev = evaluateEntry(cand, { nowMs: Date.now(), trades: book.trades, entrySizeUsd: cfg.entrySizeUsd, rules });
      const gate = prefilterGate(ev);
      if (!gate.audit) {
        for (const r of ev.reasons) stats.rejected[r] = (stats.rejected[r] || 0) + 1;
        recordReject(cand, ev.reasons, { metrics: ev.metrics });
        const sig = ev.reasons.join(",");
        if (lastReasons.get(akey) !== sig) {
          lastReasons.set(akey, sig);
          log.info(`RECHAZADO ${cand.symbol} (${cand.contract}): ${sig}`, ev.metrics);
        }
        continue;
      }
      if (!gate.nightWindow && cfg.maxOpen > 0 && openTrades().length >= cfg.maxOpen) {
        stats.rejected.MAX_OPEN_REACHED = (stats.rejected.MAX_OPEN_REACHED || 0) + 1;
        recordReject(cand, ["MAX_OPEN_REACHED"], { metrics: ev.metrics });
        continue;
      }
      // antiRug FAIL-CLOSED: sin RPC sano / sin datos verificados no hay compra (se reintenta en el siguiente ciclo).
      const cbSnap = breaker.evaluate(Date.now());
      if (cbSnap.noBuy) {
        stats.rejected[REJECT_REASONS.rpcDegraded] = (stats.rejected[REJECT_REASONS.rpcDegraded] || 0) + 1;
        recordReject(cand, [REJECT_REASONS.rpcDegraded], { retryable: true, metrics: ev.metrics, extra: { circuitBreaker: cbSnap } });
        continue; // la alerta se conserva: reintenta en el siguiente ciclo
      }
      // Presupuesto RPC: una auditoría cuesta ~12-18 llamadas; sin cupo se difiere (la alerta se conserva).
      if (typeof rpc.canSpend === "function" && !rpc.canSpend("normal", 18) && !auditor.cache.has(cand.poolAddress)) {
        stats.rejected[RPC_BUDGET_REASON] = (stats.rejected[RPC_BUDGET_REASON] || 0) + 1;
        recordReject(cand, [RPC_BUDGET_REASON], { retryable: true, metrics: ev.metrics, extra: { rpcBudget: rpc.budget() } });
        continue;
      }
      if (gate.liquidityPrefilterFailed) log.info("PREFILTRO DexScreener: liquidez baja en " + cand.symbol + " (" + cand.contract + ") pero se audita on-chain igual (decide realLiqUsd del pool)");
      const audit = await auditor.audit(cand, { acceleration: ev.metrics.acceleration });
      const ar = audit.antiRug;
      const arEval = audit.evaluation;
      const decision = decideAfterAudit({ gate, evaluation: arEval, antiRug: ar, entrySizeUsd: cfg.entrySizeUsd, rules });
      const openShadow = (flags, reason) => {
        if (store.hasShadowForPool(cand.poolAddress) || !audit.meta || !isPosNum(audit.meta.price)) return null;
        const sh = buildShadowTrade(cand, ev, { price: audit.meta.price, poolSol: ar.poolSol, priceUsd: cand.priceUsd, flags, reason, antiRug: ar, nowMs: Date.now(), sizeUsd: cfg.entrySizeUsd, rules });
        poolReader.prime(cand.poolAddress, audit.meta);
        sh.poolMeta = poolMetaOf({ ...audit.meta, poolAddress: cand.poolAddress }); // persistida en shadow-tracker.json: lectura WS sin RPC tras reinicio
        store.addShadow(sh);
        log.info("COMPRA SOMBRA [" + reason + "] " + sh.symbol + " (" + sh.contract + ") a " + sh.entryPrice + " SOL/ficha · banderas " + sh.flags.join(",") + " (fuera del P&L principal)");
        return sh;
      };
      if (decision.action === "retry") {
        stats.rejected[REJECT_REASONS.unverified] = (stats.rejected[REJECT_REASONS.unverified] || 0) + 1;
        if (lastReasons.get(akey) !== REJECT_REASONS.unverified) {
          lastReasons.set(akey, REJECT_REASONS.unverified);
          log.warn("ANTIRUG UNVERIFIED " + cand.symbol + " (" + cand.contract + "): NO compra (fail-closed), se reintenta · " + (ar.rpcError || ar.flags.join(",")) + " · latencia " + ar.auditLatencyMs + " ms");
        }
        recordReject(cand, [REJECT_REASONS.unverified], { flags: ar.flags, retryable: true, antiRug: ar, metrics: ev.metrics });
        continue;
      }
      if (decision.action === "block_shadow") {
        stats.rejected[REJECT_REASONS.blocked] = (stats.rejected[REJECT_REASONS.blocked] || 0) + 1;
        recordReject(cand, decision.reasons, { flags: decision.flags, antiRug: ar, metrics: ev.metrics });
        log.info("ANTIRUG BLOCKED " + cand.symbol + " (" + cand.contract + ") pool " + cand.poolAddress + ": " + decision.flags.join(",") + (gate.nightWindow ? " (ventana nocturna)" : ""));
        alerts.delete(akey);
        openShadow(decision.flags, decision.shadowReason);
        continue;
      }
      if (decision.action === "reject") {
        const liqReal = decision.liq;
        stats.rejected[liqReal.reason] = (stats.rejected[liqReal.reason] || 0) + 1;
        recordReject(cand, decision.reasons, { retryable: decision.retryable, antiRug: ar, metrics: ev.metrics, extra: { realLiqUsd: ar.realLiqUsd, poolSol: ar.poolSol, minLiquidityUsd: liqReal.minLiquidityUsd, dsLiqUsd: ar.dsLiqUsd, prefilterDexScreenerFailed: gate.liquidityPrefilterFailed } });
        if (lastReasons.get(akey) !== liqReal.reason) { lastReasons.set(akey, liqReal.reason); log.info("RECHAZADO " + cand.symbol + " (" + cand.contract + "): " + liqReal.reason + " · realLiqUsd " + ar.realLiqUsd + " (poolSol " + ar.poolSol + ") < $" + liqReal.minLiquidityUsd); }
        continue;
      }
      if (decision.action === "night_shadow") {
        stats.rejected[NO_BUY_WINDOW_REASON] = (stats.rejected[NO_BUY_WINDOW_REASON] || 0) + 1;
        recordReject(cand, decision.reasons, { flags: decision.flags, antiRug: ar, metrics: ev.metrics, extra: { realLiqUsd: ar.realLiqUsd, shadowReason: NIGHT_WINDOW_REASON } });
        alerts.delete(akey);
        openShadow(decision.flags, NIGHT_WINDOW_REASON);
        continue;
      }
      const liqReal = decision.liq;
      const trade = createTrade(cand, ev, { nowMs: Date.now(), sizeUsd: cfg.entrySizeUsd, rules, onchain: null });
      trade.executionControl = { ...trade.executionControl, realLiqUsd: ar.realLiqUsd, realLiqSource: "onchain_pool", poolSol: ar.poolSol, passed: true };
      trade.antiRug = ar;
      trade.flags = ar.flags;
      applyPoolEntryPrice(trade, { price: audit.meta.price, poolSol: ar.poolSol, nowMs: Date.now(), priceUsd: cand.priceUsd });
      poolReader.prime(cand.poolAddress, audit.meta);
      book.trades.push(trade);
      persist();
      alerts.delete(akey);
      stats.bought++;
      log.info(`COMPRA ${trade.symbol} (${trade.contract}) a ${trade.entryPrice} · liquidez $${trade.entryLiquidityUsd} · aceleración ${trade.acceleration}× · flujo comprador ${trade.buyRatio ?? "?"} (${trade.m5Buys ?? "?"}/${trade.m5Sells ?? "?"}) · pool creado ${trade.poolCreatedAt} · suministro en pool ${trade.entryTelemetry.supplyInPool.pctOfTotal ?? "?"} %${trade.layer2Verification.triggered ? " · CAPA 2 pendiente (no bloquea)" : ""}`);
      void telegram.notifyBuy(trade).catch(() => {}); // nunca bloquea ni tumba el escáner
    }
    state.lastScanStats = stats;
    state.lastScanStatus = "ok";
    log.info(`Ciclo de escaneo #${state.scanCycles + 1}: ${stats.tokens} fichas, ${stats.alerts} alertas nuevas, ${stats.bought} compras${isNoBuyWindow(Date.now()) ? " (franja de no compra 18:00–06:00 Bogotá)" : ""}`, stats.rejected);
  }

  // ── Vigilador
  async function watchOnce() {
    if (cfg.offline) return; // sin red: no hay lecturas on-chain
    const open = openTrades();
    const shadows = store.openShadows();
    const all = [...open, ...shadows];
    if (all.length === 0) {
      // Sonda de salud del RPC (getSlot) para que el circuit breaker refleje el estado real aunque no haya posiciones.
      try { await rpc.call("getSlot", [{ commitment: "confirmed" }], { priority: "normal" }); breaker.recordSuccess(Date.now()); } catch (e) { if (!e?.budgetExceeded) breaker.recordFailure(Date.now()); }
    }
    await Promise.all(all.map(async (trade) => {
      if (inFlight.has(trade.id)) return;
      // Presupuesto RPC: el seguimiento de sombras (prioridad low) se difiere sin cupo; las posiciones en papel (high) nunca.
      // Presupuesto RPC agotado para sombras: NUNCA se salta el ciclo en silencio. La sombra pasa igual por evaluateExit: si el WS entrega
      // precio real se mide normal; si no, se registra un tick explícito SHADOW_UNMEASURED (stale) y la falta de precio sigue el mismo
      // camino que un fallo de lectura (RPC_BLIND_EXIT tras > 10 s). La sombra siempre está fuera del P&L principal.
      const shadowUnmeasured = trade.shadow === true && typeof rpc.canSpend === "function" && !rpc.canSpend("low");
      if (shadowUnmeasured) state.shadowReadsDeferred = (state.shadowReadsDeferred || 0) + 1;
      inFlight.add(trade.id);
      try {
        const { events } = await evaluateExit(trade, {
          nowMs: Date.now(),
          fetchDirectPoolPrice: async (t) => {
            try {
              const r = await poolReader.read(t.poolAddress, { priority: t.shadow ? "low" : "high", allowRpc: !shadowUnmeasured, poolMeta: t.shadow ? t.poolMeta ?? null : null });
              writeTick(buildTick(t, r, { tsMs: r.tsMs }));
              return r;
            } catch (e) {
              const tk = buildTick(t, null, { tsMs: Date.now(), error: rpc.redact(e?.message || e) });
              if (e?.budgetExceeded || e?.budgetDeferred) Object.assign(tk, { source: "budget_deferred", mark: SHADOW_UNMEASURED, excludedFromMainPnl: true });
              writeTick(tk);
              throw e;
            }
          },
          fetchGeckoRecentSellers: (t) => market.geckoRecentSellers(t),
          rules,
          log,
          blindExitMs: cfg.blindExitMs,
          blindMaxWaitMs: cfg.blindMaxWaitMs,
        });
        for (const e of events) {
          if (e.type === "BLIND_EXIT_TRIGGERED") log.warn("RPC_BLIND_EXIT " + (trade.shadow ? "[SOMBRA] " : "") + trade.symbol + ": salida decidida (sin precio hace " + e.lastValidPriceAgeMs + " ms); se cierra al primer precio válido");
          if (e.type === "TRAILING_ACTIVATED") log.info("TRAILING ACTIVO " + (trade.shadow ? "[SOMBRA] " : "") + trade.symbol + " a " + e.price + " · máximo " + e.peakPrice + " · stop trailing " + e.trailingStopPrice);
          if (e.type === "CLOSE") {
            tickLog.forget(trade.id);
            log.info("CIERRE " + (trade.shadow ? "[SOMBRA] " : "") + trade.symbol + " por " + e.reason + " a " + e.price + (trade.exitPriceEstimated ? " (ESTIMADO: último precio conocido)" : "") + " · resultado " + trade.resultPct + "% ($" + trade.resultUsd + ") · MFE " + trade.mfePct + "% · MAE " + trade.maePct + "%" + (trade.stopGapPct != null ? " · stopGap " + trade.stopGapPct + "%" : ""));
            if (trade.shadow) store.onShadowClosed(trade);
            else void telegram.notifyClose(trade).catch(() => {}); // nunca bloquea ni tumba el vigilador
          }
        }
        if (events.some((e) => e.type === "CLOSE") && !trade.shadow) persist();
      } finally {
        inFlight.delete(trade.id);
      }
    }));
    poolReader.retainPools([...openTrades(), ...store.openShadows()].map((t) => t.poolAddress).filter(Boolean));
    breaker.evaluate(Date.now());
    checkTickStall();
  }

  // ── Seguimiento de rechazados a +15 min y +24 h (precio DexScreener: solo seguimiento, nunca stop).
  async function followupOnce() {
    if (cfg.offline) return;
    const due = store.dueFollowups(Date.now(), 90);
    if (!due.length) return;
    const byChain = new Map();
    for (const d of due) {
      const c = d.f.chainId || "solana";
      if (!byChain.has(c)) byChain.set(c, []);
      byChain.get(c).push(d);
    }
    for (const [chain, items] of byChain) {
      let pairsBy;
      try { pairsBy = await market.followupPrices(chain, [...new Set(items.map((d) => d.f.contract))]); }
      catch (e) { log.warn("Seguimiento: DexScreener no respondió (" + e.message + "); se reintenta."); continue; }
      for (const { f, horizon } of items) {
        const pairs = pairsBy.get(f.contract) || [];
        const pair = pairs.find((p) => p.pairAddress === f.poolAddress) || [...pairs].sort((x, y) => (toNum(y.liquidity?.usd) || 0) - (toNum(x.liquidity?.usd) || 0))[0];
        const price = toNum(pair?.priceUsd);
        store.applyFollowup(f.id, horizon, isPosNum(price) ? price : null, { error: isPosNum(price) ? null : "no_price_dexscreener" });
      }
    }
  }

  function loop(name, intervalMs, fn, onDone) {
    const tick = async () => {
      if (stopping) return;
      const t0 = Date.now();
      try { await fn(); } catch (e) {
        state.lastError = `${name}: ${e.message}`;
        if (name === "escáner") state.lastScanStatus = `error: ${e.message}`;
        log.error(`Error en ${name}: ${e.message}`);
      }
      onDone();
      if (!stopping) timers[name] = setTimeout(tick, Math.max(0, intervalMs - (Date.now() - t0)));
    };
    timers[name] = setTimeout(tick, 0);
  }
  // Sombras restauradas tras reinicio: hidratar metadata y suscribir sus bóvedas por WS sin gastar cupo RPC.
  for (const sh of store.openShadows()) if (sh.poolMeta) poolReader.primeAndSubscribe(sh.poolAddress, sh.poolMeta);
  const timers = {};
  loop("escáner", cfg.scanIntervalMs, scanOnce, () => { state.lastScanAt = Date.now(); state.scanCycles++; });
  loop("vigilador", cfg.exitPollMs, watchOnce, () => { state.lastWatchAt = Date.now(); state.watchCycles++; });
  loop("seguimiento", cfg.followupPollMs, followupOnce, () => {});
  writeHeartbeat();
  const hb = setInterval(writeHeartbeat, cfg.heartbeatMs);

  let server = null;
  if (cfg.port > 0) {
    server = http.createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(healthPayload()));
      } else { res.writeHead(404); res.end(); }
    });
    server.on("error", (e) => { log.error(`Endpoint /health no disponible en ${cfg.healthHost}:${cfg.port}: ${e.message}`); server = null; });
    server.listen(cfg.port, cfg.healthHost, () => log.info(`Endpoint de salud en http://${cfg.healthHost}:${cfg.port}/health`));
  }

  if (cfg.testCrashOnce && restarts === 0) {
    setTimeout(() => { throw new Error("Caída simulada (KAIRO_TEST_CRASH_ONCE)"); }, 300);
  }

  const shutdown = (sig) => {
    if (stopping) return;
    stopping = true;
    log.info(`Worker recibió ${sig}: deteniendo escáner y vigilador, guardando libro.`);
    for (const t of Object.values(timers)) clearTimeout(t);
    clearInterval(hb);
    try { wsClient?.close(); } catch {}
    try { store.save(); } catch {}
    try { persist(); } catch (e) { log.error(`No se pudo guardar el libro al salir: ${e.message}`); }
    const hbFinal = { ...healthPayload(), ok: false, stoppedAt: toBogotaISO(Date.now()) };
    try { writeJsonAtomic(cfg.heartbeatFile, hbFinal); } catch {}
    const done = () => { log.info("Worker detenido limpiamente."); process.exit(0); };
    if (server) server.close(done); else done();
    setTimeout(done, 2000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// ───────────────────────────── Supervisor ─────────────────────────────
async function runSupervisor() {
  const cfg = getConfig();
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const log = createLogger(cfg, "supervisor");
  const existing = readPid(cfg);
  if (existing && existing !== process.pid && isAlive(existing)) {
    log.warn(`Ya hay un supervisor KAIRO vivo (PID ${existing}). No se lanza otro.`);
    process.exit(0);
  }
  fs.writeFileSync(cfg.pidFile, String(process.pid));
  log.info(`Supervisor arrancado (PID ${process.pid}) en modo PAPEL. Datos en ${cfg.dataDir}. Log en ${cfg.logFile}.`);

  let child = null;
  let stopping = false;
  let restarts = 0;
  let backoff = cfg.restartBaseMs;
  let restartTimer = null;

  const startWorker = () => {
    if (stopping) return;
    const startedAt = Date.now();
    child = spawn(process.execPath, [__filename, "--worker"], {
      env: { ...process.env, KAIRO_WORKER_RESTARTS: String(restarts), KAIRO_SUPERVISOR_PID: String(process.pid) },
      stdio: ["ignore", "inherit", "inherit"],
    });
    log.info(`Worker lanzado (PID ${child.pid}, reinicio #${restarts}).`);
    child.on("exit", (code, signal) => {
      child = null;
      if (stopping) return;
      const lived = Date.now() - startedAt;
      if (code === 0 && !signal) {
        log.warn("El worker terminó con código 0 sin orden de parada; el supervisor también termina.");
        cleanupAndExit(0);
        return;
      }
      if (lived > 60000) backoff = cfg.restartBaseMs;
      restarts++;
      log.error(`CAÍDA del worker (código ${code}, señal ${signal}) tras ${Math.round(lived / 1000)} s. Reiniciando en ${backoff} ms (reinicio #${restarts}).`);
      restartTimer = setTimeout(startWorker, backoff);
      backoff = Math.min(backoff * 2, cfg.restartMaxMs);
    });
  };

  const cleanupAndExit = (code) => {
    try { if (readPid(cfg) === process.pid) fs.unlinkSync(cfg.pidFile); } catch {}
    log.info("Supervisor detenido limpiamente.");
    process.exit(code);
  };

  const stop = (sig) => {
    if (stopping) return;
    stopping = true;
    clearTimeout(restartTimer);
    log.info(`Supervisor recibió ${sig}: deteniendo worker sin reiniciarlo.`);
    if (!child) return cleanupAndExit(0);
    const c = child;
    const killTimer = setTimeout(() => { log.warn("El worker no salió en 10 s; SIGKILL."); try { c.kill("SIGKILL"); } catch {} }, 10000);
    c.once("exit", () => { clearTimeout(killTimer); cleanupAndExit(0); });
    try { c.kill("SIGTERM"); } catch {}
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGHUP", () => log.warn("SIGHUP recibido (sesión cerrada) — se ignora, KAIRO sigue corriendo."));
  process.on("uncaughtException", (e) => { log.error(`Excepción en supervisor: ${e.stack || e.message}`); });
  startWorker();
}

// ───────────────────────────── CLI: --daemon / --status / --stop ─────────────────────────────
function runDaemon() {
  const cfg = getConfig();
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const existing = readPid(cfg);
  if (isAlive(existing)) {
    console.log(`KAIRO ya está corriendo (supervisor PID ${existing}). Nada que hacer.`);
    return;
  }
  const child = spawn(process.execPath, [__filename], {
    detached: true,
    stdio: "ignore",
    cwd: SCRIPT_DIR,
    env: { ...process.env, KAIRO_DAEMON: "1" },
  });
  child.unref();
  console.log(`KAIRO lanzado en segundo plano (supervisor PID ${child.pid}).`);
  console.log(`Log: ${cfg.logFile}`);
  console.log(`Comprueba con: node ${path.relative(process.cwd(), __filename) || "kairo.js"} --status`);
}

async function runStatus() {
  const cfg = getConfig();
  const pid = readPid(cfg);
  const alive = isAlive(pid);
  let hb = null;
  try { hb = JSON.parse(fs.readFileSync(cfg.heartbeatFile, "utf8")); } catch {}
  const hbAgeSec = hb?.updatedAtMs ? Math.round((Date.now() - hb.updatedAtMs) / 1000) : null;
  const workerAlive = hb?.pid ? isAlive(hb.pid) : false;
  let health = null;
  if (cfg.port > 0) {
    try { health = await getJson(`http://127.0.0.1:${cfg.port}/health`, 1500); } catch {}
  }
  const fresh = hbAgeSec !== null && hbAgeSec <= Math.max(30, (cfg.heartbeatMs / 1000) * 3);
  const healthy = alive && workerAlive && fresh;
  console.log(`KAIRO: ${healthy ? "VIVO ✅" : "NO SANO ❌"}`);
  console.log(`  Supervisor PID: ${pid || "-"} (${alive ? "vivo" : "no corre"})`);
  console.log(`  Worker PID: ${hb?.pid ?? "-"} (${workerAlive ? "vivo" : "no corre"}) · reinicios: ${hb?.restarts ?? "-"}`);
  console.log(`  Heartbeat: ${hb?.updatedAt ?? "-"} (hace ${hbAgeSec ?? "?"} s)`);
  console.log(`  Último escaneo: ${hb?.lastScanAt ?? "-"} · estado: ${hb?.lastScanStatus ?? "-"} · ciclos: ${hb?.scanCycles ?? "-"}`);
  console.log(`  Último ciclo del vigilador: ${hb?.lastWatchAt ?? "-"} · ciclos: ${hb?.watchCycles ?? "-"}`);
  console.log(`  Posiciones abiertas: ${hb?.openCount ?? "-"} · cerradas: ${hb?.closedCount ?? "-"}`);
  console.log(`  Modo: ${cfg.mode}${cfg.offline ? " (offline)" : ""}`);
  console.log(`  /health: ${cfg.port > 0 ? (health ? `responde en 127.0.0.1:${cfg.port}` : "sin respuesta") : "desactivado (puerto 0)"}`);
  console.log(`  Log: ${cfg.logFile}`);
  process.exitCode = healthy ? 0 : 1;
}

async function runStop() {
  const cfg = getConfig();
  const pid = readPid(cfg);
  if (!isAlive(pid)) {
    console.log("KAIRO no está corriendo.");
    try { fs.unlinkSync(cfg.pidFile); } catch {}
    return;
  }
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 150; i++) {
    if (!isAlive(pid)) { console.log(`KAIRO detenido (supervisor PID ${pid}).`); return; }
    await sleep(100);
  }
  console.log(`El supervisor ${pid} no terminó en 15 s.`);
  process.exitCode = 1;
}

// ───────────────────────────── Replay on-chain de un pool (auditoría antiRug real contra el RPC) ─────────────────────────────
async function runReplayPool(args) {
  const i = args.indexOf("--replay-pool");
  const pool = args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : "";
  const mi = args.indexOf("--mint");
  const mint = mi >= 0 && args[mi + 1] ? args[mi + 1] : null;
  if (!pool) { console.error("Uso: node kairo.js --replay-pool <poolAddress> [--mint <mint>]"); process.exitCode = 1; return; }
  const cfg = getConfig();
  const rpc = createSolanaRpc({ endpoints: cfg.rpc.endpoints, timeoutMs: cfg.rpc.timeoutMs, heavyTimeoutMs: cfg.rpc.heavyTimeoutMs, secrets: cfg.rpc.secrets, ...cfg.rpc.budget });
  // DexScreener solo aporta dsLiqUsd y SOL/USD (para realLiqUsd); si falla, esos campos quedan en null.
  let candidate = null;
  let dexscreener = "not_fetched";
  try {
    const data = await getJson(cfg.dexscreenerApi + "/latest/dex/pairs/solana/" + pool, cfg.httpTimeoutMs);
    const pair = data?.pairs?.[0] ?? data?.pair ?? null;
    if (pair) { candidate = pairToCandidate(pair, cfg); dexscreener = "ok"; } else dexscreener = "pair_not_found";
  } catch (e) { dexscreener = "error: " + e.message; }
  const res = await auditPumpSwapPool({ rpc, poolAddress: pool, expectedMint: mint, candidate, officialMigrators: cfg.officialMigrators, ignoredBuyers: cfg.ignoredBuyers });
  const out = {
    replay: true, mode: "paper", at: toBogotaISO(Date.now()), poolAddress: pool,
    rpcEndpoints: rpc.endpoints, officialMigrators: cfg.officialMigrators, dexscreener,
    antiRug: res.antiRug,
    evaluation: res.evaluation,
    poolPriceSolPerToken: res.meta?.price ?? null,
    rpcStats: { calls: rpc.stats.calls, ok: rpc.stats.ok, failures: rpc.stats.failures, fallbackUsed: rpc.stats.fallbackUsed, rateLimit429Count: rpc.stats.rateLimit429Count, budget: rpc.budget() },
    creator: { tokenCreateSig: res.antiRug.tokenCreateSig, tokenCreateIx: res.antiRug.tokenCreateIx ?? null, tokenCreatorSigners: res.antiRug.tokenCreatorSigners, resolvedVia: res.antiRug.tokenCreateResolvedVia, creatorUnresolved: res.antiRug.creatorUnresolved, buyerCosignedCreate: res.antiRug.buyerCosignedCreate },
  };
  console.log(rpc.redact(JSON.stringify(out, null, 2)));
}

// ───────────────────────────── Entrada ─────────────────────────────
function isMain() {
  try { return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename); } catch { return false; }
}

if (isMain()) {
  const args = process.argv.slice(2);
  if (!args.includes("--status") && !args.includes("--stop") && !args.includes("--telegram-chat-id")) enforceModeOrExit();
  if (args.includes("--replay-pool")) runReplayPool(args).catch((e) => { console.error("Error en replay: " + redactRpcText(e?.message || e, getConfig().rpc.secrets)); process.exitCode = 1; });
  else if (args.includes("--worker")) runWorker();
  else if (args.includes("--daemon")) runDaemon();
  else if (args.includes("--status")) runStatus();
  else if (args.includes("--stop")) runStop();
  else if (args.includes("--telegram-chat-id")) runTelegramChatId().catch((e) => { console.log(`Error: ${redactSecrets(e?.message || e, telegramConfig().token)}`); process.exitCode = 1; });
  else runSupervisor();
}
