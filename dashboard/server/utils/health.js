// /health del servicio unificado: proxy al worker kairo.js (127.0.0.1:3099) con respaldo honesto en heartbeat.json.
import { dataPaths, readHeartbeat } from "./kairoData.js";

export const dataDirFrom = (env = process.env) => env.KAIRO_DATA_DIR || "/app/data";
export const workerHealthUrl = (env = process.env) => env.KAIRO_WORKER_HEALTH_URL || "http://127.0.0.1:" + (env.KAIRO_WORKER_HEALTH_PORT || 3099) + "/health";

export async function fetchWorkerHealth(env = process.env, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  const url = workerHealthUrl(env);
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json();
    if (body && typeof body === "object") return { ok: true, httpStatus: res.status, body };
    return { ok: false, error: "invalid_body" };
  } catch (e) {
    return { ok: false, error: String(e?.cause?.code || e?.name || e?.message || e) };
  }
}

/** Devuelve { status, body, source }. Todos los campos del worker se preservan tal cual; solo se añade "dashboard". */
export async function getHealth({ env = process.env, nowMs = Date.now(), fetchImpl = fetch, staleMs = 120000 } = {}) {
  const dataDir = dataDirFrom(env);
  const dashboard = { ok: true, uptimeSec: Math.round(process.uptime()), workerHealthUrl: workerHealthUrl(env), dataDir };
  const w = await fetchWorkerHealth(env, { fetchImpl });
  if (w.ok) {
    return { status: w.httpStatus >= 200 && w.httpStatus < 600 ? w.httpStatus : 200, source: "worker", body: { ...w.body, dashboard: { ...dashboard, source: "worker", workerReachable: true } } };
  }
  const hb = readHeartbeat(dataPaths(dataDir, env), { nowMs, staleMs });
  if (hb.data) {
    const body = { ...hb.data, ok: hb.data.ok === true && hb.fresh, dashboard: { ...dashboard, source: "heartbeat", workerReachable: false, workerError: w.error, workerStarting: true, heartbeatAgeMs: hb.ageMs, heartbeatFresh: hb.fresh } };
    return { status: hb.fresh ? 200 : 503, source: "heartbeat", body };
  }
  return { status: 503, source: "none", body: { ok: false, status: "worker_unreachable", dashboard: { ...dashboard, source: "none", workerReachable: false, workerError: w.error, heartbeatFound: false } } };
}
