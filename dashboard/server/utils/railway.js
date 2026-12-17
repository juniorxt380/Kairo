// Control de Railway vía GraphQL público (variableUpsert / serviceInstanceRedeploy). Nunca devuelve valores de secretos.
import crypto from "node:crypto";

export const DEFAULT_GRAPHQL_URL = "https://backboard.railway.com/graphql/v2";

export function railwayConfig(env = process.env) {
  const accountToken = env.RAILWAY_API_TOKEN || "";
  const projectToken = env.RAILWAY_PROJECT_TOKEN || "";
  const ids = {
    projectId: env.KAIRO_RAILWAY_PROJECT_ID || env.RAILWAY_PROJECT_ID || "",
    environmentId: env.KAIRO_RAILWAY_ENVIRONMENT_ID || env.RAILWAY_ENVIRONMENT_ID || "",
    serviceId: env.KAIRO_RAILWAY_SERVICE_ID || env.RAILWAY_SERVICE_ID || "",
  };
  const missing = [];
  if (!accountToken && !projectToken) missing.push("RAILWAY_API_TOKEN");
  for (const [k, v] of Object.entries(ids)) if (!v) missing.push(k);
  return {
    url: env.KAIRO_RAILWAY_GRAPHQL_URL || DEFAULT_GRAPHQL_URL,
    headers: accountToken ? { Authorization: "Bearer " + accountToken } : projectToken ? { "Project-Access-Token": projectToken } : {},
    ids,
    enabled: missing.length === 0,
    missing,
  };
}

export async function railwayGql(cfg, query, variables, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (!cfg.enabled) return { ok: false, status: 503, error: "railway_control_disabled", missing: cfg.missing };
  let res;
  try {
    res = await fetchImpl(cfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...cfg.headers },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { ok: false, status: 502, error: "railway_unreachable", detail: String(e?.message || e) };
  }
  let body = null;
  try { body = await res.json(); } catch {}
  if (!res.ok || !body || (Array.isArray(body.errors) && body.errors.length)) {
    return { ok: false, status: 502, error: "railway_error", httpStatus: res.status, detail: (body?.errors || []).map((e) => e.message).join("; ") || null };
  }
  return { ok: true, status: 200, data: body.data };
}

export const VARIABLE_UPSERT = "mutation KairoVariableUpsert($input: VariableUpsertInput!) { variableUpsert(input: $input) }";
export const SERVICE_REDEPLOY = "mutation KairoRedeploy($serviceId: String!, $environmentId: String!) { serviceInstanceRedeploy(serviceId: $serviceId, environmentId: $environmentId) }";

export function upsertVariable(cfg, name, value, opts = {}) {
  const input = { projectId: cfg.ids.projectId, environmentId: cfg.ids.environmentId, serviceId: cfg.ids.serviceId, name, value: String(value) };
  if (opts.skipDeploys === true) input.skipDeploys = true;
  return railwayGql(cfg, VARIABLE_UPSERT, { input }, opts);
}

export function redeployService(cfg, opts = {}) {
  return railwayGql(cfg, SERVICE_REDEPLOY, { serviceId: cfg.ids.serviceId, environmentId: cfg.ids.environmentId }, opts);
}

/**
 * Autorización de escritura. Por seguridad (el panel es público y puede pasar KAIRO a live), las escrituras
 * exigen KAIRO_ADMIN_KEY configurada y la cabecera x-kairo-admin-key igual. Sin clave configurada: 403.
 */
export function checkAdmin(headerValue, env = process.env) {
  const key = env.KAIRO_ADMIN_KEY || "";
  if (!key) return { ok: false, status: 403, error: "admin_key_not_configured", hint: "Define KAIRO_ADMIN_KEY en Railway para habilitar los controles de escritura." };
  const given = String(headerValue || "");
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(key).digest();
  if (!given || !crypto.timingSafeEqual(a, b)) return { ok: false, status: 401, error: "invalid_admin_key" };
  return { ok: true };
}
