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
//   · Piso de liquidez $75.000 (300 × $250) = control de ejecución  KAIRO_MIN_LIQUIDITY_USD / KAIRO_LIQ_MULT
//   · Suministro en pool >= 5 % = DISPARADOR de verificación de capa 2 (NUNCA bloquea solo)  KAIRO_LAYER2_SUPPLY_TRIGGER_PCT
//   · Telemetría de entrada en trades.json: supplyInPool, poolSol, liquidityRatio, migratorSigner, sameSlotBuyer
//     (null si no hay dato; nunca inventado). RPC de Solana opcional: KAIRO_SOLANA_RPC_URL.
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
  liquidityMultiple: 300,      // 300 × $250 = $75.000
  minLiquidityUsd: 0,          // 0 = usa liquidityMultiple × tamaño; > 0 fija el piso en USD (KAIRO_MIN_LIQUIDITY_USD)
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

export function checkLiquidity(liquidityUsd, entrySizeUsd = RULES.entrySizeUsd, rules = RULES) {
  // Piso de liquidez = CONTROL DE EJECUCIÓN (no señal de entrada): 300 × $250 = $75.000 por defecto.
  const minLiquidityUsd = isPosNum(rules.minLiquidityUsd) ? rules.minLiquidityUsd : rules.liquidityMultiple * entrySizeUsd;
  if (!isPosNum(liquidityUsd) || liquidityUsd < minLiquidityUsd) {
    return fail("LIQUIDITY_BELOW_300X", { liquidityUsd, minLiquidityUsd });
  }
  return ok({ liquidityUsd, minLiquidityUsd });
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

  const liq = checkLiquidity(toNum(candidate.liquidityUsd), entrySizeUsd, rules);
  metrics.liquidityUsd = toNum(candidate.liquidityUsd);
  metrics.executionControl = { minLiquidityUsd: liq.minLiquidityUsd, liquidityUsd: metrics.liquidityUsd, passed: liq.ok };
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
    // control de ejecución: piso de liquidez $75k (300 × $250)
    executionControl: evaluation.metrics.executionControl ?? { minLiquidityUsd: rules.minLiquidityUsd > 0 ? rules.minLiquidityUsd : rules.liquidityMultiple * sizeUsd, liquidityUsd: toNum(candidate.liquidityUsd), passed: true },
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
export async function evaluateExit(trade, { nowMs = Date.now(), fetchDirectPoolPrice, fetchGeckoRecentSellers, rules = RULES, log } = {}) {
  const events = [];
  if (trade.status !== "open") return { events };
  let price;
  try {
    price = toNum(await fetchDirectPoolPrice(trade));
  } catch (err) {
    log?.warn?.(`Vigilador: error leyendo precio directo de ${trade.symbol} (${err.message})`);
    price = NaN;
  }
  if (!isPosNum(price)) {
    events.push({ type: "NO_PRICE" });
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

  if (ratio <= rules.crashRatio + EPS) { close(EXIT_REASONS.emergency, { ratio: round(ratio), geckoConsulted: false }); return { events }; }

  if (trade.trailingActivated) {
    const stop = trailingStopPrice(trade, rules);
    if (price <= stop + EPS * Math.max(1, stop)) {
      close(EXIT_REASONS.trailing, { peakPrice: trade.peakPrice, peakPnlPct: trade.peakPnlPct, trailingStopPrice: round(stop, 12) });
      return { events };
    }
  } else if (ratio <= rules.stopLossRatio + EPS) {
    close(EXIT_REASONS.stop, { ratio: round(ratio), geckoConsulted: false });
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
export function createTelegramNotifier({ token = "", chatId = "", fetchImpl = globalThis.fetch, timeoutMs = 5000, log } = {}) {
  token = String(token ?? "").trim();
  chatId = String(chatId ?? "").trim(); // string: conserva el "-" de supergrupos/canales
  const configured = Boolean(token && chatId);
  const post = async (text) => {
    try {
      const res = await fetchImpl(`${TELEGRAM_API}/bot${token}/sendMessage`, {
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
        getJson("https://api.dexscreener.com/token-profiles/latest/v1", cfg.httpTimeoutMs),
        getJson("https://api.dexscreener.com/token-boosts/latest/v1", cfg.httpTimeoutMs),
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
        const data = await getJson(`https://api.dexscreener.com/tokens/v1/${chainId}/${chunk.join(",")}`, cfg.httpTimeoutMs);
        if (Array.isArray(data)) pairs.push(...data);
      }
      return pairs;
    },
    async directPoolPrice(trade) {
      const data = await getJson(`https://api.dexscreener.com/latest/dex/pairs/${trade.chainId}/${trade.poolAddress}`, cfg.priceTimeoutMs);
      const pair = data?.pairs?.[0] ?? data?.pair;
      return toNum(pair?.priceUsd);
    },
    async entryOnchain(cand) {
      return fetchSolanaEntryOnchain({ rpcUrl: cfg.solanaRpcUrl, mint: cand.contract, poolAddress: cand.poolAddress, timeoutMs: cfg.rpcTimeoutMs, maxPages: cfg.rpcMaxPages });
    },
    async geckoRecentSellers(trade) {
      const net = GECKO_NETWORK[trade.chainId] || trade.chainId;
      const data = await getJson(`https://api.geckoterminal.com/api/v2/networks/${net}/pools/${trade.poolAddress}/trades`, cfg.geckoTimeoutMs);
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
      openPositions: openTrades().map((t) => ({ symbol: t.symbol, contract: t.contract, entryPrice: t.entryPrice, lastPrice: t.lastPrice, peakPrice: t.peakPrice ?? null, trailingActivated: t.trailingActivated === true, trailingStopPrice: t.trailingStopPrice ?? null, entryTime: t.entryTime })),
      openCount: openTrades().length,
      closedCount: book.trades.filter((t) => t.status === "closed").length,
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
    try { writeJsonAtomic(cfg.heartbeatFile, healthPayload()); } catch (e) { log.error(`No se pudo escribir heartbeat: ${e.message}`); }
  };

  if (telegram.configured) log.info("Alertas de Telegram activas (TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID configurados).");
  else log.warn(TELEGRAM_DISABLED_NOTICE);
  log.info(`Reglas: flujo comprador >= ${Math.round(rules.minBuyRatio * 100)} % y >= ${rules.minM5Buys} compras en 5m · trailing desde +${rules.trailingActivatePct} % (suelo +${rules.trailingFloorPct} %, ${rules.trailingDropPct} % bajo el máximo) · stop -8 % · emergencia -25 %.`);
  log.info(`Filtros: solo contratos "${rules.pumpSuffix}" ${rules.onlyPumpSuffix ? "ACTIVO" : "desactivado"} · aceleración >= ${rules.maxAccelerationExclusive}× bloqueada · piso de liquidez $${rules.minLiquidityUsd > 0 ? rules.minLiquidityUsd : rules.liquidityMultiple * cfg.entrySizeUsd} (control de ejecución) · suministro en pool >= ${rules.layer2SupplyTriggerPct} % dispara capa 2 (sin bloqueo automático) · RPC Solana ${cfg.solanaRpcUrl ? "configurado" : "no configurado (migrador/mismo slot = null)"}.`);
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
      if (!pumpChk.ok) { stats.rejected[pumpChk.reason] = (stats.rejected[pumpChk.reason] || 0) + 1; continue; } // ni alerta ni compra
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
        continue; // sin alerta de aceleración no se evalúa compra
      }
      cand.alertPrice = alert.alertPrice;
      cand.alertTimeMs = alert.alertTimeMs;
      const ev = evaluateEntry(cand, { nowMs: Date.now(), trades: book.trades, entrySizeUsd: cfg.entrySizeUsd, rules });
      if (!ev.pass) {
        for (const r of ev.reasons) stats.rejected[r] = (stats.rejected[r] || 0) + 1;
        const sig = ev.reasons.join(",");
        if (lastReasons.get(akey) !== sig) {
          lastReasons.set(akey, sig);
          log.info(`RECHAZADO ${cand.symbol} (${cand.contract}): ${sig}`, ev.metrics);
        }
        continue;
      }
      if (cfg.maxOpen > 0 && openTrades().length >= cfg.maxOpen) {
        stats.rejected.MAX_OPEN_REACHED = (stats.rejected.MAX_OPEN_REACHED || 0) + 1;
        continue;
      }
      let onchain = null;
      if (cfg.solanaRpcUrl && cand.chainId === "solana") {
        try { onchain = await market.entryOnchain(cand); } catch (e) { log.warn(`RPC de Solana no disponible para ${cand.symbol}: ${redactSecrets(e.message, cfg.solanaRpcUrl)}`); }
      }
      const trade = createTrade(cand, ev, { nowMs: Date.now(), sizeUsd: cfg.entrySizeUsd, rules, onchain });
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
    const open = openTrades();
    await Promise.all(open.map(async (trade) => {
      if (inFlight.has(trade.id)) return;
      inFlight.add(trade.id);
      try {
        const { events } = await evaluateExit(trade, {
          nowMs: Date.now(),
          fetchDirectPoolPrice: (t) => market.directPoolPrice(t),
          fetchGeckoRecentSellers: (t) => market.geckoRecentSellers(t),
          rules,
          log,
        });
        for (const e of events) {
          if (e.type === "TRAILING_ACTIVATED") log.info(`TRAILING ACTIVO ${trade.symbol} a ${e.price} · máximo ${e.peakPrice} · stop trailing ${e.trailingStopPrice}`);
          if (e.type === "CLOSE") {
            log.info(`CIERRE ${trade.symbol} por ${e.reason} a ${e.price} · resultado ${trade.resultPct}% ($${trade.resultUsd}) · MFE ${trade.mfePct}% · MAE ${trade.maePct}% · caída máx/tick ${trade.maxTickDropPct}%`);
            void telegram.notifyClose(trade).catch(() => {}); // nunca bloquea ni tumba el vigilador
          }
        }
        if (events.some((e) => e.type === "CLOSE")) persist();
      } finally {
        inFlight.delete(trade.id);
      }
    }));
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
  const timers = {};
  loop("escáner", cfg.scanIntervalMs, scanOnce, () => { state.lastScanAt = Date.now(); state.scanCycles++; });
  loop("vigilador", cfg.exitPollMs, watchOnce, () => { state.lastWatchAt = Date.now(); state.watchCycles++; });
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

// ───────────────────────────── Entrada ─────────────────────────────
function isMain() {
  try { return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename); } catch { return false; }
}

if (isMain()) {
  const args = process.argv.slice(2);
  if (!args.includes("--status") && !args.includes("--stop") && !args.includes("--telegram-chat-id")) enforceModeOrExit();
  if (args.includes("--worker")) runWorker();
  else if (args.includes("--daemon")) runDaemon();
  else if (args.includes("--status")) runStatus();
  else if (args.includes("--stop")) runStop();
  else if (args.includes("--telegram-chat-id")) runTelegramChatId().catch((e) => { console.log(`Error: ${redactSecrets(e?.message || e, telegramConfig().token)}`); process.exitCode = 1; });
  else runSupervisor();
}
