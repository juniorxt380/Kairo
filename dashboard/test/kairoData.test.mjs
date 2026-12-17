import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeDataDir, SECRETS, SECRET_FRAGMENTS } from "./helpers.mjs";
import { buildDashboard, computeTickStall, listVars, describeVar, isSensitive, mergeTrades, clearCache, parseJsonl, EDITABLE_VARS } from "../server/utils/kairoData.js";
import { checkAdmin, railwayConfig } from "../server/utils/railway.js";

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, a + " ≉ " + b);

test("lee trades.json + trades.jsonl sin duplicar por id (gana el cierre)", () => {
  const { dir, now } = makeDataDir();
  const d = buildDashboard({ dataDir: dir, env: {}, nowMs: now });
  assert.equal(d.files.tradesJson.count, 4);
  assert.equal(d.files.tradesJsonl.count, 3);
  assert.equal(d.metrics.closedCount, 3, "T1, T2 y T5 cerradas; T2 abierta del jsonl no duplica");
  const merged = mergeTrades([{ id: "X", status: "open", entryPrice: 1, entryTimeMs: 1 }], [{ id: "X", status: "closed", entryPrice: 1, exitTimeMs: 2, resultUsd: 5 }], [{ id: "X", status: "open", entryPrice: 1, entryTimeMs: 3 }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].status, "closed");
});

test("equity curve acumulada + drawdown", () => {
  const { dir, now } = makeDataDir();
  const eq = buildDashboard({ dataDir: dir, env: {}, nowMs: now }).equity;
  assert.deepEqual(eq.points.map((p) => p.equityUsd), [75, 53.75, 30]);
  assert.deepEqual(eq.points.map((p) => p.tradeId), ["T1", "T2", "T5"]);
  assert.deepEqual(eq.points.map((p) => p.drawdownUsd), [0, -21.25, -45]);
  assert.equal(eq.maxDrawdownUsd, -45);
  assert.equal(eq.finalEquityUsd, 30);
});

test("métricas de Brian: win rate, neto, verde/roja y brecha del stop", () => {
  const { dir, now } = makeDataDir();
  const m = buildDashboard({ dataDir: dir, env: {}, nowMs: now }).metrics;
  assert.equal(m.winRate, 33.33);
  assert.equal(m.netPnlUsd, 30);
  assert.equal(m.greenCount, 1);
  assert.equal(m.redCount, 2);
  assert.equal(m.greenRedRatio, 0.5);
  assert.equal(m.stopGapCount, 2);
  assert.equal(m.avgStopGapPct, -1);
  assert.equal(m.maxStopGapPct, -1.5);
  assert.equal(m.profitFactor, round3(75 / 45));
});
function round3(v) { return Math.round(v * 1000) / 1000; }

test("rechazos por bandera con monto ahorrado real (seguimiento / sombra) y sin inventar", () => {
  const { dir, now } = makeDataDir();
  const r = buildDashboard({ dataDir: dir, env: {}, nowMs: now }).rejects;
  const f = Object.fromEntries(r.flags.map((x) => [x.flag, x]));
  assert.equal(r.totalRejects, 4);
  assert.equal(r.rejectsWithOutcome, 3);
  assert.equal(r.totalSavedUsd, 215); // 225 (pump, +24h −90 %) + 20 (sombra −$20) − 30 (co-firma +12 % a 15m)
  assert.equal(f.NO_PUMP_SUFFIX.group, "pump");
  assert.equal(f.NO_PUMP_SUFFIX.count, 1);
  assert.equal(f.NO_PUMP_SUFFIX.savedUsd, 225);
  assert.equal(f.NO_PUMP_SUFFIX.savedUsd15m, 100);
  assert.equal(f.ACCEL_GE_12.group, "accel12x");
  assert.equal(f.ACCEL_GE_12.count, 1);
  assert.equal(f.ACCEL_GE_12.savedUsd, null, "sin seguimiento ⇒ null, nunca 0 inventado");
  assert.equal(f.SAME_SLOT_ABSORB_GE_80PCT.group, "antirug_l2");
  assert.equal(f.SAME_SLOT_ABSORB_GE_80PCT.withShadow, 1);
  assert.equal(f.SAME_SLOT_ABSORB_GE_80PCT.savedUsd, 20);
  assert.equal(f.UNOFFICIAL_MIGRATOR_SOL_IN_GE_500.savedUsd, 20);
  assert.equal(f.BUYER_COSIGNED_CREATE.savedUsd, -30);
  assert.equal(f.BUYER_COSIGNED_CREATE.withFollowup15m, 1, "seguimiento leído de shadow-tracker.json");
  assert.equal(f.UNOFFICIAL_MIGRATOR_CURVE_SWEEP_GE_75PCT.count, 0, "bandera destacada visible aunque no haya rechazos");
  assert.equal(f.UNOFFICIAL_MIGRATOR_CURVE_SWEEP_GE_75PCT.savedUsd, null);
  assert.equal(f.ANTIRUG_BLOCKED.count, 2);
});

