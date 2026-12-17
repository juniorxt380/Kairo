import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileP = promisify(execFile);
import { fileURLToPath } from "node:url";
import {
  RULES, bogotaHour, isNoBuyWindow, computeAcceleration, checkAcceleration, checkLiquidity,
  checkPriceSinceAlert, checkPoolDate, checkPoolAge, checkSchedule, checkNoRebuy, checkDiscards,
  evaluateEntry, createTrade, evaluateExit, loadBook, saveBook, computeResult, toBogotaISO,
} from "../kairo.js";

const KAIRO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "kairo.js");
const MIN = 60_000;
const H = 60 * MIN;
// Hora UTC que corresponde a una hora de Bogotá (UTC-5) un día cualquiera.
const bog = (hh, mm = 0) => Date.UTC(2026, 11, 3, hh + 5, mm); // 3 dic 2026
const NOON = bog(12, 0);

const goodCandidate = (over = {}) => ({
  contract: "9xAbCdEf1234567890GhIjKlMnOpQrStUvWxYz11pump",
  symbol: "TEST",
  poolAddress: "0xpool1",
  chainId: "base",
  priceUsd: 1,
  alertPrice: 1,
  liquidityUsd: 100_000,
  priceNative: 0.005, poolSol: 350, // SOL/USD = 1 / 0,005 = 200 → realLiqUsd = 350 × 2 × 200 = $140.000
  vol5m: 500, vol1h: 1200, // 5×
  dexScreenerPoolCreatedAt: NOON - 3 * H,
  priceChange5mPct: 5,
  priceChange1hPct: 20,
  launcherBlocked: false,
  m5Buys: 20, m5Sells: 5, // flujo comprador 80 %
  ...over,
});

// ───────── Aceleración
test("aceleración: 2,5× (antes pasaba) se rechaza", () => {
  const r = checkAcceleration(250, 1200);
  assert.equal(r.acceleration, 2.5);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "ACCELERATION_BELOW_4X");
});
test("aceleración: 3,99× se rechaza, 4,0× y 11,99× se aceptan", () => {
  assert.equal(checkAcceleration(399, 1200).ok, false);
  const a4 = checkAcceleration(400, 1200);
  assert.equal(a4.ok, true); assert.equal(a4.acceleration, 4);
  const a1199 = checkAcceleration(1199, 1200);
  assert.equal(a1199.ok, true); assert.equal(a1199.acceleration, 11.99);
});
test("aceleración: 12,00× falso (vol5m === vol1h) y 15× se rechazan", () => {
  const fake = checkAcceleration(1000, 1000);
  assert.equal(fake.acceleration, 12);
  assert.equal(fake.ok, false);
  assert.equal(fake.reason, "ACCEL_CAPPED_12X");
  const a15 = checkAcceleration(1500, 1200);
  assert.equal(a15.acceleration, 15);
  assert.equal(a15.reason, "ACCEL_CAPPED_12X");
  assert.equal(checkAcceleration(1300, 1200).ok, false); // vol5m > vol1h
});
test("aceleración: ráfaga de 5 min sin volumen de hora (0, null, undefined) se rechaza", () => {
  for (const v of [0, null, undefined, NaN, -5]) {
    const r = checkAcceleration(5000, v);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "NO_HOURLY_VOLUME_BASELINE");
    assert.ok(Number.isNaN(computeAcceleration(5000, v)));
    assert.equal(evaluateEntry(goodCandidate({ vol5m: 5000, vol1h: v }), { nowMs: NOON }).pass, false);
  }
  assert.equal(checkAcceleration(0, 1200).reason, "NO_5M_VOLUME");
});

// ───────── Liquidez
test("liquidez: piso $100.000 sobre realLiqUsd (poolSol × 2 × SOL/USD): $99.999,99 se rechaza, $100.000 se acepta", () => {
  assert.equal(checkLiquidity(99_999.99).ok, false);
  assert.equal(checkLiquidity(99_999.99).reason, "LIQUIDITY_BELOW_100K_REAL");
  const r = checkLiquidity(100_000);
  assert.equal(r.ok, true);
  assert.equal(r.minLiquidityUsd, 100_000);
  // DexScreener dice $500k pero el pool real solo tiene 200 SOL × 2 × $200 = $80.000 ⇒ se rechaza (DexScreener nunca decide)
  const ev = evaluateEntry(goodCandidate({ liquidityUsd: 500_000, poolSol: 200 }), { nowMs: NOON });
  assert.ok(ev.reasons.includes("LIQUIDITY_BELOW_100K_REAL"));
  assert.equal(ev.metrics.executionControl.realLiqUsd, 80_000);
  assert.equal(ev.metrics.executionControl.dsLiquidityUsd, 500_000);
  // realLiqUsd on-chain (auditoría) manda sobre el prefiltro de DexScreener
  assert.equal(evaluateEntry(goodCandidate({ poolSol: 10, realLiqUsd: 150_000 }), { nowMs: NOON }).pass, true);
  assert.equal(checkLiquidity(undefined).ok, false);
});

// ───────── Precio desde la alerta
test("precio desde alerta: +2% rechazado, +1,99% aceptado, -10% rechazado, -9,99% aceptado", () => {
  assert.equal(checkPriceSinceAlert(1.02, 1).reason, "PRICE_UP_2PCT_SINCE_ALERT");
  assert.equal(checkPriceSinceAlert(1.0199, 1).ok, true);
  assert.equal(checkPriceSinceAlert(0.9, 1).reason, "PRICE_DOWN_10PCT_SINCE_ALERT");
  assert.equal(checkPriceSinceAlert(0.9001, 1).ok, true);
  assert.equal(checkPriceSinceAlert(1, null).reason, "MISSING_ALERT_PRICE");
});

// ───────── Fecha y edad del pool
test("pool sin fecha de DexScreener se rechaza aunque Gecko traiga fecha (Gecko NO rellena)", () => {
  for (const v of [undefined, null, "", 0]) {
    const r = checkPoolDate({ dexScreenerPoolCreatedAt: v, geckoPoolCreatedAt: NOON - 5 * H });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "MISSING_DEXSCREENER_POOL_DATE");
  }
  const c = goodCandidate({ dexScreenerPoolCreatedAt: undefined, geckoPoolCreatedAt: NOON - 5 * H });
  const ev = evaluateEntry(c, { nowMs: NOON });
  assert.equal(ev.pass, false);
  assert.ok(ev.reasons.includes("MISSING_DEXSCREENER_POOL_DATE"));
  assert.throws(() => createTrade(c, ev, { nowMs: NOON }));
});
test("edad del pool: 30 min y 59 min rechazados, 60 min aceptado", () => {
  assert.equal(checkPoolAge(NOON - 30 * MIN, NOON).reason, "POOL_TOO_YOUNG");
  assert.equal(checkPoolAge(NOON - 59 * MIN, NOON).reason, "POOL_TOO_YOUNG");
  assert.equal(checkPoolAge(NOON - 60 * MIN, NOON).ok, true);
  assert.equal(evaluateEntry(goodCandidate({ dexScreenerPoolCreatedAt: NOON - 30 * MIN }), { nowMs: NOON }).pass, false);
});

// ───────── Horario
test("horario Bogotá cruzando medianoche: 18:00, 23:59, 00:00, 05:04 (NIO), 05:59 bloqueados", () => {
  for (const [h, m] of [[18, 0], [23, 59], [0, 0], [5, 4], [5, 59]]) {
    const ms = bog(h, m);
    assert.equal(bogotaHour(ms), h, `hora ${h}:${m}`);
    assert.equal(isNoBuyWindow(ms), true, `${h}:${m} debería estar bloqueado`);
    assert.equal(checkSchedule(ms).reason, "NO_BUY_WINDOW_18_TO_06_BOGOTA");
  }
});
test("horario Bogotá: 06:00, 12:00, 17:59 permitidos", () => {
  for (const [h, m] of [[6, 0], [12, 0], [17, 59]]) {
    assert.equal(isNoBuyWindow(bog(h, m)), false, `${h}:${m} debería estar permitido`);
    assert.equal(checkSchedule(bog(h, m)).ok, true);
  }
});
test("horario: independiente de la zona horaria del servidor (TZ distinta)", () => {
  const script = `import { isNoBuyWindow } from ${JSON.stringify(KAIRO)};
    const b=(h,m)=>Date.UTC(2026,11,3,h+5,m);
    console.log(JSON.stringify([[5,4],[18,0],[0,0],[6,0],[17,59]].map(([h,m])=>isNoBuyWindow(b(h,m)))));`;
  for (const tz of ["UTC", "Asia/Tokyo", "America/Los_Angeles"]) {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TZ: tz } }).toString().trim();
    assert.equal(out, "[true,true,true,false,false]", `TZ=${tz}`);
  }
});

