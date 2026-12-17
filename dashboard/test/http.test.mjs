import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeDataDir, freePort, waitForHttp, mockServer, SECRETS, SECRET_FRAGMENTS } from "./helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, ".output", "server", "index.mjs");
const assertNoSecrets = (text, where) => { for (const f of SECRET_FRAGMENTS) assert.ok(!text.includes(f), "secreto filtrado (" + f + ") en " + where); };

function startServer(env) {
  const child = spawn(process.execPath, [entry], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  return { child, output: () => out, stop: () => new Promise((r) => { if (child.exitCode !== null) return r(); child.once("exit", r); child.kill("SIGTERM"); }) };
}

let data, worker, railway, srvA, srvB, baseA, baseB;

before(async () => {
  assert.ok(fs.existsSync(entry), "Falta .output/server/index.mjs: ejecuta npm run build antes de npm test");
  data = makeDataDir();
  // worker falso (lo que respondería kairo.js en 127.0.0.1:3099)
  worker = await mockServer(() => ({ body: { ok: true, status: "ok", role: "worker", mode: "paper", telegramConfigured: true, uptimeSec: 4321, restarts: 0, startedAt: "x", noBuy: false, rpcDegraded: false, rpc: { primary: "helius@mainnet.helius-rpc.com", fallback: "public_rpc@api.mainnet-beta.solana.com", heliusConfigured: true, wsConfigured: true, calls: 11, failures: 0, circuitBreaker: { state: "CLOSED", consecutiveFailures: 0, trips: 0 } }, lastTickAt: data.now - 8000, openPositions: { paper: 2, shadow: 1, total: 3 }, tickStall: true, followupsDroppedOverCap: 0, rejectsCount: 110, pendingFollowups: 141, ticksWritten: 3, persistence: { ticksWritten: 3 }, heartbeatFresh: true } }));
  // GraphQL de Railway falso
  railway = await mockServer((req, body) => {
    if (/variableUpsert/.test(body?.query)) return { body: { data: { variableUpsert: true } } };
    if (/serviceInstanceRedeploy/.test(body?.query)) return { body: { data: { serviceInstanceRedeploy: true } } };
    return { status: 400, body: { errors: [{ message: "unknown" }] } };
  });
  const common = { ...SECRETS, KAIRO_DATA_DIR: data.dir, KAIRO_MODE: "paper", TELEGRAM_CHAT_ID: "12345", HOST: "127.0.0.1" };
  const pA = await freePort();
  srvA = startServer({ ...common, PORT: String(pA), KAIRO_WORKER_HEALTH_PORT: String(worker.port), KAIRO_RAILWAY_GRAPHQL_URL: "http://127.0.0.1:" + railway.port + "/graphql/v2", RAILWAY_PROJECT_ID: "proj-1", RAILWAY_ENVIRONMENT_ID: "env-1", RAILWAY_SERVICE_ID: "svc-1" });
  baseA = "http://127.0.0.1:" + pA;
  // Servidor B: sin worker (arrancando) y sin token de Railway
  const pB = await freePort(), dead = await freePort();
  const { RAILWAY_API_TOKEN, ...noRailway } = common;
  srvB = startServer({ ...noRailway, PORT: String(pB), KAIRO_WORKER_HEALTH_PORT: String(dead) });
  baseB = "http://127.0.0.1:" + pB;
  await waitForHttp(baseA + "/api/control/vars");
  await waitForHttp(baseB + "/api/control/vars");
});

after(async () => {
  await Promise.all([srvA?.stop(), srvB?.stop(), worker?.close(), railway?.close()]);
});

test("GET / sirve la SPA (React + Vite)", async () => {
  const r = await fetch(baseA + "/");
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<div id="root"><\/div>/);
  const js = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(js, "index.html referencia el bundle");
  const a = await fetch(baseA + js);
  assert.equal(a.status, 200);
  assert.match(a.headers.get("content-type"), /javascript/);
  const deep = await fetch(baseA + "/alguna/ruta");
  assert.equal(deep.status, 200);
  assert.match(await deep.text(), /id="root"/);
  assert.equal((await fetch(baseA + "/api/no-existe")).status, 404);
});

test("GET /health proxea al worker preservando todos sus campos", async () => {
  const r = await fetch(baseA + "/health");
  assert.equal(r.status, 200);
  const h = await r.json();
  for (const k of ["ok", "mode", "telegramConfigured", "rpc", "lastTickAt", "openPositions", "tickStall", "followupsDroppedOverCap", "rejectsCount", "pendingFollowups", "ticksWritten", "uptimeSec", "restarts"]) assert.ok(k in h, "falta " + k);
  assert.equal(h.rejectsCount, 110);
  assert.equal(h.pendingFollowups, 141);
  assert.equal(h.rpc.heliusConfigured, true);
  assert.equal(h.rpc.circuitBreaker.state, "CLOSED");
  assert.deepEqual(h.openPositions, { paper: 2, shadow: 1, total: 3 });
  assert.equal(h.dashboard.source, "worker");
  assert.equal(h.dashboard.workerReachable, true);
});

