import { defineEventHandler, readBody, getHeader, setResponseStatus } from "h3";
import { EDITABLE_VARS, describeVar, isSensitive } from "../../../utils/kairoData.js";
import { railwayConfig, upsertVariable, checkAdmin } from "../../../utils/railway.js";

export default defineEventHandler(async (event) => {
  const auth = checkAdmin(getHeader(event, "x-kairo-admin-key"), process.env);
  if (!auth.ok) { setResponseStatus(event, auth.status); return { ok: false, error: auth.error, hint: auth.hint }; }
  const body = (await readBody(event).catch(() => null)) || {};
  const name = String(body.name || "");
  if (!EDITABLE_VARS.includes(name)) { setResponseStatus(event, 400); return { ok: false, error: "variable_not_editable", name }; }
  if (name === "KAIRO_MODE") { setResponseStatus(event, 400); return { ok: false, error: "use_mode_endpoint", hint: "Usa POST /api/control/mode con confirm: true." }; }
  if (body.value === undefined || body.value === null || String(body.value).length > 4096) { setResponseStatus(event, 400); return { ok: false, error: "invalid_value" }; }
  const value = String(body.value);
  const r = await upsertVariable(railwayConfig(process.env), name, value, { skipDeploys: body.skipDeploys === true });
  if (!r.ok) { setResponseStatus(event, r.status); return { ok: false, error: r.error, missing: r.missing, detail: r.detail ?? null, name }; }
  const sensitive = isSensitive(name, value);
  // Respuesta sin el valor si es secreto. Lo que corre ahora en el proceso no cambia hasta el redeploy.
  return { ok: true, name, sensitive, updatedInRailway: true, value: sensitive ? undefined : value, masked: sensitive ? "••••••••" : undefined, runningProcess: describeVar(name, process.env), redeployTriggeredByRailway: body.skipDeploys !== true };
});