// ───────── Recompra
test("no recompra el mismo contrato (mayúsculas/minúsculas y espacios distintos)", () => {
  const trades = [{ contract: "9xAbCdEf1234567890GhIjKlMnOpQrStUvWxYz11pump", status: "closed" }];
  assert.equal(checkNoRebuy(" 9XABCDEF1234567890ghijklmnopqrstuvwxyz11pump ", trades).reason, "CONTRACT_ALREADY_TRADED");
  assert.equal(checkNoRebuy("0xother", trades).ok, true);
  const ev = evaluateEntry(goodCandidate({ contract: " 9XABCDEF1234567890ghijklmnopqrstuvwxyz11pump " }), { nowMs: NOON, trades });
  assert.ok(ev.reasons.includes("CONTRACT_ALREADY_TRADED"));
});

// ───────── Descartes
test("descarte: lanzador bloqueado", () => {
  assert.deepEqual(checkDiscards({ launcherBlocked: true }).reasons, ["LAUNCHER_BLOCKED"]);
});
test("descarte: precio movido > 35% en 5 min (subida y bajada); 35% exacto no salta", () => {
  assert.ok(checkDiscards({ priceChange5mPct: 36 }).reasons.includes("PRICE_MOVE_5M_OVER_35PCT"));
  assert.ok(checkDiscards({ priceChange5mPct: -36 }).reasons.includes("PRICE_MOVE_5M_OVER_35PCT"));
  assert.equal(checkDiscards({ priceChange5mPct: 35, priceChange1hPct: 10 }).ok, true);
});
test("descarte: hora previa > 80% con 5 min quietos; si 5 min no está quieto no salta", () => {
  assert.ok(checkDiscards({ priceChange1hPct: 85, priceChange5mPct: 1 }).reasons.includes("PUMP_1H_OVER_80PCT_QUIET_5M"));
  assert.ok(checkDiscards({ priceChange1hPct: 85, priceChange5mPct: -2 }).reasons.includes("PUMP_1H_OVER_80PCT_QUIET_5M"));
  assert.equal(checkDiscards({ priceChange1hPct: 85, priceChange5mPct: 6 }).ok, true);
  assert.equal(checkDiscards({ priceChange1hPct: 80, priceChange5mPct: 0 }).ok, true);
});

test("candidato que cumple todo pasa a las 12:00 y se bloquea a las 05:04", () => {
  const ev = evaluateEntry(goodCandidate(), { nowMs: NOON });
  assert.deepEqual(ev.reasons, []);
  assert.equal(ev.pass, true);
  assert.equal(ev.metrics.acceleration, 5);
  const evNio = evaluateEntry(goodCandidate({ dexScreenerPoolCreatedAt: bog(5, 4) - 3 * H }), { nowMs: bog(5, 4) });
  assert.deepEqual(evNio.reasons, ["NO_BUY_WINDOW_18_TO_06_BOGOTA"]);
});

// ───────── Salidas
function openTrade(over = {}) {
  const c = goodCandidate();
  const t = createTrade(c, evaluateEntry(c, { nowMs: NOON }), { nowMs: NOON });
  return Object.assign(t, over);
}
const priceFeed = (p) => async () => p;
function geckoSpy(sellers = []) {
  const fn = async () => { fn.calls++; return sellers; };
  fn.calls = 0;
  return fn;
}

test("salida: +20% ya NO vende la mitad; activa el trailing y la posición completa sigue abierta", async () => {
  const t = openTrade();
  const g = geckoSpy();
  let r = await evaluateExit(t, { nowMs: NOON + 5 * MIN, fetchDirectPoolPrice: priceFeed(1.2), fetchGeckoRecentSellers: g });
  assert.deepEqual(r.events.map((e) => e.type), ["TRAILING_ACTIVATED"]);
  assert.equal(t.trailingActivated, true);
  assert.equal(t.partialTaken, false);
  assert.equal(t.remainingFraction, 1);
  assert.equal(t.status, "open");
  r = await evaluateExit(t, { nowMs: NOON + 6 * MIN, fetchDirectPoolPrice: priceFeed(1.3), fetchGeckoRecentSellers: g });
  assert.equal(r.events.length, 0);
  // cierre a 4 h a 1,10: por debajo del trailing (1,30 × 0,88 = 1,144) → trailing_stop, posición completa
  r = await evaluateExit(t, { nowMs: NOON + 4 * H, fetchDirectPoolPrice: priceFeed(1.1), fetchGeckoRecentSellers: g });
  assert.equal(t.exitReason, "trailing_stop");
  assert.equal(t.resultUsd, 25);
  assert.equal(t.resultPct, 10);
});

test("salida: -8% en lectura directa del pool cierra SIN llamar a Gecko (el cierre va delante)", async () => {
  const t = openTrade();
  const g = geckoSpy(["a", "b", "c"]);
  const order = [];
  const feed = async () => { order.push("pool"); return 0.92; };
  const r = await evaluateExit(t, { nowMs: NOON + 30_000, fetchDirectPoolPrice: feed, fetchGeckoRecentSellers: async () => { order.push("gecko"); return g(); } });
  assert.equal(t.status, "closed");
  assert.equal(t.exitReason, "stop_loss_8pct");
  assert.equal(g.calls, 0);
  assert.deepEqual(order, ["pool"]);
  assert.equal(t.resultPct, -8);
  assert.equal(r.events[0].reason, "stop_loss_8pct");
  // -7,9 % no cierra por stop
  const t2 = openTrade();
  await evaluateExit(t2, { nowMs: NOON + 30_000, fetchDirectPoolPrice: priceFeed(0.921), fetchGeckoRecentSellers: geckoSpy([]) });
  assert.equal(t2.status, "open");
});

test("salida: 3 billeteras venden juntas bajo la entrada → cierra; sobre la entrada o 2 billeteras → no", async () => {
  const t = openTrade();
  await evaluateExit(t, { nowMs: NOON + MIN, fetchDirectPoolPrice: priceFeed(0.97), fetchGeckoRecentSellers: geckoSpy(["w1", "w2", "W3", "w1"]) });
  assert.equal(t.exitReason, "gecko_3_sellers");
  assert.equal(t.exitDetails.distinctSellers, 3);

  const t2 = openTrade();
  const g2 = geckoSpy(["w1", "w2", "w3"]);
  await evaluateExit(t2, { nowMs: NOON + MIN, fetchDirectPoolPrice: priceFeed(1.05), fetchGeckoRecentSellers: g2 });
  assert.equal(t2.status, "open");
  assert.equal(g2.calls, 0, "sobre la entrada no se consulta Gecko");

  const t3 = openTrade();
  await evaluateExit(t3, { nowMs: NOON + MIN, fetchDirectPoolPrice: priceFeed(0.97), fetchGeckoRecentSellers: geckoSpy(["w1", "w2", "w2"]) });
  assert.equal(t3.status, "open");

  const t4 = openTrade(); // Gecko caído no rompe ni cierra
  await evaluateExit(t4, { nowMs: NOON + MIN, fetchDirectPoolPrice: priceFeed(0.97), fetchGeckoRecentSellers: async () => { throw new Error("timeout"); } });
  assert.equal(t4.status, "open");
});

test("salida: 60 min en negativo (timeout_dead_trade) cierra; 60 min en positivo no", async () => {
  const t = openTrade();
  await evaluateExit(t, { nowMs: NOON + 60 * MIN, fetchDirectPoolPrice: priceFeed(0.99), fetchGeckoRecentSellers: geckoSpy([]) });
  assert.equal(t.exitReason, "timeout_dead_trade");
  const t2 = openTrade();
  await evaluateExit(t2, { nowMs: NOON + 59 * MIN, fetchDirectPoolPrice: priceFeed(0.99), fetchGeckoRecentSellers: geckoSpy([]) });
  assert.equal(t2.status, "open");
  const t3 = openTrade();
  await evaluateExit(t3, { nowMs: NOON + 60 * MIN, fetchDirectPoolPrice: priceFeed(1.01), fetchGeckoRecentSellers: geckoSpy([]) });
  assert.equal(t3.status, "open");
});

test("salida: -25% cierra como emergency_stop_25pct", async () => {
  const t = openTrade();
  const g = geckoSpy([]);
  await evaluateExit(t, { nowMs: NOON + MIN, fetchDirectPoolPrice: priceFeed(0.75), fetchGeckoRecentSellers: g });
  assert.equal(t.exitReason, "emergency_stop_25pct");
  assert.equal(t.resultPct, -25);
  assert.equal(t.resultUsd, -62.5);
  assert.equal(g.calls, 0);
});

test("salida: 4 horas cierra como max_hold_4h (aunque esté en positivo)", async () => {
  const t = openTrade();
  await evaluateExit(t, { nowMs: NOON + 4 * H - 1, fetchDirectPoolPrice: priceFeed(1.05), fetchGeckoRecentSellers: geckoSpy([]) });
  assert.equal(t.status, "open");
  await evaluateExit(t, { nowMs: NOON + 4 * H, fetchDirectPoolPrice: priceFeed(1.05), fetchGeckoRecentSellers: geckoSpy([]) });
  assert.equal(t.exitReason, "max_hold_4h");
  assert.equal(t.resultPct, 5);
});

test("salida: sin precio del pool no cierra ni consulta Gecko", async () => {
  const t = openTrade();
  const g = geckoSpy(["a", "b", "c"]);
  const r = await evaluateExit(t, { nowMs: NOON + 5 * H, fetchDirectPoolPrice: async () => { throw new Error("red"); }, fetchGeckoRecentSellers: g });
  assert.equal(r.events[0].type, "NO_PRICE");
  assert.equal(t.status, "open");
  assert.equal(g.calls, 0);
});