test("GET /health sin worker: respaldo honesto con heartbeat.json", async () => {
  const r = await fetch(baseB + "/health");
  const h = await r.json();
  assert.equal(r.status, 200, "heartbeat de hace 5 s ⇒ fresco");
  assert.equal(h.dashboard.source, "heartbeat");
  assert.equal(h.dashboard.workerReachable, false);
  assert.equal(h.dashboard.workerStarting, true);
  assert.equal(h.mode, "paper");
  assert.equal(h.rejectsCount, 4);
  assert.equal(typeof h.tickStall, "boolean", "completado desde el volumen");
  assert.deepEqual(h.openPositions, { paper: 2, shadow: 1, total: 3 });
});

test("GET /api/dashboard: payload consolidado en tiempo real desde el volumen", async () => {
  const r = await fetch(baseA + "/api/dashboard");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const text = await r.text();
  assertNoSecrets(text, "/api/dashboard");
  const d = JSON.parse(text);
  assert.deepEqual(d.equity.points.map((p) => p.equityUsd), [75, 53.75, 30]);
  assert.equal(d.metrics.winRate, 33.33);
  assert.equal(d.metrics.netPnlUsd, 30);
  assert.equal(d.metrics.greenRedRatio, 0.5);
  assert.equal(d.metrics.avgStopGapPct, -1);
  assert.equal(d.rejects.totalSavedUsd, 215);
  assert.equal(d.positions.length, 3);
  assert.equal(d.ticks.tickStall, true);
  assert.equal(d.shadow.openCount, 1);
  assert.equal(d.health.source, "worker");
  assert.equal(d.health.heliusConfigured, true);
  assert.equal(d.health.circuitBreaker.state, "CLOSED");
  assert.equal(d.health.uptimeSec, 4321);
  assert.equal(d.control.railwayControlEnabled, true);
  // tiempo real: una línea nueva en ticks.jsonl se ve en la siguiente consulta
  fs.appendFileSync(path.join(data.dir, "ticks.jsonl"), JSON.stringify({ tradeId: "T3", tsMs: Date.now(), price: 0.0000961, poolSol: 119.8, source: "ws", stale: false, shadow: false, rpcUsed: "helius" }) + "\n");
  const d2 = await (await fetch(baseA + "/api/dashboard")).json();
  assert.equal(d2.ticks.recent[0].source, "ws");
  assert.equal(d2.ticks.recent.length, 4);
});

test("GET /api/control/vars nunca devuelve secretos", async () => {
  for (const base of [baseA, baseB]) {
    const r = await fetch(base + "/api/control/vars");
    assert.equal(r.status, 200);
    const text = await r.text();
    assertNoSecrets(text, base + "/api/control/vars");
    const body = JSON.parse(text);
    const by = Object.fromEntries(body.vars.map((v) => [v.name, v]));
    for (const n of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "HELIUS_API_KEY", "HELIUS_RPC_URL", "HELIUS_WS_URL", "KAIRO_ADMIN_KEY"]) {
      assert.equal(by[n].sensitive, true, n);
      assert.equal(by[n].masked, "••••••••", n);
      assert.equal(by[n].configured, true, n);
      assert.equal("value" in by[n], false, n);
    }
    assert.ok(!text.includes("12345"), "el chat ID de Telegram nunca sale en el endpoint público");
    assert.equal(by.KAIRO_MODE.value, "paper");
  }
  const a = await (await fetch(baseA + "/api/control/vars")).json();
  const b = await (await fetch(baseB + "/api/control/vars")).json();
  assert.equal(a.railwayControlEnabled, true);
  assert.equal(b.railwayControlEnabled, false);
  assert.ok(b.railwayMissing.includes("RAILWAY_API_TOKEN"));
});

const post = (base, p, body, key) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-kairo-admin-key": key } : {}) }, body: JSON.stringify(body) });

