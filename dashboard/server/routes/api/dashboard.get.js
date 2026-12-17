import { defineEventHandler, setResponseHeader } from "h3";
import { getHealth, dataDirFrom } from "../../utils/health.js";
import { buildDashboard } from "../../utils/kairoData.js";
import { railwayConfig } from "../../utils/railway.js";

export default defineEventHandler(async (event) => {
  const h = await getHealth({ env: process.env });
  const health = h.source === "none" ? null : h.body;
  const payload = buildDashboard({ dataDir: dataDirFrom(process.env), env: process.env, health, healthSource: h.source, dashboardUptimeSec: Math.round(process.uptime()) });
  payload.health.httpStatus = h.status;
  payload.health.workerReachable = h.body?.dashboard?.workerReachable ?? false;
  payload.control = { railwayControlEnabled: railwayConfig(process.env).enabled, adminKeyRequired: true, adminKeyConfigured: Boolean(process.env.KAIRO_ADMIN_KEY) };
  setResponseHeader(event, "cache-control", "no-store");
  return payload;
});