// ───────── Libro en disco
test("libro JSON: guarda todos los campos requeridos y sobrevive recargar desde disco", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-book-"));
  const file = path.join(dir, "trades.json");
  const book = loadBook(file);
  assert.deepEqual(book.trades, []);
  const t = openTrade();
  book.trades.push(t);
  saveBook(file, book);
  await evaluateExit(t, { nowMs: NOON + 10 * MIN, fetchDirectPoolPrice: priceFeed(0.9), fetchGeckoRecentSellers: geckoSpy([]) });
  saveBook(file, book);
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".tmp")).length, 0, "no quedan temporales");
  const re = loadBook(file);
  const r = re.trades[0];
  for (const k of ["id", "contract", "symbol", "poolAddress", "chainId", "sizeUsd", "entryPrice", "entryLiquidityUsd", "acceleration",
    "poolCreatedAt", "poolCreatedAtMs", "entryTime", "entryTimeMs", "partialTaken", "partialPrice", "partialTime", "partialPnlUsd",
    "remainingFraction", "exitTime", "exitTimeMs", "exitPrice", "resultPct", "resultUsd", "exitReason", "status",
    "buyRatio", "m5Buys", "m5Sells", "mfePct", "maePct", "maxTickDropPct", "trailingActivated", "peakPrice"]) {
    assert.ok(k in r, `falta ${k}`);
  }
  assert.equal(r.entryPrice, 1);
  assert.equal(r.entryLiquidityUsd, 100_000);
  assert.equal(r.acceleration, 5);
  assert.equal(r.poolCreatedAtMs, NOON - 3 * H);
  assert.equal(r.poolCreatedAt, toBogotaISO(NOON - 3 * H));
  assert.equal(r.poolCreatedAt, "2026-12-03T09:00:00.000-05:00");
  assert.equal(r.entryTime, "2026-12-03T12:00:00.000-05:00");
  assert.equal(r.status, "closed");
  assert.equal(r.exitReason, "stop_loss_8pct");
  assert.equal(r.resultPct, -10);
  assert.equal(r.resultUsd, -25);
  // libro corrupto: se respalda y no tumba el proceso
  fs.writeFileSync(file, "{roto");
  assert.deepEqual(loadBook(file).trades, []);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes(".corrupt-")));
  assert.deepEqual(computeResult({ remainingFraction: 1, sizeUsd: 250, entryPrice: 2, partialPnlUsd: 0 }, 2.2), { resultUsd: 25, resultPct: 10 });
});

// ───────── Integración: supervisor, reinicio, log, stop
const waitFor = async (fn, ms = 30000, step = 100) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, step));
  }
  throw new Error("timeout esperando condición");
};
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("integración: supervisor reinicia el worker caído, escribe log en archivo y se detiene limpio", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-sup-"));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, KAIRO_DATA_DIR: dir, KAIRO_OFFLINE: "1", KAIRO_PORT: String(port), KAIRO_HEARTBEAT_MS: "200",
    KAIRO_RESTART_BASE_MS: "200", KAIRO_TEST_CRASH_ONCE: "1" };
  const sup = spawn(process.execPath, [KAIRO], { env, stdio: "ignore" });
  const supExit = new Promise((r) => sup.on("exit", (code, signal) => r({ code, signal })));
  const hbFile = path.join(dir, "heartbeat.json");
  const logFile = path.join(dir, "kairo.log");
  try {
    // 1) caída simulada (excepción no capturada) → reinicio #1
    const hb1 = await waitFor(() => { const h = readJson(hbFile); return h && h.restarts === 1 && h.ok && alive(h.pid) ? h : null; });
    let log = fs.readFileSync(logFile, "utf8");
    assert.match(log, /Caída simulada/);
    assert.match(log, /CAÍDA del worker \(código 1/);
    assert.equal(Number(fs.readFileSync(path.join(dir, "kairo.pid"), "utf8")), sup.pid);
    // 2) matar el worker con SIGKILL → reinicio #2
    process.kill(hb1.pid, "SIGKILL");
    const hb2 = await waitFor(() => { const h = readJson(hbFile); return h && h.restarts === 2 && h.pid !== hb1.pid && alive(h.pid) ? h : null; });
    log = fs.readFileSync(logFile, "utf8");
    assert.match(log, /señal SIGKILL/);
    // 3) /health responde con escáner y vigilador corriendo
    const health = await waitFor(async () => { try { const r = await fetch(`http://127.0.0.1:${port}/health`); const j = await r.json(); return j.watchCycles > 0 && j.scanCycles > 0 ? j : null; } catch { return null; } });
    assert.equal(health.pid, hb2.pid);
    assert.equal(health.supervisorPid, sup.pid);
    assert.equal(health.openCount, 0);
    // 4) --status sano
    const status = (await execFileP(process.execPath, [KAIRO, "--status"], { env })).stdout;
    assert.match(status, /VIVO/);
    // 5) --stop detiene sin reiniciar
    // async: el supervisor es hijo de este proceso de test y hay que poder recogerlo (evitar zombi)
    const stopOut = (await execFileP(process.execPath, [KAIRO, "--stop"], { env })).stdout;
    assert.match(stopOut, /detenido/);
    const ex = await supExit;
    assert.equal(ex.code, 0);
    assert.equal(alive(hb2.pid), false);
    assert.equal(fs.existsSync(path.join(dir, "kairo.pid")), false);
    log = fs.readFileSync(logFile, "utf8");
    assert.match(log, /Worker detenido limpiamente/);
    assert.match(log, /Supervisor detenido limpiamente/);
    assert.equal((log.match(/Worker lanzado/g) || []).length, 3, "no relanza tras --stop");
    assert.match(log, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}-05:00 \[INFO\]/m);
  } finally {
    try { process.kill(sup.pid, "SIGKILL"); } catch {}
    const h = readJson(hbFile); if (h?.pid) try { process.kill(h.pid, "SIGKILL"); } catch {}
  }
});

test("integración: --daemon se desacopla, --status lo ve vivo, --stop lo detiene", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-daemon-"));
  const env = { ...process.env, KAIRO_DATA_DIR: dir, KAIRO_OFFLINE: "1", KAIRO_PORT: "0", KAIRO_HEARTBEAT_MS: "200" };
  const pidFile = path.join(dir, "kairo.pid");
  try {
    const out = execFileSync(process.execPath, [KAIRO, "--daemon"], { env }).toString();
    assert.match(out, /segundo plano/);
    const pid = await waitFor(() => { const p = Number(fs.readFileSync(pidFile, "utf8")); return alive(p) ? p : null; }).catch(() => null)
      ?? await waitFor(() => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, "utf8")));
    await waitFor(() => { const h = readJson(path.join(dir, "heartbeat.json")); return h?.ok && alive(h.pid); });
    // relanzar --daemon no duplica
    assert.match(execFileSync(process.execPath, [KAIRO, "--daemon"], { env }).toString(), /ya está corriendo/);
    assert.match(execFileSync(process.execPath, [KAIRO, "--status"], { env }).toString(), /VIVO/);
    execFileSync(process.execPath, [KAIRO, "--stop"], { env });
    assert.equal(alive(pid), false);
    let failed = false;
    try { execFileSync(process.execPath, [KAIRO, "--status"], { env, stdio: "pipe" }); } catch { failed = true; }
    assert.equal(failed, true, "--status devuelve código 1 cuando no corre");
  } finally {
    try { execFileSync(process.execPath, [KAIRO, "--stop"], { env }); } catch {}
  }
});

// ───────── Despliegue: rotación de log, modo papel, host/puerto de /health
import { rotateLogIfNeeded, createLogger, getConfig, resolveMode } from "../kairo.js";

test("rotación de log: desplaza kairo.log.1..N y conserva como máximo KAIRO_LOG_MAX_FILES rotados", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-rot-"));
  const log = path.join(dir, "kairo.log");
  assert.equal(rotateLogIfNeeded(log, 100, 5), false, "sin archivo no rota");
  fs.writeFileSync(log, "x".repeat(50));
  assert.equal(rotateLogIfNeeded(log, 100, 5), false, "por debajo del límite no rota");
  for (let gen = 1; gen <= 7; gen++) {
    fs.writeFileSync(log, `gen${gen}-` + "x".repeat(150));
    assert.equal(rotateLogIfNeeded(log, 100, 5), true);
    assert.equal(fs.existsSync(log), false, "el log activo se renombra");
  }
  const rotated = fs.readdirSync(dir).filter((f) => f.startsWith("kairo.log.")).sort();
  assert.deepEqual(rotated, ["kairo.log.1", "kairo.log.2", "kairo.log.3", "kairo.log.4", "kairo.log.5"]);
  assert.match(fs.readFileSync(`${log}.1`, "utf8"), /^gen7-/);
  assert.match(fs.readFileSync(`${log}.5`, "utf8"), /^gen3-/);
});