test("posiciones abiertas: trailing, stop −8 % on-chain y tiempo restante", () => {
  const { dir, now } = makeDataDir();
  const ps = buildDashboard({ dataDir: dir, env: {}, nowMs: now }).positions;
  const p3 = ps.find((p) => p.id === "T3"), p4 = ps.find((p) => p.id === "T4"), s2 = ps.find((p) => p.id === "S2");
  assert.equal(ps.length, 3, "T3, T4 (papel) + S2 (sombra)");
  assert.equal(p3.currentPrice, 0.000096, "precio actual = último tick válido");
  assert.equal(p3.currentPriceSource, "tick");
  assert.equal(p3.pnlPct, -4);
  near(p3.stop8.price, 0.000092);
  assert.equal(p3.stop8.distancePct, 4.348);
  assert.equal(p3.stop8.armed, true);
  assert.equal(p3.trailing.active, false);
  assert.equal(p3.time.toNegativeCutMs, 50 * 60000);
  assert.equal(p3.time.negativeCutApplies, true);
  assert.equal(p3.time.toMaxHoldMs, 230 * 60000);
  assert.equal(p4.trailing.active, true);
  near(p4.trailing.stopPrice, 1.32);
  assert.equal(p4.trailing.distancePct, 6.061);
  assert.equal(p4.stop8.armed, false, "con trailing activo el −8 % queda reemplazado");
  assert.equal(s2.shadow, true);
});

test("tickStall: true con posición abierta y tick > 6 s; false sin posiciones", () => {
  const { dir, now } = makeDataDir();
  const t = buildDashboard({ dataDir: dir, env: {}, nowMs: now }).ticks;
  assert.deepEqual(t.openPositions, { paper: 2, shadow: 1, total: 3 });
  assert.equal(t.lastTickAt, now - 8000);
  assert.equal(t.tickStall, true);
  assert.equal(t.recent.length, 3);
  assert.deepEqual(Object.keys(t.recent[0]).sort(), ["error", "poolSol", "price", "rpcUsed", "shadow", "source", "stale", "tradeId", "tsMs"].sort());
  assert.equal(t.recent[0].tsMs, now - 8000, "más reciente primero");
  const fresh = buildDashboard({ dataDir: dir, env: {}, nowMs: now - 4000 }).ticks;
  assert.equal(fresh.tickStall, false, "4 s desde el último tick ⇒ sin alarma");
  assert.equal(computeTickStall({ openPositions: { total: 0 }, lastTickAt: now - 600000, nowMs: now }).tickStall, false);
  assert.equal(computeTickStall({ openPositions: { total: 1 }, lastTickAt: null, nowMs: now }).tickStall, true);
  // sin posiciones abiertas en el volumen
  const dir2 = fs.mkdtempSync(path.join(path.dirname(dir), "kairo-empty-"));
  fs.writeFileSync(path.join(dir2, "ticks.jsonl"), JSON.stringify({ tradeId: "old", tsMs: now - 3600000, price: 1 }) + "\n");
  const e = buildDashboard({ dataDir: dir2, env: {}, nowMs: now });
  assert.equal(e.ticks.tickStall, false);
  assert.deepEqual(e.ticks.openPositions, { paper: 0, shadow: 0, total: 0 });
});

test("compras sombra: precio de seguimiento y costo real por bandera", () => {
  const { dir, now } = makeDataDir();
  const s = buildDashboard({ dataDir: dir, env: {}, nowMs: now }).shadow;
  assert.equal(s.openCount, 1);
  assert.equal(s.closedCount, 1);
  const s2 = s.rows.find((r) => r.id === "S2");
  assert.equal(s2.followPrice, 2.2);
  assert.equal(s2.resultPct, 10);
  assert.equal(s2.resultUsd, 25);
  assert.equal(s2.estimated, true);
  const f = Object.fromEntries(s.flags.map((x) => [x.flag, x]));
  assert.equal(f.SAME_SLOT_ABSORB_GE_80PCT.flagCostUsd, -20);
  assert.equal(f.SAME_SLOT_ABSORB_GE_80PCT.interpretation, "perdida_evitada");
  assert.equal(f.BUYER_COSIGNED_CREATE.flagCostUsd, null, "abierta ⇒ sin costo realizado");
  assert.equal(f.BUYER_COSIGNED_CREATE.unrealizedUsd, 25);
  assert.equal(s.pendingFollowups, 1);
});

