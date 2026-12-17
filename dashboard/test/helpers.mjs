import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";

export const SECRETS = {
  TELEGRAM_BOT_TOKEN: "7777777:tg-SECRET-AAHq9xyzTOKEN",
  HELIUS_API_KEY: "helius-SECRET-0f1e2d3c",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=helius-SECRET-0f1e2d3c",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api-key=helius-SECRET-0f1e2d3c",
  RAILWAY_API_TOKEN: "rw-SECRET-railway-token-9999",
  KAIRO_ADMIN_KEY: "admin-SECRET-key-42",
};
export const SECRET_FRAGMENTS = ["tg-SECRET", "AAHq9xyz", "helius-SECRET", "0f1e2d3c", "rw-SECRET", "admin-SECRET", "7777777"];

const MIN = 60000, H = 3600000;

/** Crea un /app/data simulado con todos los archivos del volumen. Devuelve { dir, now }. */
export function makeDataDir(now = Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-data-"));
  const t1 = { id: "T1", symbol: "WIN", contract: "Win1111pump", poolAddress: "PoolWin", status: "closed", sizeUsd: 250, entryPrice: 1, entryTimeMs: now - 4 * H, exitPrice: 1.3, exitTimeMs: now - 3 * H, resultUsd: 75, resultPct: 30, exitReason: "trailing_stop" };
  const t2 = { id: "T2", symbol: "STOP", contract: "Stop222pump", poolAddress: "PoolStop", status: "closed", sizeUsd: 250, entryPrice: 1, entryTimeMs: now - 150 * MIN, exitPrice: 0.915, exitTimeMs: now - 2 * H, resultUsd: -21.25, resultPct: -8.5, exitReason: "stop_loss_8pct", triggerPrice: 0.915, stopGapPct: -0.5 };
  const t3 = { id: "T3", symbol: "OPEN", contract: "Open333pump", poolAddress: "PoolOpen3", status: "open", sizeUsd: 250, priceUnit: "SOL_PER_TOKEN", entryPrice: 0.0001, entryTimeMs: now - 10 * MIN, lastPrice: 0.000105, peakPrice: 0.000105, trailingActivated: false };
  const t4 = { id: "T4", symbol: "TRAIL", contract: "Trail44pump", poolAddress: "PoolTrail", status: "open", sizeUsd: 250, priceUnit: "SOL_PER_TOKEN", entryPrice: 1, entryTimeMs: now - 50 * MIN, lastPrice: 1.45, peakPrice: 1.5, maxPrice: 1.5, trailingActivated: true };
  fs.writeFileSync(path.join(dir, "trades.json"), JSON.stringify({ version: 2, trades: [t1, t2, t3, t4] }, null, 2));
  const t2old = { ...t2, status: "open", exitTimeMs: null, resultUsd: null, exitReason: null };
  const t5 = { id: "T5", symbol: "GAP", contract: "Gap5555pump", poolAddress: "PoolGap", status: "closed", sizeUsd: 250, entryPrice: 1, entryTimeMs: now - 90 * MIN, exitPrice: 0.905, exitTimeMs: now - 1 * H, resultUsd: -23.75, resultPct: -9.5, exitReason: "stop_loss_8pct", triggerPrice: 0.905, stopGapPct: -1.5 };
  fs.writeFileSync(path.join(dir, "trades.jsonl"), [t2old, t1, t5].map((x) => JSON.stringify(x)).join("\n") + "\n");

  const rejects = [
    { type: "REJECT", id: "r1", tsMs: now - 30 * H, reason: "NO_PUMP_SUFFIX", reasons: ["NO_PUMP_SUFFIX"], flags: [], contract: "Abc", poolAddress: "PoolR1", refPrice: 1 },
    { type: "FOLLOWUP", rejectId: "r1", horizon: "15m", tsMs: now - 30 * H + 15 * MIN, price: 0.6, returnPct: -40 },
    { type: "FOLLOWUP", rejectId: "r1", horizon: "24h", tsMs: now - 6 * H, price: 0.1, returnPct: -90 },
    { type: "REJECT", id: "r2", tsMs: now - 2 * H, reason: "ACCEL_GE_12", reasons: ["ACCEL_GE_12"], flags: [], contract: "Def", poolAddress: "PoolR2", refPrice: 2 },
    { type: "REJECT", id: "r3", tsMs: now - 5 * H - 10000, reason: "ANTIRUG_BLOCKED", reasons: ["ANTIRUG_BLOCKED"], flags: ["SAME_SLOT_ABSORB_GE_80PCT", "UNOFFICIAL_MIGRATOR_SOL_IN_GE_500"], contract: "Ghi1pump", poolAddress: "P1", refPrice: 3 },
    { type: "SHADOW_OPEN", tsMs: now - 5 * H, tradeId: "S1", shadow: true, poolAddress: "P1", entryPrice: 3 },
    { type: "SHADOW_CLOSE", tsMs: now - 4 * H, tradeId: "S1", shadow: true, poolAddress: "P1", resultUsd: -20 },
    { type: "REJECT", id: "r4", tsMs: now - 20 * MIN, reason: "ANTIRUG_BLOCKED", reasons: ["ANTIRUG_BLOCKED"], flags: ["BUYER_COSIGNED_CREATE"], contract: "Jkl1pump", poolAddress: "P2", refPrice: 2 },
  ];
  fs.writeFileSync(path.join(dir, "rejects.jsonl"), rejects.map((x) => JSON.stringify(x)).join("\n") + "\n{corrupt line\n");

  const ticks = [
    { tradeId: "T3", tsMs: now - 12000, price: 0.000098, poolSol: 120.5, source: "poll", stale: false, shadow: false, rpcUsed: "helius@mainnet.helius-rpc.com" },
    { tradeId: "T4", tsMs: now - 9000, price: 1.4, poolSol: 300, source: "poll", stale: false, shadow: false, rpcUsed: "helius@mainnet.helius-rpc.com" },
    { tradeId: "T3", tsMs: now - 8000, price: 0.000096, poolSol: 119.9, source: "poll", stale: false, shadow: false, rpcUsed: "helius@mainnet.helius-rpc.com" },
  ];
  fs.writeFileSync(path.join(dir, "ticks.jsonl"), ticks.map((x) => JSON.stringify(x)).join("\n") + "\n");

  const shadow = {
    version: 1, updatedAtMs: now - 3000, rejectsCount: 4,
    followups: [{ id: "r4", contract: "Jkl1pump", poolAddress: "P2", reasons: ["ANTIRUG_BLOCKED"], flags: ["BUYER_COSIGNED_CREATE"], refPrice: 2, createdMs: now - 20 * MIN, followup15m: { tsMs: now - 5 * MIN, price: 2.24, returnPct: 12 }, followup24h: null }],
    shadows: [
      { id: "S1", symbol: "SHD1", contract: "Ghi1pump", poolAddress: "P1", shadow: true, status: "closed", sizeUsd: 250, flags: ["SAME_SLOT_ABSORB_GE_80PCT", "UNOFFICIAL_MIGRATOR_SOL_IN_GE_500"], entryPrice: 3, entryTimeMs: now - 5 * H, exitPrice: 2.76, exitTimeMs: now - 4 * H, resultUsd: -20, resultPct: -8, exitReason: "stop_loss_8pct" },
      { id: "S2", symbol: "SHD2", contract: "Jkl1pump", poolAddress: "P2", shadow: true, status: "open", sizeUsd: 250, flags: ["BUYER_COSIGNED_CREATE"], entryPrice: 2, entryTimeMs: now - 19 * MIN, lastPrice: 2.2 },
    ],
    shadowedPools: { P1: now - 5 * H, P2: now - 19 * MIN }, dedup: {}, flagStats: {},
  };
  fs.writeFileSync(path.join(dir, "shadow-tracker.json"), JSON.stringify(shadow, null, 2));
  fs.writeFileSync(path.join(dir, "heartbeat.json"), JSON.stringify({ ok: true, status: "ok", role: "worker", mode: "paper", telegramConfigured: true, uptimeSec: 3600, restarts: 0, rpc: { primary: "helius@mainnet.helius-rpc.com", fallback: "public_rpc@api.mainnet-beta.solana.com", heliusConfigured: true, circuitBreaker: { state: "CLOSED" }, calls: 11, failures: 0 }, rejectsCount: 4, pendingFollowups: 1, followupsDroppedOverCap: 0, updatedAtMs: now - 5000 }, null, 2));
  return { dir, now };
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

export async function waitForHttp(url, { timeoutMs = 15000 } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await fetch(url); return r; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timeout esperando " + url + ": " + last?.message);
}

/** Servidor HTTP local que registra peticiones y responde con handler(reqBody). */
export function mockServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let json = null; try { json = JSON.parse(body); } catch {}
      calls.push({ method: req.method, url: req.url, headers: req.headers, body: json });
      const out = handler(req, json);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, calls, port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
}