test("rotación de log: el logger escribe en un kairo.log nuevo tras rotar", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-rotlog-"));
  const logFile = path.join(dir, "kairo.log");
  fs.writeFileSync(logFile, "viejo ".repeat(100));
  const logger = createLogger({ logFile, maxLogBytes: 200, maxLogFiles: 2 }, "test");
  const origWrite = process.stdout.write;
  process.stdout.write = () => true;
  try { logger.info("línea nueva"); } finally { process.stdout.write = origWrite; }
  assert.match(fs.readFileSync(`${logFile}.1`, "utf8"), /^viejo /);
  assert.match(fs.readFileSync(logFile, "utf8"), /línea nueva/);
});

test("configuración: rotación 10 MB × 5 por defecto, KAIRO_LOG_MAX_BYTES y compatibilidad KAIRO_MAX_LOG_BYTES", () => {
  const d = getConfig({});
  assert.equal(d.maxLogBytes, 10 * 1024 * 1024);
  assert.equal(d.maxLogFiles, 5);
  assert.equal(getConfig({ KAIRO_LOG_MAX_BYTES: "1000", KAIRO_LOG_MAX_FILES: "3" }).maxLogBytes, 1000);
  assert.equal(getConfig({ KAIRO_LOG_MAX_BYTES: "1000", KAIRO_LOG_MAX_FILES: "3" }).maxLogFiles, 3);
  assert.equal(getConfig({ KAIRO_MAX_LOG_BYTES: "2000" }).maxLogBytes, 2000);
});

test("configuración: /health usa KAIRO_HEALTH_PORT > PORT > KAIRO_PORT > 3098 y host 127.0.0.1 por defecto", () => {
  assert.equal(getConfig({}).port, 3098);
  assert.equal(getConfig({ PORT: "8080" }).port, 8080);
  assert.equal(getConfig({ KAIRO_PORT: "4000" }).port, 4000);
  assert.equal(getConfig({ PORT: "8080", KAIRO_PORT: "4000" }).port, 8080);
  assert.equal(getConfig({ KAIRO_HEALTH_PORT: "3098", PORT: "8080" }).port, 3098);
  assert.equal(getConfig({ KAIRO_HEALTH_PORT: "0" }).port, 0);
  assert.equal(getConfig({}).healthHost, "127.0.0.1");
  assert.equal(getConfig({ KAIRO_HEALTH_HOST: "0.0.0.0" }).healthHost, "0.0.0.0");
});

test("modo: papel por defecto; live/real u otros valores se rechazan", () => {
  assert.deepEqual(resolveMode({}), { ok: true, mode: "paper" });
  assert.deepEqual(resolveMode({ KAIRO_MODE: "paper" }), { ok: true, mode: "paper" });
  assert.deepEqual(resolveMode({ KAIRO_MODE: " PAPER " }), { ok: true, mode: "paper" });
  for (const m of ["live", "real", "LIVE", "produccion"]) assert.equal(resolveMode({ KAIRO_MODE: m }).ok, false, m);
  assert.equal(getConfig({}).mode, "paper");
});

test("modo: arrancar con KAIRO_MODE=live termina con código 2 y no crea procesos", { timeout: 20000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-live-"));
  let code = 0; let err = "";
  try { execFileSync(process.execPath, [KAIRO], { env: { ...process.env, KAIRO_DATA_DIR: dir, KAIRO_MODE: "live", KAIRO_OFFLINE: "1", KAIRO_PORT: "0" }, stdio: "pipe" }); }
  catch (e) { code = e.status; err = String(e.stderr); }
  assert.equal(code, 2);
  assert.match(err, /rechazado/);
  assert.equal(fs.existsSync(path.join(dir, "kairo.pid")), false);
});

test("integración: /health en KAIRO_HEALTH_HOST=0.0.0.0 con PORT, devuelve modo, estado, uptime y heartbeat", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-health-"));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, KAIRO_DATA_DIR: dir, KAIRO_OFFLINE: "1", PORT: String(port), KAIRO_HEALTH_HOST: "0.0.0.0", KAIRO_HEARTBEAT_MS: "200" };
  delete env.KAIRO_PORT; delete env.KAIRO_HEALTH_PORT; delete env.KAIRO_MODE;
  const sup = spawn(process.execPath, [KAIRO], { env, stdio: "ignore" });
  const supExit = new Promise((r) => sup.on("exit", (code) => r(code)));
  try {
    const res = await waitFor(async () => { try { const r = await fetch(`http://127.0.0.1:${port}/health`); return r.status === 200 ? r : null; } catch { return null; } });
    assert.match(res.headers.get("content-type"), /application\/json/);
    const h = await res.json();
    assert.equal(h.ok, true);
    assert.equal(h.status, "ok");
    assert.equal(h.mode, "paper");
    assert.equal(typeof h.uptimeSec, "number");
    assert.equal(h.heartbeatFresh, true);
    assert.equal(typeof h.heartbeatAgeSec, "number");
    assert.equal(h.openCount, 0);
    assert.equal(h.closedCount, 0);
    const root = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(root.status, 200);
    assert.match(fs.readFileSync(path.join(dir, "kairo.log"), "utf8"), new RegExp(`http://0\\.0\\.0\\.0:${port}/health`));
    for (const f of ["trades.json", "heartbeat.json", "kairo.log"]) assert.equal(fs.existsSync(path.join(dir, f)), true, f);
  } finally {
    try { sup.kill("SIGTERM"); } catch {}
    assert.equal(await supExit, 0);
  }
});

// ───────── Rediseño: flujo comprador neto
import {
  checkBuyFlow, rulesFromEnv, pairToCandidate, trailingStopPrice, EXIT_REASONS,
  telegramConfig, createTelegramNotifier, formatBuyAlert, formatCloseAlert, extractChatsFromUpdates,
  parseEnvFile, loadEnvFile, redactSecrets, TELEGRAM_DISABLED_NOTICE,
} from "../kairo.js";

test("flujo comprador: 65% con suficientes compras se acepta; < 65% se rechaza", () => {
  const r = checkBuyFlow({ m5Buys: 13, m5Sells: 7 });
  assert.equal(r.ok, true); assert.equal(r.buyRatio, 0.65);
  const low = checkBuyFlow({ m5Buys: 12, m5Sells: 8 });
  assert.equal(low.ok, false); assert.equal(low.reason, "BUY_RATIO_BELOW_MIN"); assert.equal(low.buyRatio, 0.6);
  const ev = evaluateEntry(goodCandidate({ m5Buys: 12, m5Sells: 8 }), { nowMs: NOON });
  assert.equal(ev.pass, false);
  assert.deepEqual(ev.reasons, ["BUY_RATIO_BELOW_MIN"]);
  assert.equal(ev.metrics.buyRatio, 0.6);
});
test("flujo comprador: pocas compras, 0 compras o sin txns.m5 se rechazan", () => {
  assert.equal(checkBuyFlow({ m5Buys: 9, m5Sells: 0 }).reason, "M5_BUYS_BELOW_MIN");
  assert.equal(checkBuyFlow({ m5Buys: 10, m5Sells: 0 }).ok, true);
  assert.equal(checkBuyFlow({ m5Buys: 0, m5Sells: 5 }).reason, "NO_M5_BUYS");
  assert.equal(checkBuyFlow({ m5Buys: 0, m5Sells: 0 }).reason, "NO_M5_TXNS");
  for (const over of [{ m5Buys: undefined, m5Sells: undefined }, { m5Buys: NaN, m5Sells: 3 }, { m5Buys: null }]) {
    assert.equal(checkBuyFlow(over).reason, "MISSING_M5_TXNS");
  }
  assert.ok(evaluateEntry(goodCandidate({ m5Buys: undefined, m5Sells: undefined }), { nowMs: NOON }).reasons.includes("MISSING_M5_TXNS"));
});
test("flujo comprador: configurable con KAIRO_MIN_BUY_RATIO y KAIRO_MIN_M5_BUYS", () => {
  const rules = rulesFromEnv({ KAIRO_MIN_BUY_RATIO: "0.5", KAIRO_MIN_M5_BUYS: "5" });
  assert.equal(checkBuyFlow({ m5Buys: 6, m5Sells: 6 }, rules).ok, true);
  assert.equal(checkBuyFlow({ m5Buys: 6, m5Sells: 6 }).ok, false);
  assert.equal(rulesFromEnv({}).minBuyRatio, 0.65);
  assert.equal(rulesFromEnv({}).minM5Buys, 10);
  assert.equal(rulesFromEnv({ KAIRO_TRAILING_DROP_PCT: "10" }).trailingDropPct, 10);
  assert.equal(rulesFromEnv({}).minAcceleration, 4);
});
test("flujo comprador: pairToCandidate lee txns.m5 de DexScreener", () => {
  const c = pairToCandidate({ baseToken: { address: "0x1", symbol: "X" }, txns: { m5: { buys: 30, sells: 10 } } });
  assert.equal(c.m5Buys, 30); assert.equal(c.m5Sells, 10);
  assert.equal(checkBuyFlow(c).buyRatio, 0.75);
  const none = pairToCandidate({ baseToken: { address: "0x1" } });
  assert.equal(checkBuyFlow(none).reason, "MISSING_M5_TXNS");
});
test("flujo comprador: no relaja ninguna regla existente (aceleración 4x, liquidez 300x, horario)", () => {
  const ev = evaluateEntry(goodCandidate({ vol5m: 399, poolSol: 100 }), { nowMs: bog(20) });
  assert.ok(ev.reasons.includes("ACCELERATION_BELOW_4X"));
  assert.ok(ev.reasons.includes("LIQUIDITY_BELOW_100K_REAL"));
  assert.ok(ev.reasons.includes("NO_BUY_WINDOW_18_TO_06_BOGOTA"));
  assert.equal(ev.pass, false);
});

