import { defineEventHandler, readBody, getHeader, setResponseStatus } from "h3";
import { railwayConfig, upsertVariable, checkAdmin } from "../../../utils/railway.js";

export default defineEventHandler(async (event) => {
  const auth = checkAdmin(getHeader(event, "x-kairo-admin-key"), process.env);
  if (!auth.ok) { setResponseStatus(event, auth.status); return { ok: false, error: auth.error, hint: auth.hint }; }
  const body = (await readBody(event).catch(() => null)) || {};
  if (body.mode !== "paper" && body.mode !== "live") { setResponseStatus(event, 400); return { ok: false, error: "invalid_mode", allowed: ["paper", "live"] }; }
  if (body.confirm !== true) { setResponseStatus(event, 400); return { ok: false, error: "confirmation_required" }; }
  // Pasar a LIVE (dinero real) exige además confirmación explícita escrita: confirmText === "LIVE".
  if (body.mode === "live" && body.confirmText !== "LIVE") { setResponseStatus(event, 400); return { ok: false, error: "live_confirmation_text_required", hint: "Para pasar a live envía { mode: 'live', confirm: true, confirmText: 'LIVE' }." }; }
  const previous = process.env.KAIRO_MODE === "live" ? "live" : "paper";
  const r = await upsertVariable(railwayConfig(process.env), "KAIRO_MODE", body.mode);
  if (!r.ok) { setResponseStatus(event, r.status); return { ok: false, error: r.error, missing: r.missing, detail: r.detail ?? null, requested: body.mode, runningMode: previous }; }
  return { ok: true, requested: body.mode, previous, runningMode: previous, updatedInRailway: true, note: "KAIRO_MODE actualizado en Railway; el proceso actual sigue en '" + previous + "' hasta que termine el redeploy." };
});
