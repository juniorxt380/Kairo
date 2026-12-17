// Worker falso para tests: imita el /health de kairo.js en KAIRO_HEALTH_HOST:KAIRO_HEALTH_PORT y registra señales.
import http from "node:http";
import fs from "node:fs";
const port = Number(process.env.KAIRO_HEALTH_PORT);
const host = process.env.KAIRO_HEALTH_HOST;
const marker = process.env.FAKE_WORKER_MARKER;
const startedAt = Date.now();
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, status: "ok", role: "worker", pid: process.pid, mode: "paper", telegramConfigured: true, uptimeSec: Math.round((Date.now() - startedAt) / 1000), restarts: 0, boundHost: host, boundPort: port, envPORT: process.env.PORT,
    rpc: { primary: "helius@mainnet.helius-rpc.com", fallback: "public_rpc@api.mainnet-beta.solana.com", heliusConfigured: true, wsConfigured: true, calls: 7, failures: 0, circuitBreaker: { state: "CLOSED", consecutiveFailures: 0, trips: 0 } },
    lastTickAt: null, openPositions: { paper: 0, shadow: 0, total: 0 }, tickStall: false, followupsDroppedOverCap: 0, rejectsCount: 3, pendingFollowups: 2, ticksWritten: 0 }));
});
server.listen(port, host);
const stop = (sig) => { if (marker) fs.writeFileSync(marker, sig); server.close(() => process.exit(0)); };
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