// ───────── Rediseño: trailing stop
const tick = (t, p, min, rules) => evaluateExit(t, { nowMs: NOON + min * MIN, fetchDirectPoolPrice: priceFeed(p), fetchGeckoRecentSellers: geckoSpy([]), rules });

test("trailing: se activa en +20% sin vender, suelo breakeven+fricción, cierra al caer 12% desde el máximo", async () => {
  const t = openTrade();
  await tick(t, 1.1, 1);
  assert.equal(t.trailingActivated, false);
  assert.equal(t.status, "open");
  const r = await tick(t, 1.2, 2);
  assert.equal(r.events[0].type, "TRAILING_ACTIVATED");
  assert.equal(t.status, "open");
  assert.equal(t.remainingFraction, 1);
  await tick(t, 1.5, 3);
  assert.equal(t.peakPrice, 1.5);
  assert.equal(t.peakPnlPct, 50);
  assert.ok(Math.abs(t.trailingStopPrice - 1.32) < 1e-9); // 1,5 × 0,88
  await tick(t, 1.33, 4);
  assert.equal(t.status, "open");
  await tick(t, 1.32, 5);
  assert.equal(t.status, "closed");
  assert.equal(t.exitReason, "trailing_stop");
  assert.equal(t.resultPct, 32);
});
test("trailing: con máximo apenas +20%, el stop nunca baja del suelo +2,5% (breakeven + fricción)", async () => {
  const t = openTrade();
  await tick(t, 1.21, 1);
  assert.equal(t.trailingActivated, true);
  // max(1,025, 1,21 × 0,88 = 1,0648) = 1,0648
  assert.ok(Math.abs(t.trailingStopPrice - 1.0648) < 1e-9);
  assert.ok(t.trailingStopPrice >= 1.025);
  // si la caída permitida fuera mayor (20 %), manda el suelo +2,5 %
  const wide = rulesFromEnv({ KAIRO_TRAILING_DROP_PCT: "20" });
  const t3 = openTrade();
  await tick(t3, 1.2, 1, wide);
  assert.ok(Math.abs(t3.trailingStopPrice - 1.025) < 1e-9);
  await tick(t3, 1.03, 2, wide);
  assert.equal(t3.status, "open");
  await tick(t3, 1.025, 3, wide);
  assert.equal(t3.exitReason, "trailing_stop");
  assert.equal(t3.resultPct, 2.5);
  // suelo configurable por encima del trail
  const rules = rulesFromEnv({ KAIRO_TRAILING_FLOOR_PCT: "8" });
  const t4 = openTrade();
  await tick(t4, 1.2, 1, rules);
  assert.ok(Math.abs(t4.trailingStopPrice - 1.08) < 1e-9);
});
test("trailing: antes de activarse se conserva el stop -8% y la emergencia -25%", async () => {
  const t = openTrade();
  await tick(t, 1.15, 1);
  await tick(t, 0.95, 2);
  assert.equal(t.status, "open");
  await tick(t, 0.92, 3);
  assert.equal(t.exitReason, "stop_loss_8pct");
  assert.equal(t.trailingActivated, false);
  const t2 = openTrade();
  await tick(t2, 0.75, 1);
  assert.equal(t2.exitReason, "emergency_stop_25pct");
  // salto de un bloque con trailing activo que cae a -30 % → emergencia
  const t3 = openTrade();
  await tick(t3, 1.3, 1);
  await tick(t3, 0.7, 2);
  assert.equal(t3.exitReason, "emergency_stop_25pct");
});
test("trailing: operación antigua con venta parcial en +20% pasa a gestionarse con trailing", async () => {
  const t = openTrade({ partialTaken: true, partialPrice: 1.2, partialPnlUsd: 25, remainingFraction: 0.5, maxPrice: 1.2 });
  await tick(t, 1.15, 1);
  assert.equal(t.trailingActivated, true);
  await tick(t, 1.05, 2);
  assert.equal(t.exitReason, "trailing_stop");
  assert.equal(t.resultUsd, 31.25); // 25 + 125 × 5 %
});

// ───────── Rediseño: telemetría por operación
test("telemetría: mfePct, maePct, maxTickDropPct y peakPrice se registran en la operación", async () => {
  const t = openTrade();
  assert.equal(t.mfePct, 0); assert.equal(t.maePct, 0); assert.equal(t.maxTickDropPct, 0);
  await tick(t, 1.05, 1);
  await tick(t, 0.97, 2);
  await tick(t, 0.94, 3);
  await tick(t, 1.1, 4);
  assert.equal(t.mfePct, 10);
  assert.equal(t.maePct, -6);
  assert.ok(Math.abs(t.maxTickDropPct - 7.619) < 0.001); // 1,05 → 0,97
  assert.equal(t.peakPrice, 1.1);
  await tick(t, 0.9, 5);
  assert.equal(t.exitReason, "stop_loss_8pct");
  assert.ok(Math.abs(t.maxTickDropPct - 18.1818) < 0.001); // 1,10 → 0,90
  assert.equal(t.maePct, -10);
  assert.equal(t.buyRatio, 0.8); assert.equal(t.m5Buys, 20); assert.equal(t.m5Sells, 5);
});

