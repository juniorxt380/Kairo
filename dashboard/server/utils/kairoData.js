// Lectura y cálculos del panel KAIRO a partir de KAIRO_DATA_DIR (/app/data en Railway).
// Módulo puro (solo node:fs / node:path), testeable con node --test y reutilizado por las rutas Nitro.
// Regla de oro: nada inventado. Si no hay datos, se devuelven estados vacíos explícitos (null / []).
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_RULES = Object.freeze({
  entrySizeUsd: 250,
  stopLossRatio: 0.92,
  crashRatio: 0.75,
  negativeAfterMs: 60 * 60 * 1000,
  maxHoldMs: 4 * 60 * 60 * 1000,
  trailingActivatePct: 20,
  trailingFloorPct: 2.5,
  trailingDropPct: 12,
  tickStallMs: 6000,
});

const num = (v, d) => {
  if (v === undefined || v === null || String(v).trim() === "") return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isPos = (v) => isNum(v) && v > 0;
const toNum = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
export const round = (v, d = 4) => (isNum(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

/** Reglas efectivas (mismas variables que kairo.js). */
export function rulesFromEnv(env = process.env) {
  return {
    ...DEFAULT_RULES,
    entrySizeUsd: num(env.KAIRO_ENTRY_SIZE_USD, DEFAULT_RULES.entrySizeUsd),
    trailingActivatePct: num(env.KAIRO_TRAILING_ACTIVATE_PCT, DEFAULT_RULES.trailingActivatePct),
    trailingFloorPct: num(env.KAIRO_TRAILING_FLOOR_PCT, DEFAULT_RULES.trailingFloorPct),
    trailingDropPct: num(env.KAIRO_TRAILING_DROP_PCT, DEFAULT_RULES.trailingDropPct),
  };
}

export function dataPaths(dataDir, env = process.env) {
  const abs = (p, def) => (p ? (path.isAbsolute(p) ? p : path.resolve(dataDir, p)) : path.join(dataDir, def));
  return {
    dataDir,
    tradesJson: abs(env.KAIRO_BOOK_FILE, "trades.json"),
    tradesJsonl: path.join(dataDir, "trades.jsonl"),
    rejects: abs(env.KAIRO_REJECTS_FILE, "rejects.jsonl"),
    ticks: abs(env.KAIRO_TICKS_FILE, "ticks.jsonl"),
    shadow: abs(env.KAIRO_SHADOW_FILE, "shadow-tracker.json"),
    heartbeat: path.join(dataDir, "heartbeat.json"),
  };
}

// ───────────── Lectura con caché por (mtime, tamaño) para no reparsear cada 3 s ─────────────
const cache = new Map();
function statOrNull(file) {
  try { return fs.statSync(file); } catch { return null; }
}
function cached(file, kind, parse) {
  const st = statOrNull(file);
  if (!st) { cache.delete(file + "|" + kind); return { exists: false, value: null, sizeBytes: 0, mtimeMs: null }; }
  const key = file + "|" + kind;
  const hit = cache.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.res;
  const res = { exists: true, value: parse(file, st), sizeBytes: st.size, mtimeMs: st.mtimeMs };
  cache.set(key, { mtimeMs: st.mtimeMs, size: st.size, res });
  return res;
}
export function clearCache() { cache.clear(); }

/** Lee un archivo completo (o solo los últimos maxBytes) y devuelve texto. */
function readText(file, st, maxBytes) {
  if (!maxBytes || st.size <= maxBytes) return fs.readFileSync(file, "utf8");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
    const txt = buf.toString("utf8");
    const nl = txt.indexOf("\n");
    return nl >= 0 ? txt.slice(nl + 1) : ""; // descarta la primera línea parcial
  } finally { fs.closeSync(fd); }
}

/** JSONL tolerante: ignora líneas vacías o corruptas (y las cuenta). */
export function parseJsonl(text) {
  const rows = [];
  let bad = 0;
  for (const line of String(text || "").split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try { const o = JSON.parse(s); if (o && typeof o === "object") rows.push(o); else bad++; } catch { bad++; }
  }
  return { rows, bad };
}

export function readJsonl(file, { maxBytes = 64 * 1024 * 1024 } = {}) {
  const r = cached(file, "jsonl:" + maxBytes, (f, st) => parseJsonl(readText(f, st, maxBytes)));
  return { exists: r.exists, rows: r.value?.rows ?? [], badLines: r.value?.bad ?? 0, sizeBytes: r.sizeBytes, mtimeMs: r.mtimeMs };
}

export function readJson(file) {
  const r = cached(file, "json", (f) => {
    try { return { ok: true, data: JSON.parse(fs.readFileSync(f, "utf8")) }; } catch (e) { return { ok: false, error: e.message }; }
  });
  return { exists: r.exists, data: r.value?.ok ? r.value.data : null, error: r.value?.ok === false ? r.value.error : null, sizeBytes: r.sizeBytes, mtimeMs: r.mtimeMs };
}

// ───────────── Operaciones: trades.json + trades.jsonl sin duplicar ─────────────
const tradeId = (t) => (t?.tradeId ?? t?.id ?? null);
const tsOf = (t) => Math.max(num(t?.exitTimeMs, 0), num(t?.lastValidPriceMs, 0), num(t?.updatedAtMs, 0), num(t?.tsMs, 0), num(t?.entryTimeMs, 0));

/** Une dos registros del mismo trade: gana el cerrado; a igual estado, el más reciente. Los campos se fusionan. */
function mergeTrade(a, b) {
  if (!a) return { ...b };
  const aClosed = a.status === "closed", bClosed = b.status === "closed";
  if (aClosed && !bClosed) return { ...b, ...a };
  if (bClosed && !aClosed) return { ...a, ...b };
  return tsOf(b) >= tsOf(a) ? { ...a, ...b } : { ...b, ...a };
}

/** Normaliza: id, shadow boolean y números. */
function normTrade(t) {
  const id = tradeId(t);
  return { ...t, id, shadow: t.shadow === true, status: t.status ?? (t.exitTimeMs ? "closed" : "open") };
}

export function mergeTrades(...lists) {
  const map = new Map();
  let anonymous = 0;
  for (const list of lists) for (const raw of list || []) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.type && !raw.entryPrice && !raw.status) continue; // eventos sin datos de trade
    const t = normTrade(raw);
    const key = t.id ?? "anon-" + anonymous++;
    map.set(key, mergeTrade(map.get(key), t));
  }
  return [...map.values()];
}

