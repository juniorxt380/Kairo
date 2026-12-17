const TZ = "America/Bogota";
const dtf = new Intl.DateTimeFormat("es-CO", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const tf = new Intl.DateTimeFormat("es-CO", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const df = new Intl.DateTimeFormat("es-CO", { timeZone: TZ, month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

export const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const dash = "—";

export function fmtDateTime(ms?: number | null) { return isNum(ms) ? dtf.format(new Date(ms)).replace(",", "") + " COT" : dash; }
export function fmtTime(ms?: number | null) { return isNum(ms) ? tf.format(new Date(ms)) : dash; }
export function fmtShort(ms?: number | null) { return isNum(ms) ? df.format(new Date(ms)) : dash; }

export function fmtUsd(v?: number | null, sign = false) {
  if (!isNum(v)) return dash;
  const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (v < 0 ? "−$" : sign && v > 0 ? "+$" : "$") + s;
}
export function fmtPct(v?: number | null, d = 2, sign = true) {
  if (!isNum(v)) return dash;
  return (v < 0 ? "−" : sign && v > 0 ? "+" : "") + Math.abs(v).toFixed(d) + " %";
}
export function fmtNum(v?: number | null, d = 0) { return isNum(v) ? v.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }) : dash; }
export function fmtPrice(v?: number | null) {
  if (!isNum(v)) return dash;
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 1) return v.toFixed(4);
  const digits = Math.min(14, Math.max(4, -Math.floor(Math.log10(a)) + 3));
  return v.toFixed(digits);
}
export function fmtDur(ms?: number | null) {
  if (!isNum(ms)) return dash;
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? h + "h " + String(m).padStart(2, "0") + "m" : m ? m + "m " + String(r).padStart(2, "0") + "s" : r + "s";
}
export function fmtUptime(sec?: number | null) { return isNum(sec) ? fmtDur(sec * 1000) : dash; }
export function shortAddr(a?: string | null, n = 4) { return a ? (a.length > n * 2 + 1 ? a.slice(0, n) + "…" + a.slice(-n) : a) : dash; }
export const tone = (v?: number | null) => (!isNum(v) || v === 0 ? "" : v > 0 ? "pos" : "neg");