// ───────── Telegram
function fetchSpy(impl) {
  const fn = async (url, opts) => { fn.calls.push({ url, opts, body: JSON.parse(opts.body) }); return impl ? impl(url, opts) : { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  fn.calls = [];
  return fn;
}

test("telegram: configuración desde entorno, recortada, chat ID como string con '-' de supergrupo", () => {
  const c = telegramConfig({ TELEGRAM_BOT_TOKEN: " test-token ", TELEGRAM_CHAT_ID: " -1001234567890 " });
  assert.equal(c.token, "test-token");
  assert.equal(c.chatId, "-1001234567890");
  assert.equal(typeof c.chatId, "string");
  assert.equal(c.configured, true);
  assert.equal(c.timeoutMs, 5000);
  assert.equal(telegramConfig({ TELEGRAM_BOT_TOKEN: "test-token" }).configured, false);
  assert.equal(telegramConfig({ TELEGRAM_CHAT_ID: "123456" }).configured, false);
  assert.equal(telegramConfig({ TELEGRAM_BOT_TOKEN: "  ", TELEGRAM_CHAT_ID: "123456" }).configured, false);
  assert.equal(getConfig({ TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "-1001234567890" }).telegram.chatId, "-1001234567890");
});
test("telegram: alerta de compra con [PAPER], ticker, contrato corto, entrada, tamaño y métricas", async () => {
  const f = fetchSpy();
  const tg = createTelegramNotifier({ token: "test-token", chatId: "-1001234567890", fetchImpl: f });
  const c = goodCandidate();
  const t = createTrade(c, evaluateEntry(c, { nowMs: NOON }), { nowMs: NOON });
  const r = await tg.notifyBuy(t);
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, "https://api.telegram.org/bottest-token/sendMessage");
  assert.equal(f.calls[0].opts.method, "POST");
  const b = f.calls[0].body;
  assert.equal(b.chat_id, "-1001234567890");
  assert.equal(typeof b.chat_id, "string");
  assert.match(b.text, /\[PAPER\] COMPRA TEST \(9xAbCd…pump\)/);
  assert.match(b.text, /Entrada: 1 USD/);
  assert.match(b.text, /Tamaño: \$250/);
  assert.match(b.text, /Liquidez: \$100,000/);
  assert.match(b.text, /Aceleración: 5×/);
  assert.match(b.text, /Flujo comprador: 80 % compras \(20 compras \/ 5 ventas en 5m\)/);
  assert.ok(f.calls[0].opts.signal, "lleva timeout");
});
test("telegram: alerta de cierre con entrada, salida, resultado con signo y motivo", async () => {
  const f = fetchSpy();
  const tg = createTelegramNotifier({ token: "test-token", chatId: "123456", fetchImpl: f });
  const t = openTrade();
  await tick(t, 0.9, 10);
  await tg.notifyClose(t);
  const b = f.calls[0].body;
  assert.equal(b.chat_id, "123456");
  assert.match(b.text, /\[PAPER\] CIERRE TEST/);
  assert.match(b.text, /Entrada: 1 USD → Salida: 0.9 USD/);
  assert.match(b.text, /Resultado: -\$25\.00 \(-10\.00 %\)/);
  assert.match(b.text, /Motivo del cierre: stop_loss_8pct/);
  const t2 = openTrade();
  await tick(t2, 1.5, 1);
  await tick(t2, 1.3, 2);
  const txt = formatCloseAlert(t2);
  assert.match(txt, /Resultado: \+\$75\.00 \(\+30\.00 %\)/);
  assert.match(txt, /Motivo del cierre: trailing_stop/);
  assert.match(formatBuyAlert(t2), /COMPRA/);
});
test("telegram: sin token o chat ID no envía nada y no falla", async () => {
  const f = fetchSpy();
  for (const cfg of [{ token: "", chatId: "123456" }, { token: "test-token", chatId: "" }, {}]) {
    const tg = createTelegramNotifier({ ...cfg, fetchImpl: f });
    assert.equal(tg.configured, false);
    assert.deepEqual(await tg.notifyBuy(openTrade()), { ok: false, skipped: true });
  }
  assert.equal(f.calls.length, 0);
  assert.equal(TELEGRAM_DISABLED_NOTICE, "Telegram alerts disabled: missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID");
});
test("telegram: fallo de red, HTTP 400 o excepción no lanzan y no filtran el token", async () => {
  const logs = [];
  const log = { warn: (m) => logs.push(m) };
  const netFail = createTelegramNotifier({ token: "test-token", chatId: "123456", log, fetchImpl: async () => { throw new Error("fetch failed bottest-token/sendMessage"); } });
  const r1 = await netFail.send("hola");
  assert.equal(r1.ok, false);
  const bad = createTelegramNotifier({ token: "test-token", chatId: "123456", log, fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: "chat not found" }) }) });
  const r2 = await bad.send("hola");
  assert.equal(r2.ok, false); assert.match(r2.error, /chat not found/);
  const sync = createTelegramNotifier({ token: "test-token", chatId: "123456", log, fetchImpl: () => { throw new Error("boom"); } });
  assert.equal((await sync.send("hola")).ok, false);
  assert.equal(logs.length, 3);
  for (const l of logs) assert.equal(l.includes("test-token"), false, l);
  assert.equal(redactSecrets("x test-token y", "test-token"), "x [oculto] y");
});
test("telegram: --telegram-chat-id extrae chats únicos (incluye supergrupo negativo)", () => {
  const chats = extractChatsFromUpdates([
    { update_id: 1, message: { chat: { id: 123456, type: "private", first_name: "Junior", username: "jx" } } },
    { update_id: 2, message: { chat: { id: 123456, type: "private", first_name: "Junior" } } },
    { update_id: 3, message: { chat: { id: -1001234567890, type: "supergroup", title: "Alertas" } } },
    { update_id: 4, channel_post: { chat: { id: -1009876543210, type: "channel", title: "Canal" } } },
    { update_id: 5 },
  ]);
  assert.deepEqual(chats, [
    { id: "123456", type: "private", name: "@jx" },
    { id: "-1001234567890", type: "supergroup", name: "Alertas" },
    { id: "-1009876543210", type: "channel", name: "Canal" },
  ]);
  assert.deepEqual(extractChatsFromUpdates(undefined), []);
});
test("telegram: CLI --telegram-chat-id sin token da instrucciones y no imprime nada secreto", () => {
  const env = { ...process.env, KAIRO_ENV_FILE: path.join(os.tmpdir(), "kairo-no-existe.env") };
  delete env.TELEGRAM_BOT_TOKEN; delete env.TELEGRAM_CHAT_ID;
  let code = 0, out = "";
  try { out = execFileSync(process.execPath, [KAIRO, "--telegram-chat-id"], { env, stdio: "pipe" }).toString(); }
  catch (e) { code = e.status; out = String(e.stdout); }
  assert.equal(code, 1);
  assert.match(out, /Falta TELEGRAM_BOT_TOKEN/);
});

// ───────── .env ligero
test(".env: parsea claves, comillas, export y comentarios", () => {
  const p = parseEnvFile(`# comentario\nexport A=1\nB="dos palabras"\nC='-100999'\nD=valor # nota\n\nMALA LINEA\nE=\n`);
  assert.deepEqual(p, { A: "1", B: "dos palabras", C: "-100999", D: "valor", E: "" });
});
test(".env: carga KAIRO_ENV_FILE y no pisa variables ya definidas", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-env-"));
  const file = path.join(dir, "custom.env");
  fs.writeFileSync(file, "KAIRO_TEST_ENV_A=desde_archivo\nKAIRO_TEST_ENV_B=desde_archivo\n");
  const env = { KAIRO_ENV_FILE: file, KAIRO_TEST_ENV_B: "del_entorno" };
  const r = loadEnvFile(env, dir);
  assert.equal(r.loaded, true);
  assert.equal(env.KAIRO_TEST_ENV_A, "desde_archivo");
  assert.equal(env.KAIRO_TEST_ENV_B, "del_entorno");
  assert.deepEqual(r.keys, ["KAIRO_TEST_ENV_A"]);
  assert.equal(loadEnvFile({ KAIRO_ENV_FILE: path.join(dir, "nada.env") }, dir).loaded, false);
});

test("integración: sin Telegram arranca igual, avisa en el log y /health expone telegramConfigured=false", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-tg-"));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, KAIRO_DATA_DIR: dir, KAIRO_OFFLINE: "1", KAIRO_HEALTH_PORT: String(port), KAIRO_HEARTBEAT_MS: "200",
    KAIRO_ENV_FILE: path.join(dir, "no.env") };
  delete env.TELEGRAM_BOT_TOKEN; delete env.TELEGRAM_CHAT_ID; delete env.KAIRO_MODE;
  const sup = spawn(process.execPath, [KAIRO], { env, stdio: "ignore" });
  const supExit = new Promise((r) => sup.on("exit", (code) => r(code)));
  try {
    const h = await waitFor(async () => { try { const r = await fetch(`http://127.0.0.1:${port}/health`); return r.status === 200 ? r.json() : null; } catch { return null; } });
    assert.equal(h.ok, true);
    assert.equal(h.telegramConfigured, false);
    await waitFor(() => fs.readFileSync(path.join(dir, "kairo.log"), "utf8").includes(TELEGRAM_DISABLED_NOTICE));
  } finally {
    try { sup.kill("SIGTERM"); } catch {}
    assert.equal(await supExit, 0);
  }
});
test("integración: con Telegram configurado (valores falsos) /health dice telegramConfigured=true sin exponer secretos", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-tg2-"));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const envFile = path.join(dir, "kairo.env");
  fs.writeFileSync(envFile, "TELEGRAM_BOT_TOKEN=test-token\n");
  const env = { ...process.env, KAIRO_DATA_DIR: dir, KAIRO_OFFLINE: "1", KAIRO_HEALTH_PORT: String(port), KAIRO_HEARTBEAT_MS: "200",
    KAIRO_ENV_FILE: envFile, TELEGRAM_CHAT_ID: "-1001234567890" };
  delete env.TELEGRAM_BOT_TOKEN;
  const sup = spawn(process.execPath, [KAIRO], { env, stdio: "ignore" });
  const supExit = new Promise((r) => sup.on("exit", (code) => r(code)));
  try {
    const h = await waitFor(async () => { try { const r = await fetch(`http://127.0.0.1:${port}/health`); return r.status === 200 ? r.json() : null; } catch { return null; } });
    assert.equal(h.telegramConfigured, true, "token cargado desde .env");
    assert.equal(JSON.stringify(h).includes("test-token"), false);
    assert.equal(JSON.stringify(h).includes("1001234567890"), false);
    await waitFor(() => fs.readFileSync(path.join(dir, "kairo.log"), "utf8").includes("Alertas de Telegram activas"));
    assert.equal(fs.readFileSync(path.join(dir, "kairo.log"), "utf8").includes("test-token"), false);
  } finally {
    try { sup.kill("SIGTERM"); } catch {}
    assert.equal(await supExit, 0);
  }
});

// ═════════════ Filtros de despliegue: pump, 12×, piso $75k, capa 2 y telemetría de entrada ═════════════
import {
  checkPumpContract, buildEntryTelemetry, buildLayer2Verification, fetchSolanaEntryOnchain, isSolQuote, WSOL_MINT,
} from "../kairo.js";

const PUMP_OK = "9xAbCdEf1234567890GhIjKlMnOpQrStUvWxYz11pump";
const pumpPair = (over = {}) => ({
  chainId: "solana", dexId: "pumpswap", pairAddress: "PoolAddr111111111111111111111111111111111",
  baseToken: { address: PUMP_OK, symbol: "TEST" }, quoteToken: { address: WSOL_MINT, symbol: "SOL" },
  priceUsd: "0.00004", fdv: 40_000_000, liquidity: { usd: 120_000, base: 2_500_000_000 / 1000, quote: 350 },
  volume: { m5: 500, h1: 1200 }, priceChange: { m5: 5, h1: 20 }, txns: { m5: { buys: 20, sells: 5 } },
  pairCreatedAt: NOON - 3 * H, ...over,
});
const withTelemetry = (candOver = {}, onchain = null, rules = RULES) => {
  const c = goodCandidate({ contract: PUMP_OK, fdv: 40_000_000, priceUsd: 1, alertPrice: 1, liquidityBase: 2_000_000, poolSol: 350, ...candOver });
  const ev = evaluateEntry(c, { nowMs: NOON, rules });
  return { c, ev, trade: ev.pass ? createTrade(c, ev, { nowMs: NOON, rules, onchain }) : null };
};