export function loadTrades(paths) {
  const js = readJson(paths.tradesJson);
  const jl = readJsonl(paths.tradesJsonl);
  const fromJson = Array.isArray(js.data) ? js.data : Array.isArray(js.data?.trades) ? js.data.trades : [];
  // trades.jsonl primero; trades.json (el libro atómico) se aplica después.
  const trades = mergeTrades(jl.rows, fromJson);
  return {
    trades,
    sources: {
      tradesJson: { exists: js.exists, count: fromJson.length, error: js.error },
      tradesJsonl: { exists: jl.exists, count: jl.rows.length, badLines: jl.badLines },
    },
  };
}

// ───────────── Equity curve + métricas de Brian ─────────────
export function closedTrades(trades, { shadow = false } = {}) {
  return trades
    .filter((t) => t.status === "closed" && (t.shadow === true) === shadow && isNum(toNum(t.resultUsd)))
    .sort((a, b) => num(a.exitTimeMs, 0) - num(b.exitTimeMs, 0));
}

export function buildEquityCurve(trades, { startEquityUsd = 0 } = {}) {
  const closed = closedTrades(trades);
  let equity = startEquityUsd, peak = startEquityUsd, maxDd = 0;
  const points = closed.map((t, i) => {
    const pnl = toNum(t.resultUsd);
    equity += pnl;
    peak = Math.max(peak, equity);
    const dd = equity - peak;
    maxDd = Math.min(maxDd, dd);
    return {
      i: i + 1, tsMs: num(t.exitTimeMs, null), tradeId: t.id, symbol: t.symbol ?? null, exitReason: t.exitReason ?? null,
      pnlUsd: round(pnl, 2), equityUsd: round(equity, 2), peakUsd: round(peak, 2), drawdownUsd: round(dd, 2),
      drawdownPct: peak > 0 ? round((dd / peak) * 100, 2) : null,
    };
  });
  return { startEquityUsd, points, finalEquityUsd: round(equity, 2), maxDrawdownUsd: round(maxDd, 2), count: points.length };
}

export function brianMetrics(trades) {
  const closed = closedTrades(trades);
  const green = closed.filter((t) => toNum(t.resultUsd) > 0);
  const red = closed.filter((t) => toNum(t.resultUsd) <= 0);
  const net = closed.reduce((s, t) => s + toNum(t.resultUsd), 0);
  const gaps = closed.map((t) => toNum(t.stopGapPct ?? t.exitDetails?.stopGapPct)).filter(isNum);
  const sumG = green.reduce((s, t) => s + toNum(t.resultUsd), 0);
  const sumR = red.reduce((s, t) => s + toNum(t.resultUsd), 0);
  const byReason = {};
  for (const t of closed) byReason[t.exitReason ?? "desconocido"] = (byReason[t.exitReason ?? "desconocido"] || 0) + 1;
  return {
    closedCount: closed.length,
    winRate: closed.length ? round((green.length / closed.length) * 100, 2) : null,
    netPnlUsd: closed.length ? round(net, 2) : null,
    greenCount: green.length,
    redCount: red.length,
    greenRedRatio: red.length ? round(green.length / red.length, 3) : null,
    avgWinUsd: green.length ? round(sumG / green.length, 2) : null,
    avgLossUsd: red.length ? round(sumR / red.length, 2) : null,
    profitFactor: sumR < 0 ? round(sumG / Math.abs(sumR), 3) : null,
    stopGapCount: gaps.length,
    avgStopGapPct: gaps.length ? round(gaps.reduce((s, g) => s + g, 0) / gaps.length, 4) : null,
    // brecha máxima = la de mayor magnitud (con su signo; negativa = se ejecutó por debajo del stop)
    maxStopGapPct: gaps.length ? gaps.reduce((m, g) => (Math.abs(g) > Math.abs(m) ? g : m), 0) : null,
    exitReasons: byReason,
  };
}

