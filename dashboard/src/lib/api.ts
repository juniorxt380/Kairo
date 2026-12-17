export async function getJson<T = any>(url: string): Promise<T> {
  const r = await fetch(url, { cache: "no-store" });
  const body = await r.json().catch(() => null);
  if (!body) throw new Error("HTTP " + r.status);
  return body as T;
}
export async function postJson<T = any>(url: string, data: unknown, adminKey: string): Promise<{ status: number; body: T }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-kairo-admin-key": adminKey }, body: JSON.stringify(data) });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}