test("pump: acepta contratos que terminan en 'pump' (sensible a mayúsculas) y rechaza el resto con NOT_PUMP_CONTRACT", () => {
  assert.equal(checkPumpContract(PUMP_OK).ok, true);
  for (const bad of ["9xAbCdEf1234567890GhIjKlMnOpQrStUvWxYz1111", "9xAbCdEf1234567890GhIjKlMnOpQrStUvWxYzPUMP", "9xAbCdEf1234567890GhIjKlMnOpQrStUvWxYz11pumpX", "0xABC", "", null, undefined]) {
    const r = checkPumpContract(bad);
    assert.equal(r.ok, false, String(bad));
    assert.equal(r.reason, "NOT_PUMP_CONTRACT");
  }
  const ev = evaluateEntry(goodCandidate({ contract: "9xAbCdEf1234567890GhIjKlMnOpQrStUvWxYz1111" }), { nowMs: NOON });
  assert.equal(ev.pass, false);
  assert.deepEqual(ev.reasons, ["NOT_PUMP_CONTRACT"]);
  assert.equal(evaluateEntry(goodCandidate(), { nowMs: NOON }).pass, true);
});
test("pump: KAIRO_ONLY_PUMP_SUFFIX es configurable (defecto true) y KAIRO_ONLY_PUMP_SUFFIX=false lo desactiva", () => {
  assert.equal(RULES.onlyPumpSuffix, true);
  assert.equal(rulesFromEnv({}).onlyPumpSuffix, true);
  for (const v of ["false", "0", "no", "off", "FALSE"]) assert.equal(rulesFromEnv({ KAIRO_ONLY_PUMP_SUFFIX: v }).onlyPumpSuffix, false, v);
  assert.equal(rulesFromEnv({ KAIRO_ONLY_PUMP_SUFFIX: "basura" }).onlyPumpSuffix, true);
  const off = rulesFromEnv({ KAIRO_ONLY_PUMP_SUFFIX: "false" });
  assert.equal(evaluateEntry(goodCandidate({ contract: "0xNoPump" }), { nowMs: NOON, rules: off }).pass, true);
});

test("aceleración 12,0×: bloqueo duro ACCEL_CAPPED_12X (12,00× topeado, 12,0001× y 30×); 11,99× pasa; < 4× sigue rechazado", () => {
  for (const [v5, v1h] of [[1000, 1000], [1200, 1200], [1201, 1200], [3000, 1200], [5000, 5000]]) {
    const r = checkAcceleration(v5, v1h);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "ACCEL_CAPPED_12X");
    assert.ok(r.acceleration >= 12);
  }
  assert.equal(checkAcceleration(1199, 1200).ok, true);
  assert.equal(checkAcceleration(399, 1200).reason, "ACCELERATION_BELOW_4X");
  const ev = evaluateEntry(goodCandidate({ vol5m: 1000, vol1h: 1000 }), { nowMs: NOON });
  assert.equal(ev.pass, false);
  assert.ok(ev.reasons.includes("ACCEL_CAPPED_12X"));
});

test("piso de liquidez $100k sobre realLiqUsd = control de ejecución: executionControl {minLiquidityUsd, basis, realLiqUsd, realLiqSource, dsLiquidityUsd, passed}", () => {
  const { ev, trade } = withTelemetry({ liquidityUsd: 75_000, poolSol: 250 }); // 250 × 2 × 200 = $100.000 exactos
  assert.equal(ev.pass, true);
  const ec = { minLiquidityUsd: 100_000, basis: "realLiqUsd", realLiqUsd: 100_000, realLiqSource: "dexscreener_pool_sol", dsLiquidityUsd: 75_000, passed: true };
  assert.deepEqual(ev.metrics.executionControl, ec);
  assert.deepEqual(trade.executionControl, ec);
  const low = evaluateEntry(goodCandidate({ liquidityUsd: 1_000_000, poolSol: 249.99 }), { nowMs: NOON });
  assert.equal(low.pass, false);
  assert.ok(low.reasons.includes("LIQUIDITY_BELOW_100K_REAL"));
  assert.deepEqual(low.metrics.executionControl, { minLiquidityUsd: 100_000, basis: "realLiqUsd", realLiqUsd: 99_996, realLiqSource: "dexscreener_pool_sol", dsLiquidityUsd: 1_000_000, passed: false });
  const none = evaluateEntry(goodCandidate({ poolSol: null }), { nowMs: NOON });
  assert.ok(none.reasons.includes("LIQUIDITY_BELOW_100K_REAL"), "sin poolSol no hay realLiqUsd ⇒ no pasa (fail-closed)");
});
test("piso de liquidez: configurable con KAIRO_MIN_LIQUIDITY_USD (absoluto) y KAIRO_LIQ_MULT solo si el absoluto es 0", () => {
  assert.equal(RULES.minLiquidityUsd, 100_000);
  assert.equal(checkLiquidity(100_000, 250, rulesFromEnv({ KAIRO_MIN_LIQUIDITY_USD: "0", KAIRO_LIQ_MULT: "400" })).ok, true);
  assert.equal(checkLiquidity(99_999, 250, rulesFromEnv({ KAIRO_MIN_LIQUIDITY_USD: "0", KAIRO_LIQ_MULT: "400" })).minLiquidityUsd, 100_000);
  const abs = rulesFromEnv({ KAIRO_MIN_LIQUIDITY_USD: "50000", KAIRO_LIQ_MULT: "400" });
  assert.equal(checkLiquidity(50_000, 250, abs).ok, true);
  assert.equal(checkLiquidity(49_999, 250, abs).minLiquidityUsd, 50_000);
});

test("capa 2: suministro en pool >= 5% marca layer2Verification.triggered=true, autoBlocked=false y NO rechaza la entrada", () => {
  // 2.000.000 fichas en pool / (fdv 40M ÷ precio 1 = 40M fichas) = 5,0 %
  const { ev, trade } = withTelemetry({ liquidityBase: 2_000_000 });
  assert.equal(ev.pass, true, "el 5% nunca bloquea");
  assert.deepEqual(ev.reasons, []);
  const l2 = trade.layer2Verification;
  assert.equal(l2.triggered, true);
  assert.equal(l2.thresholdPct, 5);
  assert.equal(l2.supplyPctObserved, 5);
  assert.equal(l2.autoBlocked, false);
  assert.equal(l2.status, "pending_layer2_check");
  assert.ok("migratorSigner" in l2.checks && "sameSlotBuyer" in l2.checks);
  assert.equal(trade.status, "open");
});
test("capa 2: < 5% no dispara (not_required); sin dato de suministro tampoco dispara y supplyPctObserved es null", () => {
  const below = withTelemetry({ liquidityBase: 1_999_999 }).trade.layer2Verification;
  assert.equal(below.triggered, false);
  assert.equal(below.status, "not_required");
  assert.equal(below.autoBlocked, false);
  const nodata = withTelemetry({ liquidityBase: undefined, fdv: undefined }).trade.layer2Verification;
  assert.equal(nodata.triggered, false);
  assert.equal(nodata.supplyPctObserved, null);
  assert.equal(nodata.autoBlocked, false);
  const hi = withTelemetry({ liquidityBase: 20_000_000 }); // 50 %
  assert.equal(hi.ev.pass, true);
  assert.equal(hi.trade.layer2Verification.triggered, true);
  assert.equal(hi.trade.layer2Verification.autoBlocked, false);
});
test("capa 2: umbral configurable con KAIRO_LAYER2_SUPPLY_TRIGGER_PCT", () => {
  assert.equal(RULES.layer2SupplyTriggerPct, 5);
  const r10 = rulesFromEnv({ KAIRO_LAYER2_SUPPLY_TRIGGER_PCT: "10" });
  assert.equal(r10.layer2SupplyTriggerPct, 10);
  const l2 = withTelemetry({ liquidityBase: 2_000_000 }, null, r10).trade.layer2Verification;
  assert.equal(l2.triggered, false);
  assert.equal(l2.thresholdPct, 10);
});
test("capa 2: la alerta de Telegram incluye una línea de capa 2 solo cuando se dispara", () => {
  const trig = formatBuyAlert(withTelemetry({ liquidityBase: 2_000_000 }).trade);
  assert.match(trig, /🔎 Capa 2: verificación pendiente/);
  assert.match(trig, /5% ≥ 5%/);
  assert.match(trig, /NO bloquea la entrada/);
  assert.match(trig, /migrador: sin dato · mismo slot: sin dato/);
  const quiet = formatBuyAlert(withTelemetry({ liquidityBase: 1_000_000 }).trade);
  assert.equal(quiet.includes("Capa 2"), false);
});