// ───────────── Ticks ─────────────
export function loadTicks(paths, { limit = 50 } = {}) {
  const r = readJsonl(paths.ticks, { maxBytes: 512 * 1024 });
  const rows = r.rows.filter((t) => t.tradeId !== undefined && isNum(toNum(t.tsMs)));
  const lastByTrade = new Map();
  let lastTickAt = null;
  for (const t of rows) {
    const ts = toNum(t.tsMs);
    if (lastTickAt === null || ts > lastTickAt) lastTickAt = ts;
    const prev = lastByTrade.get(t.tradeId);
    if (!prev || ts >= toNum(prev.tsMs)) lastByTrade.set(t.tradeId, t);
  }
  const recent = rows.slice(-limit).reverse().map((t) => ({
    tradeId: t.tradeId, tsMs: toNum(t.tsMs), price: isNum(toNum(t.price)) ? toNum(t.price) : null, poolSol: isNum(toNum(t.poolSol)) ? toNum(t.poolSol) : null,
    source: t.source ?? null, stale: t.stale === true, rpcUsed: t.rpcUsed ?? null, shadow: t.shadow === true, error: t.error ?? null,
  }));
  return { exists: r.exists, sizeBytes: r.sizeBytes, lastTickAt, recent, lastByTrade };
}

export function computeTickStall({ openPositions, lastTickAt, nowMs = Date.now(), stallMs = DEFAULT_RULES.tickStallMs }) {
  const total = openPositions?.total ?? 0;
  if (!total) return { tickStall: false, tickAgeMs: lastTickAt ? nowMs - lastTickAt : null, reason: "sin_posiciones_abiertas" };
  if (!isNum(lastTickAt)) return { tickStall: true, tickAgeMs: null, reason: "sin_ticks_con_posiciones_abiertas" };
  const age = nowMs - lastTickAt;
  return { tickStall: age > stallMs, tickAgeMs: age, reason: age > stallMs ? "tick_mayor_a_" + stallMs + "ms" : "ok" };
}

// ───────────── Posiciones abiertas ─────────────
function trailingStopPrice(entry, peak, rules) {
  return Math.max(entry * (1 + rules.trailingFloorPct / 100), (peak ?? entry) * (1 - rules.trailingDropPct / 100));
}

export function openPositionsView(trades, shadows, lastByTrade, { nowMs = Date.now(), rules = DEFAULT_RULES } = {}) {
  const open = mergeTrades(trades.filter((t) => t.status === "open"), (shadows || []).filter((s) => s.status === "open").map((s) => ({ ...s, shadow: true })));
  return open.map((t) => {
    const entry = toNum(t.entryPrice);
    const tick = lastByTrade?.get(t.id);
    const tickPrice = tick && tick.stale !== true && isPos(toNum(tick.price)) ? toNum(tick.price) : null;
    const current = tickPrice ?? (isPos(toNum(t.lastPrice)) ? toNum(t.lastPrice) : null);
    const peak = Math.max(...[toNum(t.peakPrice), toNum(t.maxPrice), entry, current].filter(isPos));
    const pnlPct = isPos(entry) && isPos(current) ? ((current / entry - 1) * 100) : null;
    const trailingActive = t.trailingActivated === true || (isPos(entry) && ((peak / entry - 1) * 100) >= rules.trailingActivatePct);
    const trailingStop = trailingActive && isPos(entry) ? (isPos(toNum(t.trailingStopPrice)) ? toNum(t.trailingStopPrice) : trailingStopPrice(entry, peak, rules)) : null;
    const stop8 = isPos(entry) ? entry * rules.stopLossRatio : null;
    const crash = isPos(entry) ? entry * rules.crashRatio : null;
    const entryMs = num(t.entryTimeMs, null);
    const elapsedMs = isNum(entryMs) ? nowMs - entryMs : null;
    const sizeUsd = num(t.sizeUsd, rules.entrySizeUsd);
    return {
      id: t.id, symbol: t.symbol ?? null, contract: t.contract ?? null, poolAddress: t.poolAddress ?? null, shadow: t.shadow === true,
      flags: t.flags ?? [], priceUnit: t.priceUnit ?? null, sizeUsd,
      entryPrice: isPos(entry) ? entry : null, entryTimeMs: entryMs,
      currentPrice: current, currentPriceSource: tickPrice ? "tick" : current ? "trade.lastPrice" : null, lastTickAt: tick ? toNum(tick.tsMs) : null,
      pnlPct: round(pnlPct, 3), pnlUsd: isNum(pnlPct) ? round((sizeUsd * pnlPct) / 100, 2) : null,
      peakPrice: isPos(peak) ? peak : null,
      trailing: { active: trailingActive, stopPrice: trailingStop, distancePct: trailingStop && current ? round((current / trailingStop - 1) * 100, 3) : null, activatePct: rules.trailingActivatePct, dropPct: rules.trailingDropPct, floorPct: rules.trailingFloorPct },
      stop8: { price: stop8, distancePct: stop8 && current ? round((current / stop8 - 1) * 100, 3) : null, armed: !trailingActive, source: t.priceUnit === "SOL_PER_TOKEN" ? "on-chain (pool solVault/tokenVault)" : "precio del trade" },
      emergency25: { price: crash, distancePct: crash && current ? round((current / crash - 1) * 100, 3) : null },
      time: {
        elapsedMs,
        toNegativeCutMs: isNum(entryMs) ? Math.max(0, entryMs + rules.negativeAfterMs - nowMs) : null,
        negativeCutApplies: isNum(pnlPct) ? pnlPct < 0 : null,
        toMaxHoldMs: isNum(entryMs) ? Math.max(0, entryMs + rules.maxHoldMs - nowMs) : null,
      },
    };
  }).sort((a, b) => num(b.entryTimeMs, 0) - num(a.entryTimeMs, 0));
}