test("volumen vacío ⇒ estados vacíos honestos (sin datos inventados)", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "kairo-none-"));
  const d = buildDashboard({ dataDir: dir, env: {}, nowMs: Date.now() });
  assert.equal(d.equity.points.length, 0);
  assert.equal(d.metrics.winRate, null);
  assert.equal(d.metrics.netPnlUsd, null);
  assert.equal(d.rejects.totalSavedUsd, null);
  assert.equal(d.positions.length, 0);
  assert.equal(d.ticks.lastTickAt, null);
  assert.equal(d.ticks.tickStall, false);
  assert.equal(d.health.ok, false);
  assert.equal(d.health.mode, null);
});

test("caché por mtime: un append nuevo se ve en la siguiente lectura (tiempo real)", () => {
  const { dir, now } = makeDataDir();
  clearCache();
  assert.equal(buildDashboard({ dataDir: dir, env: {}, nowMs: now }).ticks.recent.length, 3);
  fs.appendFileSync(path.join(dir, "ticks.jsonl"), JSON.stringify({ tradeId: "T3", tsMs: now - 1000, price: 0.0000965, poolSol: 119, source: "ws", stale: false, rpcUsed: "helius" }) + "\n");
  const t = buildDashboard({ dataDir: dir, env: {}, nowMs: now }).ticks;
  assert.equal(t.recent.length, 4);
  assert.equal(t.tickStall, false);
  assert.equal(parseJsonl("{}\n{bad\n\n{\"a\":1}").bad, 1);
});

test("enmascarado estricto de secretos", () => {
  const env = { ...SECRETS, TELEGRAM_CHAT_ID: "12345", KAIRO_MODE: "paper", FALLBACK_RPC_URL: "https://api.mainnet-beta.solana.com", KAIRO_OFFICIAL_MIGRATORS: "39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg" };
  const vars = listVars(env);
  const json = JSON.stringify(vars);
  for (const frag of SECRET_FRAGMENTS) assert.ok(!json.includes(frag), "fuga de " + frag);
  const by = Object.fromEntries(vars.map((v) => [v.name, v]));
  assert.deepEqual(by.TELEGRAM_BOT_TOKEN, { name: "TELEGRAM_BOT_TOKEN", sensitive: true, configured: true, masked: "••••••••", editable: true });
  assert.equal(by.HELIUS_RPC_URL.sensitive, true, "URL con api-key embebida es secreta");
  assert.equal(by.HELIUS_RPC_URL.value, undefined);
  assert.equal(by.RAILWAY_API_TOKEN.masked, "••••••••");
  assert.equal(by.KAIRO_ADMIN_KEY.editable, false);
  assert.deepEqual(by.TELEGRAM_CHAT_ID, { name: "TELEGRAM_CHAT_ID", sensitive: true, configured: true, masked: "••••••••", editable: true });
  assert.ok(!json.includes("12345"), "TELEGRAM_CHAT_ID nunca se filtra");
  assert.equal(by.KAIRO_OFFICIAL_MIGRATORS.value, env.KAIRO_OFFICIAL_MIGRATORS);
  assert.equal(describeVar("HELIUS_API_KEY", {}).configured, false);
  assert.equal(describeVar("HELIUS_API_KEY", {}).masked, null);
  assert.equal(isSensitive("SOME_URL", "https://user:pass@host/x"), true);
  assert.ok(!EDITABLE_VARS.includes("KAIRO_DATA_DIR"));
});

test("control: clave admin obligatoria y config de Railway", () => {
  assert.equal(checkAdmin("x", {}).status, 403);
  assert.equal(checkAdmin("mala", { KAIRO_ADMIN_KEY: "buena" }).status, 401);
  assert.equal(checkAdmin("buena", { KAIRO_ADMIN_KEY: "buena" }).ok, true);
  const off = railwayConfig({});
  assert.equal(off.enabled, false);
  assert.deepEqual(off.missing, ["RAILWAY_API_TOKEN", "projectId", "environmentId", "serviceId"]);
  const on = railwayConfig({ RAILWAY_API_TOKEN: "t", RAILWAY_PROJECT_ID: "p", RAILWAY_ENVIRONMENT_ID: "e", RAILWAY_SERVICE_ID: "s" });
  assert.equal(on.enabled, true);
  assert.equal(on.headers.Authorization, "Bearer t");
});