test("POST /api/control/mode: clave admin + confirmación + Railway variableUpsert real", async () => {
  assert.equal((await post(baseA, "/api/control/mode", { mode: "live", confirm: true })).status, 401);
  assert.equal((await post(baseA, "/api/control/mode", { mode: "live", confirm: true }, "mala")).status, 401);
  assert.equal((await post(baseA, "/api/control/mode", { mode: "live" }, SECRETS.KAIRO_ADMIN_KEY)).status, 400);
  assert.equal((await post(baseA, "/api/control/mode", { mode: "turbo", confirm: true }, SECRETS.KAIRO_ADMIN_KEY)).status, 400);
  // live exige además confirmText "LIVE" (clave admin + confirmación explícita reforzada)
  const before = railway.calls.length;
  const noText = await post(baseA, "/api/control/mode", { mode: "live", confirm: true }, SECRETS.KAIRO_ADMIN_KEY);
  assert.equal(noText.status, 400);
  assert.equal((await noText.json()).error, "live_confirmation_text_required");
  assert.equal((await post(baseA, "/api/control/mode", { mode: "live", confirm: true, confirmText: "live" }, SECRETS.KAIRO_ADMIN_KEY)).status, 400);
  assert.equal((await post(baseA, "/api/control/mode", { mode: "live", confirm: true, confirmText: "LIVE" })).status, 401, "sin clave admin no basta el texto");
  assert.equal(railway.calls.length, before, "nada llegó a Railway sin la confirmación completa");
  const r = await post(baseA, "/api/control/mode", { mode: "live", confirm: true, confirmText: "LIVE" }, SECRETS.KAIRO_ADMIN_KEY);
  const b = await r.json();
  assert.equal(r.status, 200);
  assert.equal(b.ok, true);
  assert.equal(b.requested, "live");
  assert.equal(b.runningMode, "paper", "no finge que el proceso ya cambió");
  const call = railway.calls[before];
  assert.equal(call.headers.authorization, "Bearer " + SECRETS.RAILWAY_API_TOKEN);
  assert.match(call.body.query, /variableUpsert/);
  assert.deepEqual(call.body.variables.input, { projectId: "proj-1", environmentId: "env-1", serviceId: "svc-1", name: "KAIRO_MODE", value: "live" });
  // sin token de Railway: estado real, sin fingir éxito
  const rb = await post(baseB, "/api/control/mode", { mode: "live", confirm: true, confirmText: "LIVE" }, SECRETS.KAIRO_ADMIN_KEY);
  assert.equal(rb.status, 503);
  const bb = await rb.json();
  assert.equal(bb.ok, false);
  assert.equal(bb.error, "railway_control_disabled");
});

test("POST /api/control/vars: solo variables permitidas y sin eco de secretos", async () => {
  const k = SECRETS.KAIRO_ADMIN_KEY;
  assert.equal((await post(baseA, "/api/control/vars", { name: "KAIRO_DATA_DIR", value: "/tmp" }, k)).status, 400);
  assert.equal((await post(baseA, "/api/control/vars", { name: "KAIRO_MODE", value: "live" }, k)).status, 400);
  const newSecret = "tg-SECRET-NEW-VALUE-123";
  const r = await post(baseA, "/api/control/vars", { name: "TELEGRAM_BOT_TOKEN", value: newSecret }, k);
  const text = await r.text();
  assert.equal(r.status, 200);
  assert.ok(!text.includes(newSecret), "el valor nuevo no vuelve en la respuesta");
  assertNoSecrets(text, "POST /api/control/vars");
  const b = JSON.parse(text);
  assert.equal(b.sensitive, true);
  assert.equal(b.masked, "••••••••");
  const last = railway.calls[railway.calls.length - 1];
  assert.equal(last.body.variables.input.name, "TELEGRAM_BOT_TOKEN");
  assert.equal(last.body.variables.input.value, newSecret, "el secreto llega a Railway");
  const r2 = await (await post(baseA, "/api/control/vars", { name: "KAIRO_ENTRY_SIZE_USD", value: "300" }, k)).json();
  assert.equal(r2.ok, true);
  assert.equal(r2.value, "300");
});

test("POST /api/control/redeploy: serviceInstanceRedeploy con confirmación", async () => {
  const k = SECRETS.KAIRO_ADMIN_KEY;
  assert.equal((await post(baseA, "/api/control/redeploy", {}, k)).status, 400);
  const r = await post(baseA, "/api/control/redeploy", { confirm: true }, k);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).redeployRequested, true);
  const last = railway.calls[railway.calls.length - 1];
  assert.match(last.body.query, /serviceInstanceRedeploy/);
  assert.deepEqual(last.body.variables, { serviceId: "svc-1", environmentId: "env-1" });
  assert.equal((await post(baseB, "/api/control/redeploy", { confirm: true }, k)).status, 503);
});

test("sin KAIRO_ADMIN_KEY configurada los controles de escritura quedan cerrados", async () => {
  const p = await freePort();
  const { KAIRO_ADMIN_KEY, ...env } = SECRETS;
  const s = startServer({ ...env, KAIRO_DATA_DIR: data.dir, PORT: String(p), HOST: "127.0.0.1", KAIRO_WORKER_HEALTH_PORT: String(worker.port) });
  try {
    await waitForHttp("http://127.0.0.1:" + p + "/api/control/vars");
    const r = await post("http://127.0.0.1:" + p, "/api/control/mode", { mode: "live", confirm: true }, "lo-que-sea");
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, "admin_key_not_configured");
  } finally { await s.stop(); }
});