// ───────────── Rechazos por bandera ─────────────
export const FLAG_GROUPS = Object.freeze({
  NO_PUMP_SUFFIX: "pump", NOT_PUMP_CONTRACT: "pump",
  ACCEL_GE_12: "accel12x", ACCEL_CAPPED_12X: "accel12x",
  SAME_SLOT_ABSORB_GE_80PCT: "antirug_l2", UNOFFICIAL_MIGRATOR_SOL_IN_GE_500: "antirug_l2", UNOFFICIAL_MIGRATOR_CURVE_SWEEP_GE_75PCT: "antirug_l2",
  BUYER_COSIGNED_CREATE: "antirug_l2", TOP1_HOLDER_GT_50PCT: "antirug_l2", ANTIRUG_BLOCKED: "antirug_l2",
  ANTIRUG_UNVERIFIED_RETRY: "rpc", RPC_DEGRADED_NO_BUY: "rpc", AUDIT_LATENCY_GT_8S: "rpc", RPC_ERROR: "rpc", ONCHAIN_DATA_MISSING: "rpc",
});
export const FLAG_LABELS = Object.freeze({
  NO_PUMP_SUFFIX: "Sin sufijo pump", NOT_PUMP_CONTRACT: "No es contrato pump",
  ACCEL_GE_12: "Aceleración ≥ 12×", ACCEL_CAPPED_12X: "Aceleración tope 12×",
  SAME_SLOT_ABSORB_GE_80PCT: "Absorción mismo slot ≥ 80 %", UNOFFICIAL_MIGRATOR_SOL_IN_GE_500: "Migrador no oficial (SOL ≥ 500)",
  UNOFFICIAL_MIGRATOR_CURVE_SWEEP_GE_75PCT: "Barrido de curva (curveSweepPct ≥ 75 %)", BUYER_COSIGNED_CREATE: "Co-firma del creador",
  TOP1_HOLDER_GT_50PCT: "Top-1 holder > 50 %", ANTIRUG_BLOCKED: "antiRug capa 2 (bloqueo)",
});
/** Banderas que el panel muestra siempre (con 0 si aún no hay rechazos), por pedido de Junior/Brian. */
export const SPOTLIGHT_FLAGS = Object.freeze(["NO_PUMP_SUFFIX", "ACCEL_GE_12", "SAME_SLOT_ABSORB_GE_80PCT", "UNOFFICIAL_MIGRATOR_SOL_IN_GE_500", "BUYER_COSIGNED_CREATE", "UNOFFICIAL_MIGRATOR_CURVE_SWEEP_GE_75PCT"]);

export function flagGroup(flag) {
  if (FLAG_GROUPS[flag]) return FLAG_GROUPS[flag];
  if (/^UNOFFICIAL_MIGRATOR/.test(flag) || /CURVE_SWEEP|COSIGN|SAME_SLOT/.test(flag)) return "antirug_l2";
  if (/PUMP_SUFFIX|NOT_PUMP/.test(flag)) return "pump";
  if (/ACCEL.*12/.test(flag)) return "accel12x";
  return "otros";
}
const flagsOf = (r) => [...new Set([...(r.reasons || (r.reason ? [r.reason] : [])), ...(r.flags || [])])].filter(Boolean);

/**
 * Agrupa rechazos por bandera. "Ahorrado" = −(P&L hipotético de entrar con entrySizeUsd al precio de referencia).
 * Positivo = pérdida evitada; negativo = costo de oportunidad. Solo se suma lo que tiene seguimiento real.
 * Prioridad del resultado por rechazo: compra sombra cerrada > seguimiento +24 h > seguimiento +15 m.
 */
