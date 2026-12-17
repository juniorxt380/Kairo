import { defineEventHandler, setResponseHeader } from "h3";
import { listVars, EDITABLE_VARS } from "../../../utils/kairoData.js";
import { railwayConfig } from "../../../utils/railway.js";

export default defineEventHandler((event) => {
  const rw = railwayConfig(process.env);
  setResponseHeader(event, "cache-control", "no-store");
  return {
    vars: listVars(process.env),
    editable: EDITABLE_VARS,
    mode: process.env.KAIRO_MODE === "live" ? "live" : "paper",
    railwayControlEnabled: rw.enabled,
    railwayMissing: rw.missing,
    adminKeyConfigured: Boolean(process.env.KAIRO_ADMIN_KEY),
    note: "Los valores de secretos nunca salen del servidor: solo { masked, configured, sensitive }. Los cambios se aplican en Railway y requieren redeploy para llegar al proceso.",
  };
});
