// Fallback SPA: cualquier GET que no sea /api ni un asset estático devuelve index.html.
import { defineEventHandler, getRequestURL, setResponseStatus, setResponseHeader } from "h3";
import { useStorage } from "nitropack/runtime";

export default defineEventHandler(async (event) => {
  const { pathname } = getRequestURL(event);
  if (pathname.startsWith("/api/") || event.method !== "GET") { setResponseStatus(event, 404); return { ok: false, error: "not_found", path: pathname }; }
  const html = await useStorage("assets:spa").getItem("index.html");
  if (!html) { setResponseStatus(event, 503); return { ok: false, error: "spa_not_built" }; }
  setResponseHeader(event, "content-type", "text/html; charset=utf-8");
  setResponseHeader(event, "cache-control", "no-cache");
  return typeof html === "string" ? html : new TextDecoder().decode(html);
});