export function rejectsByFlag(rejectRows, shadowState, shadowsAll, { entrySizeUsd = DEFAULT_RULES.entrySizeUsd } = {}) {
  const rejects = rejectRows.filter((r) => r.type === "REJECT" || (!r.type && (r.reason || r.reasons)));
  const fu = new Map(); // rejectId → { "15m": res, "24h": res }
  for (const r of rejectRows) if (r.type === "FOLLOWUP" && r.rejectId) {
    const m = fu.get(r.rejectId) ?? {};
    m[r.horizon] = r;
    fu.set(r.rejectId, m);
  }
  for (const f of shadowState?.followups || []) {
    const m = fu.get(f.id) ?? {};
    if (f.followup15m && !m["15m"]) m["15m"] = f.followup15m;
    if (f.followup24h && !m["24h"]) m["24h"] = f.followup24h;
    if (Object.keys(m).length) fu.set(f.id, m);
  }
  const shadowByPool = new Map();
  for (const s of shadowsAll || []) if (s.poolAddress) shadowByPool.set(s.poolAddress, s);

  const byFlag = new Map();
  const ensure = (flag) => {
    if (!byFlag.has(flag)) byFlag.set(flag, { flag, label: FLAG_LABELS[flag] ?? flag, group: flagGroup(flag), count: 0, lastTsMs: null, withFollowup15m: 0, withFollowup24h: 0, withShadow: 0, withOutcome: 0, savedUsd: 0, savedUsd15m: 0, savedUsd24h: 0, savedUsdShadow: 0, losersAvoided: 0, winnersMissed: 0, avgReturn15mPct: null, avgReturn24hPct: null, _r15: [], _r24: [] });
    return byFlag.get(flag);
  };
  for (const f of SPOTLIGHT_FLAGS) ensure(f);
  let totalSaved = 0, withOutcome = 0;
  const recent = [];
  for (const r of rejects) {
    const flags = flagsOf(r);
    const m = fu.get(r.id) ?? {};
    const r15 = isNum(toNum(m["15m"]?.returnPct)) ? toNum(m["15m"].returnPct) : null;
    const r24 = isNum(toNum(m["24h"]?.returnPct)) ? toNum(m["24h"].returnPct) : null;
    const sh = r.poolAddress ? shadowByPool.get(r.poolAddress) : null;
    const shadowClosed = sh && sh.status === "closed" && isNum(toNum(sh.resultUsd)) && (!isNum(toNum(sh.entryTimeMs)) || toNum(sh.entryTimeMs) >= toNum(r.tsMs) - 60000);
    let outcomeUsd = null, outcomeSource = null;
    if (shadowClosed) { outcomeUsd = -toNum(sh.resultUsd); outcomeSource = "sombra"; }
    else if (r24 !== null) { outcomeUsd = -(entrySizeUsd * r24) / 100; outcomeSource = "+24h"; }
    else if (r15 !== null) { outcomeUsd = -(entrySizeUsd * r15) / 100; outcomeSource = "+15m"; }
    if (outcomeUsd !== null) { totalSaved += outcomeUsd; withOutcome++; }
    for (const flag of flags) {
      const s = ensure(flag);
      s.count++;
      s.lastTsMs = Math.max(s.lastTsMs ?? 0, num(r.tsMs, 0)) || null;
      if (r15 !== null) { s.withFollowup15m++; s.savedUsd15m += -(entrySizeUsd * r15) / 100; s._r15.push(r15); }
      if (r24 !== null) { s.withFollowup24h++; s.savedUsd24h += -(entrySizeUsd * r24) / 100; s._r24.push(r24); }
      if (shadowClosed) { s.withShadow++; s.savedUsdShadow += -toNum(sh.resultUsd); }
      if (outcomeUsd !== null) { s.withOutcome++; s.savedUsd += outcomeUsd; if (outcomeUsd > 0) s.losersAvoided++; else s.winnersMissed++; }
    }
    recent.push({ id: r.id ?? null, tsMs: num(r.tsMs, null), symbol: r.symbol ?? null, contract: r.contract ?? null, poolAddress: r.poolAddress ?? null, flags, refPrice: r.refPrice ?? null, return15mPct: r15, return24hPct: r24, outcomeUsd: round(outcomeUsd, 2), outcomeSource });
  }
  const avg = (a) => (a.length ? round(a.reduce((x, y) => x + y, 0) / a.length, 3) : null);
  const groupsOrder = { pump: 0, accel12x: 1, antirug_l2: 2, rpc: 3, otros: 4 };
  const flags = [...byFlag.values()].map(({ _r15, _r24, ...s }) => ({
    ...s,
    avgReturn15mPct: avg(_r15), avgReturn24hPct: avg(_r24),
    savedUsd: s.withOutcome ? round(s.savedUsd, 2) : null,
    savedUsd15m: s.withFollowup15m ? round(s.savedUsd15m, 2) : null,
    savedUsd24h: s.withFollowup24h ? round(s.savedUsd24h, 2) : null,
    savedUsdShadow: s.withShadow ? round(s.savedUsdShadow, 2) : null,
    savedBasis: s.withOutcome ? "real (seguimiento/sombra sobre $" + entrySizeUsd + ")" : "sin seguimiento todavía",
  })).sort((a, b) => (groupsOrder[a.group] ?? 9) - (groupsOrder[b.group] ?? 9) || b.count - a.count);
  const groups = {};
  for (const f of flags) {
    const g = (groups[f.group] ??= { group: f.group, count: 0 });
    g.count += f.count;
  }
  return {
    totalRejects: rejects.length,
    rejectsWithOutcome: withOutcome,
    totalSavedUsd: withOutcome ? round(totalSaved, 2) : null,
    entrySizeUsd,
    flags,
    groups: Object.values(groups),
    recent: recent.slice(-25).reverse(),
  };
}