test("telemetría de entrada: las 5 claves (supplyInPool, poolSol, liquidityRatio, migratorSigner, sameSlotBuyer) se guardan en trades.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-tel-"));
  const file = path.join(dir, "trades.json");
  const onchain = {
    totalSupply: 40_000_000, migratorSigner: "MigRatorSigner1111111111111111111111111111", migratorSignerSource: "solana_rpc",
    sameSlotBuyer: { detected: true, buyers: ["Sniper1", "Sniper2"], slot: 345678901 }, sameSlotBuyerSource: "solana_rpc",
  };
  const { trade } = withTelemetry({ liquidityBase: 2_000_000 }, onchain);
  const book = loadBook(file);
  book.trades.push(trade);
  saveBook(file, book);
  const t = loadBook(file).trades[0];
  const tel = t.entryTelemetry;
  for (const k of ["supplyInPool", "poolSol", "liquidityRatio", "migratorSigner", "sameSlotBuyer"]) assert.ok(k in tel, `falta ${k}`);
  assert.equal(tel.supplyInPool.tokens, 2_000_000);
  assert.equal(tel.supplyInPool.pctOfTotal, 5);
  assert.equal(tel.supplyInPool.source, "solana_rpc_getTokenSupply");
  assert.equal(tel.poolSol, 350);
  assert.deepEqual(tel.liquidityRatio, { liqToOrder: 400, liqToFdv: 0.0025 }); // 100.000/250 ; 100.000/40.000.000
  assert.equal(tel.migratorSigner, "MigRatorSigner1111111111111111111111111111");
  assert.equal(tel.migratorSignerSource, "solana_rpc");
  assert.deepEqual(tel.sameSlotBuyer, { detected: true, buyers: ["Sniper1", "Sniper2"], slot: 345678901 });
  assert.equal(t.layer2Verification.checks.migratorSigner.signer, tel.migratorSigner);
  assert.equal(t.layer2Verification.checks.sameSlotBuyer.detected, true);
  assert.deepEqual(t.executionControl, { minLiquidityUsd: 100_000, basis: "realLiqUsd", realLiqUsd: 140_000, realLiqSource: "dexscreener_pool_sol", dsLiquidityUsd: 100_000, passed: true });
});
test("telemetría de entrada: sin RPC ni metadatos los datos on-chain quedan en null (nunca inventados) y se explica la fuente", () => {
  const { trade } = withTelemetry({ liquidityBase: undefined, fdv: undefined, poolSol: null, realLiqUsd: 140_000 }); // liquidez real on-chain ya auditada
  const tel = trade.entryTelemetry;
  assert.deepEqual(tel.supplyInPool.tokens, null);
  assert.equal(tel.supplyInPool.pctOfTotal, null);
  assert.equal(tel.poolSol, null);
  assert.equal(tel.liquidityRatio.liqToOrder, 400);
  assert.equal(tel.liquidityRatio.liqToFdv, null, "sin fdv no hay liqToFdv");
  assert.equal(tel.migratorSigner, null);
  assert.equal(tel.migratorSignerSource, "unavailable_no_rpc_configured");
  assert.deepEqual(tel.sameSlotBuyer, { detected: null, buyers: [], slot: null });
  assert.equal(tel.sameSlotBuyerSource, "unavailable_no_rpc_configured");
  // suministro derivado de DexScreener (fdv / precio) cuando no hay RPC
  const d = buildEntryTelemetry({ liquidityUsd: 100_000, priceUsd: 0.5, fdv: 10_000_000, liquidityBase: 2_000_000 }, { sizeUsd: 250 });
  assert.equal(d.supplyInPool.totalSupply, 20_000_000);
  assert.equal(d.supplyInPool.pctOfTotal, 10);
  assert.equal(d.supplyInPool.source, "dexscreener_fdv_div_price");
  // dato inconsistente (> 100 %) → null, no se usa
  assert.equal(buildEntryTelemetry({ liquidityUsd: 1, priceUsd: 1, fdv: 100, liquidityBase: 500 }).supplyInPool.pctOfTotal, null);
});
test("telemetría de entrada: metadatos del par (migratorSigner / sameSlotBuyer) tienen prioridad y pairToCandidate lee SOL, fichas y fdv de DexScreener", () => {
  const c = pairToCandidate(pumpPair());
  assert.equal(c.poolSol, 350);
  assert.equal(c.liquidityBase, 2_500_000);
  assert.equal(c.fdv, 40_000_000);
  const usdc = pairToCandidate(pumpPair({ quoteToken: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC" } }));
  assert.equal(usdc.poolSol, null, "cotización no SOL ⇒ poolSol null");
  assert.equal(isSolQuote({ quoteToken: { symbol: "WSOL" } }), true);
  const tel = buildEntryTelemetry({ ...c, migratorSigner: "FromPair1", sameSlotBuyer: { detected: false, buyers: [], slot: 123 } }, { sizeUsd: 250 });
  assert.equal(tel.migratorSigner, "FromPair1");
  assert.equal(tel.migratorSignerSource, "pair_metadata");
  assert.deepEqual(tel.sameSlotBuyer, { detected: false, buyers: [], slot: 123 });
  assert.equal(tel.sameSlotBuyerSource, "pair_metadata");
});
test("RPC opcional: fetchSolanaEntryOnchain obtiene suministro, firmante del pool y compradores del mismo slot (RPC simulado)", async () => {
  const MINT = PUMP_OK;
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const { method, params } = JSON.parse(opts.body);
    calls.push(method);
    const reply = (result) => ({ ok: true, json: async () => ({ jsonrpc: "2.0", id: 1, result }) });
    if (method === "getTokenSupply") return reply({ value: { uiAmountString: "1000000000", uiAmount: 1e9 } });
    if (method === "getSignaturesForAddress") return reply([
      { signature: "sigNew", slot: 300, err: null },
      { signature: "sigBuyer", slot: 100, err: null },
      { signature: "sigFailed", slot: 100, err: { x: 1 } },
      { signature: "sigCreate", slot: 100, err: null },
    ]);
    if (method === "getTransaction" && params[0] === "sigCreate") return reply({ transaction: { message: { accountKeys: [{ pubkey: "MigratorWallet", signer: true }, { pubkey: "x", signer: false }] } } });
    if (method === "getTransaction" && params[0] === "sigBuyer") return reply({ meta: {
      preTokenBalances: [{ accountIndex: 3, mint: MINT, owner: "BuyerWallet", uiTokenAmount: { uiAmount: 0 } }],
      postTokenBalances: [{ accountIndex: 3, mint: MINT, owner: "BuyerWallet", uiTokenAmount: { uiAmount: 1500 } }, { accountIndex: 4, mint: MINT, owner: "PoolAddr", uiTokenAmount: { uiAmount: 9 } }],
    } });
    throw new Error(`método inesperado ${method}`);
  };
  const r = await fetchSolanaEntryOnchain({ rpcUrl: "https://rpc.invalid/?api-key=SECRET", mint: MINT, poolAddress: "PoolAddr", fetchImpl });
  assert.equal(r.totalSupply, 1e9);
  assert.equal(r.migratorSigner, "MigratorWallet");
  assert.equal(r.migratorSignerSource, "solana_rpc");
  assert.deepEqual(r.sameSlotBuyer, { detected: true, buyers: ["BuyerWallet"], slot: 100 });
  assert.ok(!calls.includes("sendTransaction") && !calls.includes("simulateTransaction"), "solo lecturas");
  const tel = buildEntryTelemetry({ liquidityUsd: 100_000, priceUsd: 0.0001, fdv: 1, liquidityBase: 60_000_000 }, { sizeUsd: 250, onchain: r });
  assert.equal(tel.supplyInPool.pctOfTotal, 6);
  assert.equal(buildLayer2Verification(tel).triggered, true);
});
test("RPC opcional: si falla el RPC todo queda en null con la razón, sin filtrar la URL, y sin RPC no se llama a fetch", async () => {
  const boom = async () => { throw new Error("red caída https://rpc.invalid/?api-key=SECRET"); };
  const r = await fetchSolanaEntryOnchain({ rpcUrl: "https://rpc.invalid/?api-key=SECRET", mint: PUMP_OK, poolAddress: "P", fetchImpl: boom });
  assert.equal(r.totalSupply, null);
  assert.equal(r.migratorSigner, null);
  assert.deepEqual(r.sameSlotBuyer, { detected: null, buyers: [], slot: null });
  assert.equal(JSON.stringify(r).includes("SECRET"), false);
  let n = 0;
  const none = await fetchSolanaEntryOnchain({ rpcUrl: "", mint: PUMP_OK, poolAddress: "P", fetchImpl: async () => { n++; } });
  assert.equal(n, 0);
  assert.equal(none.migratorSignerSource, "unavailable_no_rpc_configured");
});
test("modo papel y reglas previas intactas: KAIRO_MODE por defecto paper, trailing/stops/flujo comprador sin cambios", () => {
  assert.equal(resolveMode({}).mode, "paper");
  assert.equal(RULES.stopLossRatio, 0.92);
  assert.equal(RULES.crashRatio, 0.75);
  assert.equal(RULES.noBuyStartHour, 18);
  assert.equal(RULES.noBuyEndHour, 6);
  assert.equal(RULES.minBuyRatio, 0.65);
  assert.equal(RULES.trailingActivatePct, 20);
  assert.equal(getConfig({}).port, 3098);
  assert.equal(getConfig({}).solanaRpcUrl, "");
});
