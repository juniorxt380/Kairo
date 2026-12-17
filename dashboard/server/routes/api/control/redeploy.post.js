import { defineEventHandler, readBody, getHeader, setResponseStatus } from "h3";
import { railwayConfig, redeployService, checkAdmin } from "../../../utils/railway.js";

export default defineEventHandler(async (event) => {
  const auth = checkAdmin(getHeader(event, "x-kairo-admin-key"), process.env);
  if (!auth.ok) { setResponseStatus(event, auth.status); return { ok: false, error: auth.error, hint: auth.hint }; }
  const body = (await readBody(event).catch(() => null)) || {};
  if (body.confirm !== true) { setResponseStatus(event, 400); return { ok: false, error: "confirmation_required" }; }
  const r = await redeployService(railwayConfig(process.env));
  if (!r.ok) { setResponseStatus(event, r.status); return { ok: false, error: r.error, missing: r.missing, detail: r.detail ?? null }; }
  return { ok: true, redeployRequested: true, result: r.data?.serviceInstanceRedeploy ?? null };
});