// ───────────── Compras sombra de las bloqueadas ─────────────
export function shadowView(shadowState, trades, lastByTrade, { entrySizeUsd = DEFAULT_RULES.entrySizeUsd } = {}) {
  const all = mergeTrades((trades || []).filter((t) => t.shadow === true), (shadowState?.shadows || []).map((s) => ({ ...s, shadow: true })));
  const rows = all.map((s) => {
    const entry = toNum(s.entryPrice);
    const tick = lastByTrade?.get(s.id);
    const follow = s.status === "closed" ? toNum(s.exitPrice) : (tick && !tick.stale && isPos(toNum(tick.price)) ? toNum(tick.price) : toNum(s.lastPrice));
    const pct = isPos(entry) && isPos(follow) ? (follow / entry - 1) * 100 : null;
    const sizeUsd = num(s.sizeUsd, entrySizeUsd);
    const closed = s.status === "closed";
    const resultUsd = closed && isNum(toNum(s.resultUsd)) ? toNum(s.resultUsd) : isNum(pct) ? (sizeUsd * pct) / 100 : null;
    return {
      id: s.id, symbol: s.symbol ?? null, contract: s.contract ?? null, poolAddress: s.poolAddress ?? null, flags: s.flags ?? [], status: closed ? "closed" : "open",
      entryPrice: isPos(entry) ? entry : null, entryTimeMs: num(s.entryTimeMs, null), followPrice: isPos(follow) ? follow : null,
      followSource: closed ? "exitPrice" : tick && !tick.stale ? "tick" : "lastPrice",
      resultPct: closed && isNum(toNum(s.resultPct)) ? round(toNum(s.resultPct), 3) : round(pct, 3),
      resultUsd: round(resultUsd, 2), estimated: !closed,
      exitReason: s.exitReason ?? null, exitTimeMs: num(s.exitTimeMs, null), mfePct: s.mfePct ?? null, maePct: s.maePct ?? null,
    };
  }).sort((a, b) => num(b.entryTimeMs, 0) - num(a.entryTimeMs, 0));
  const perFlag = new Map();
  for (const r of rows) for (const f of r.flags.length ? r.flags : ["SIN_BANDERA"]) {
    const p = perFlag.get(f) ?? { flag: f, label: FLAG_LABELS[f] ?? f, opened: 0, closed: 0, wins: 0, losses: 0, realizedUsd: 0, unrealizedUsd: 0, hasRealized: false, hasUnrealized: false };
    p.opened++;
    if (r.status === "closed") { p.closed++; if (r.resultUsd > 0) p.wins++; else p.losses++; if (isNum(r.resultUsd)) { p.realizedUsd += r.resultUsd; p.hasRealized = true; } }
    else if (isNum(r.resultUsd)) { p.unrealizedUsd += r.resultUsd; p.hasUnrealized = true; }
    perFlag.set(f, p);
  }
  const flags = [...perFlag.values()].map(({ hasRealized, hasUnrealized, ...p }) => ({
    ...p,
    realizedUsd: hasRealized ? round(p.realizedUsd, 2) : null,
    unrealizedUsd: hasUnrealized ? round(p.unrealizedUsd, 2) : null,
    // costo real de la bandera: P&L sombra realizado > 0 = oportunidad perdida (costo); < 0 = pérdida evitada (ahorro)
    flagCostUsd: hasRealized ? round(p.realizedUsd, 2) : null,
    interpretation: hasRealized ? (p.realizedUsd > 0 ? "costo_de_oportunidad" : "perdida_evitada") : null,
  })).sort((a, b) => b.opened - a.opened);
  return {
    openCount: rows.filter((r) => r.status === "open").length,
    closedCount: rows.filter((r) => r.status === "closed").length,
    rows: rows.slice(0, 100),
    flags,
    trackerFlagStats: shadowState?.flagStats ?? null,
    pendingFollowups: Array.isArray(shadowState?.followups) ? shadowState.followups.reduce((n, f) => n + (f.followup15m ? 0 : 1) + (f.followup24h ? 0 : 1), 0) : null,
  };
}

// ───────────── Salud ─────────────
export function readHeartbeat(paths, { nowMs = Date.now(), staleMs = 120000 } = {}) {
  const hb = readJson(paths.heartbeat);
  if (!hb.data) return { exists: hb.exists, data: null, ageMs: null, fresh: false };
  const upd = num(hb.data.updatedAtMs, hb.mtimeMs);
  const ageMs = isNum(upd) ? nowMs - upd : null;
  return { exists: true, data: hb.data, ageMs, fresh: isNum(ageMs) && ageMs <= staleMs };
}

