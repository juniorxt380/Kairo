import { defineEventHandler, setResponseStatus, setResponseHeader } from "h3";
import { getHealth, dataDirFrom } from "../utils/health.js";
import { buildDashboard } from "../utils/kairoData.js";

export default defineEventHandler(async (event) => {
  const h = await getHealth({ env: process.env });
  // Si el worker aún no publica los campos de ticks de Brian, se completan desde /app/data (sin pisar los del worker).
  if (h.body && (h.body.lastTickAt === undefined || h.body.tickStall === undefined || !h.body.openPositions || Array.isArray(h.body.openPositions))) {
    try {
      const d = buildDashboard({ dataDir: dataDirFrom(process.env), env: process.env, health: h.source === "worker" ? h.body : null });
      const computed = {};
      if (h.body.lastTickAt === undefined) { h.body.lastTickAt = d.ticks.lastTickAt; computed.lastTickAt = true; }
      if (h.body.tickStall === undefined) { h.body.tickStall = d.ticks.tickStall; computed.tickStall = true; }
      if (Array.isArray(h.body.openPositions)) { h.body.openPositionsDetail = h.body.openPositions; h.body.openPositions = d.ticks.openPositions; computed.openPositions = true; }
      else if (!h.body.openPositions) { h.body.openPositions = d.ticks.openPositions; computed.openPositions = true; }
      h.body.dashboard.computedFromVolume = computed;
    } catch (e) { h.body.dashboard.computeError = String(e?.message || e); }
  }
  setResponseHeader(event, "cache-control", "no-store");
  setResponseStatus(event, h.status);
  return h.body;
});