/** Vista normalizada del /health (worker o heartbeat) para la sección 6. Preserva el objeto crudo aparte. */
export function healthView(health, { source = null, dashboardUptimeSec = null } = {}) {
  const h = health || {};
  const cb = h.rpc?.circuitBreaker ?? h.circuitBreaker ?? null;
  return {
    source,
    ok: h.ok === true,
    status: h.status ?? null,
    mode: h.mode ?? null,
    telegramConfigured: h.telegramConfigured ?? null,
    heliusConfigured: h.heliusConfigured ?? h.rpc?.heliusConfigured ?? null,
    circuitBreaker: cb ? { state: cb.state ?? null, consecutiveFailures: cb.consecutiveFailures ?? null, trips: cb.trips ?? null, noBuy: cb.noBuy ?? h.noBuy ?? null, lastTripReason: cb.lastTripReason ?? null } : null,
    rpc: h.rpc ? { primary: h.rpc.primary ?? null, fallback: h.rpc.fallback ?? null, wsConfigured: h.rpc.wsConfigured ?? null, wsActive: h.rpc.wsActive ?? h.rpc.ws?.active ?? null, calls: h.rpc.calls ?? null, failures: h.rpc.failures ?? null, fallbackUsed: h.rpc.fallbackUsed ?? null, lastRpcUsed: h.rpc.lastRpcUsed ?? null, lastLatencyMs: h.rpc.lastLatencyMs ?? null, lastError: h.rpc.lastError ?? null, callsLastMin: h.rpc.callsLastMin ?? null, budgetPerMin: h.rpc.budgetPerMin ?? null, rateLimit429Count: h.rpc.rateLimit429Count ?? null, deferredLow: h.rpc.deferredLow ?? null, wsReverifyMs: h.rpc.wsReverifyMs ?? null } : null,
    rpcDegraded: h.rpcDegraded ?? null,
    noBuy: h.noBuy ?? null,
    noBuyWindowNow: h.noBuyWindowNow ?? null,
    followupsDroppedOverCap: h.followupsDroppedOverCap ?? null,
    rejectsCount: h.rejectsCount ?? null,
    pendingFollowups: h.pendingFollowups ?? null,
    ticksWritten: h.ticksWritten ?? h.persistence?.ticksWritten ?? null,
    restarts: h.restarts ?? null,
    uptimeSec: h.uptimeSec ?? null,
    startedAt: h.startedAt ?? null,
    heartbeatFresh: h.heartbeatFresh ?? null,
    heartbeatAgeSec: h.heartbeatAgeSec ?? null,
    lastScanAt: h.lastScanAt ?? null,
    lastError: h.lastError ?? null,
    updatedAtMs: h.updatedAtMs ?? null,
    dashboardUptimeSec,
  };
}

/** Normaliza openPositions del /health: kairo.js antiguo lo daba como arreglo; Brian lo pidió como { paper, shadow, total }. */
export function openCountsFrom(positions) {
  const paper = positions.filter((p) => !p.shadow).length;
  const shadow = positions.filter((p) => p.shadow).length;
  return { paper, shadow, total: paper + shadow };
}

// ───────────── Secretos / variables ─────────────
export const SENSITIVE_RE = /(TOKEN|KEY|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|AUTH)/i;
/** URLs que suelen llevar la clave embebida (p. ej. ?api-key=) se tratan como secretas aunque el nombre no lo diga. */
export const URL_SECRET_VARS = Object.freeze(["HELIUS_RPC_URL", "HELIUS_WS_URL", "FALLBACK_RPC_URL", "KAIRO_SOLANA_RPC_URL", "KAIRO_PUBLIC_SOLANA_RPC_URL", "DATABASE_URL"]);
export const MASK = "••••••••";
/** Identificadores que no son claves pero no deben salir en el endpoint público (ronda 2: el chat de Telegram). */
export const PRIVATE_ID_VARS = Object.freeze(["TELEGRAM_CHAT_ID"]);

export function isSensitive(name, value) {
  if (SENSITIVE_RE.test(name)) return true;
  if (URL_SECRET_VARS.includes(name)) return true;
  if (PRIVATE_ID_VARS.includes(name)) return true;
  if (typeof value === "string" && /(api[-_]?key|token|secret|password)=|\/\/[^/\s:@]+:[^/\s@]+@/i.test(value)) return true;
  return false;
}

/** Variables operativas visibles/editables en el panel (orden de presentación). */
export const OPERATIONAL_VARS = Object.freeze([
  "KAIRO_MODE", "KAIRO_DATA_DIR", "PORT", "KAIRO_WORKER_HEALTH_PORT", "TELEGRAM_CHAT_ID", "TELEGRAM_BOT_TOKEN",
  "HELIUS_API_KEY", "HELIUS_RPC_URL", "HELIUS_WS_URL", "FALLBACK_RPC_URL", "KAIRO_OFFICIAL_MIGRATORS",
  "KAIRO_ENTRY_SIZE_USD", "KAIRO_MIN_LIQUIDITY_USD", "KAIRO_MAX_OPEN", "KAIRO_EXIT_POLL_MS", "KAIRO_SCAN_INTERVAL_MS",
  "KAIRO_TRAILING_ACTIVATE_PCT", "KAIRO_TRAILING_DROP_PCT", "KAIRO_TRAILING_FLOOR_PCT", "KAIRO_ONLY_PUMP_SUFFIX",
  "KAIRO_RPC_TIMEOUT_MS", "KAIRO_BLIND_EXIT_MS", "KAIRO_NO_BUY_START_HOUR", "KAIRO_NO_BUY_END_HOUR",
  "KAIRO_ADMIN_KEY", "RAILWAY_API_TOKEN",
]);
/** Editables vía panel (Railway variableUpsert). Fuera de esta lista se rechaza. Rutas de datos y puertos no se tocan desde la web. */
export const EDITABLE_VARS = Object.freeze(OPERATIONAL_VARS.filter((v) => !["KAIRO_DATA_DIR", "PORT", "KAIRO_WORKER_HEALTH_PORT", "KAIRO_ADMIN_KEY", "RAILWAY_API_TOKEN"].includes(v)));

export function describeVar(name, env = process.env) {
  const raw = env[name];
  const configured = raw !== undefined && String(raw) !== "";
  if (isSensitive(name, raw)) return { name, sensitive: true, configured, masked: configured ? MASK : null, editable: EDITABLE_VARS.includes(name) };
  return { name, sensitive: false, configured, value: configured ? String(raw) : null, editable: EDITABLE_VARS.includes(name) };
}

export function listVars(env = process.env) {
  return OPERATIONAL_VARS.map((n) => describeVar(n, env));
}

// ───────────── Payload consolidado ─────────────
export function buildDashboard({ dataDir, env = process.env, health = null, healthSource = null, nowMs = Date.now(), dashboardUptimeSec = null } = {}) {
  const rules = rulesFromEnv(env);
  const paths = dataPaths(dataDir, env);
  const { trades, sources } = loadTrades(paths);
  const rej = readJsonl(paths.rejects);
  const sh = readJson(paths.shadow);
  const shadowState = sh.data && typeof sh.data === "object" ? sh.data : null;
  const ticks = loadTicks(paths, { limit: 50 });
  const positions = openPositionsView(trades, shadowState?.shadows, ticks.lastByTrade, { nowMs, rules });
  const counts = openCountsFrom(positions);
  const hbLastTick = num(health?.lastTickAt, null);
  const lastTickAt = Math.max(ticks.lastTickAt ?? -Infinity, isNum(hbLastTick) ? hbLastTick : -Infinity);
  const stall = computeTickStall({ openPositions: counts, lastTickAt: isFinite(lastTickAt) ? lastTickAt : null, nowMs, stallMs: rules.tickStallMs });
  const shadowsAll = mergeTrades((trades || []).filter((t) => t.shadow === true), shadowState?.shadows || []);
  return {
    generatedAtMs: nowMs,
    dataDir,
    rules,
    files: {
      ...sources,
      rejectsJsonl: { exists: rej.exists, lines: rej.rows.length, badLines: rej.badLines, sizeBytes: rej.sizeBytes },
      ticksJsonl: { exists: ticks.exists, sizeBytes: ticks.sizeBytes },
      shadowTracker: { exists: sh.exists, error: sh.error, updatedAtMs: shadowState?.updatedAtMs ?? null },
    },
    equity: buildEquityCurve(trades, { startEquityUsd: num(env.KAIRO_START_EQUITY_USD, 0) }),
    rejects: rejectsByFlag(rej.rows, shadowState, shadowsAll, { entrySizeUsd: rules.entrySizeUsd }),
    positions,
    ticks: {
      lastTickAt: isFinite(lastTickAt) ? lastTickAt : null,
      openPositions: counts,
      tickStall: stall.tickStall || (health?.tickStall === true && counts.total > 0),
      tickAgeMs: stall.tickAgeMs,
      reason: stall.reason,
      stallMs: rules.tickStallMs,
      recent: ticks.recent,
      workerReported: health ? { lastTickAt: health.lastTickAt ?? null, openPositions: Array.isArray(health.openPositions) ? { total: health.openPositions.length } : health.openPositions ?? null, tickStall: health.tickStall ?? null } : null,
    },
    shadow: shadowView(shadowState, trades, ticks.lastByTrade, { entrySizeUsd: rules.entrySizeUsd }),
    health: healthView(health, { source: healthSource, dashboardUptimeSec }),
    metrics: brianMetrics(trades),
    shadowMetrics: brianMetrics(trades.filter((t) => t.shadow).map((t) => ({ ...t, shadow: false })).concat((shadowState?.shadows || []).filter((s) => !trades.some((t) => t.id === s.id)).map((s) => ({ ...s, shadow: false })))),
  };
}
