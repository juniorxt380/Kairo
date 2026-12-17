import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "./lib/api";
import { fmtDateTime, fmtPct, fmtUsd, fmtNum, fmtUptime, tone, isNum, dash } from "./lib/format";
import { Pill, Dot } from "./components/ui";
import { EquitySection, HealthSection, PositionsSection, TicksSection, RejectsSection, ShadowSection } from "./components/sections";
import { ControlSection } from "./components/Control";

export default function App() {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [auto, setAuto] = useState(true);
  const [loading, setLoading] = useState(false);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true; setLoading(true);
    try { setD(await getJson("/api/dashboard")); setErr(null); } catch (e: any) { setErr(e.message); }
    inFlight.current = false; setLoading(false);
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => { if (!auto) return; const id = setInterval(refresh, 3000); return () => clearInterval(id); }, [auto, refresh]);

  if (!d) return <div className="boot"><div className="logo">KAIRO</div><div className="muted">{err ? "Sin conexión con /api/dashboard: " + err : "Conectando con /app/data…"}</div></div>;
  const h = d.health, m = d.metrics, t = d.ticks;
  return (
    <div className="app">
      <header className="top">
        <div className="brand"><span className="logo">KAIRO</span><span className="muted small">mesa de radar · Solana pump.fun</span></div>
        <div className="top-mid">
          <Pill kind={h.mode === "live" ? "warn" : "ok"}>{(h.mode ?? "?").toUpperCase()}</Pill>
          <span className="st"><Dot kind={h.ok ? "ok" : "bad"} />worker {h.workerReachable ? "vivo" : "sin respuesta"}</span>
          <span className="st"><Dot kind={h.heliusConfigured ? "ok" : "bad"} />Helius</span>
          <span className="st"><Dot kind={h.circuitBreaker?.state === "CLOSED" ? "ok" : h.circuitBreaker ? "bad" : "muted"} />CB {h.circuitBreaker?.state ?? dash}</span>
          <span className="st"><Dot kind={h.telegramConfigured ? "ok" : "bad"} />Telegram</span>
          <span className="st muted">uptime <span className="num">{fmtUptime(h.uptimeSec)}</span></span>
        </div>
        <div className="top-r">
          <span className="mono small muted">{fmtDateTime(d.generatedAtMs)}</span>
          <label className="auto"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> auto 3 s</label>
          <button className="btn" onClick={refresh} disabled={loading}>{loading ? "…" : "Actualizar"}</button>
        </div>
      </header>
      {err && <div className="banner warn">Última actualización falló ({err}); se muestran los datos previos.</div>}
      {t.tickStall && <div className="banner stall-banner">TICK ESTANCADO · {fmtNum(t.openPositions.total)} posición(es) abierta(s) y el último tick fue {isNum(t.tickAgeMs) ? "hace " + Math.round(t.tickAgeMs / 1000) + " s" : "nunca"} (umbral {t.stallMs / 1000} s)</div>}
      <section className="ribbon">
        <div className="kpi"><span>Win rate</span><b className="num">{fmtPct(m.winRate, 1, false)}</b><i>{m.closedCount} cierres</i></div>
        <div className="kpi"><span>Neto</span><b className={"num " + tone(m.netPnlUsd)}>{fmtUsd(m.netPnlUsd, true)}</b><i>papel · $250 por entrada</i></div>
        <div className="kpi"><span>Verde / roja</span><b className="num"><span className="pos">{m.greenCount}</span> / <span className="neg">{m.redCount}</span></b><i>ratio {m.greenRedRatio ?? dash}</i></div>
        <div className="kpi"><span>Brecha del stop</span><b className={"num " + (isNum(m.avgStopGapPct) && m.avgStopGapPct < 0 ? "neg" : "")}>{fmtPct(m.avgStopGapPct, 2)}</b><i>máx {fmtPct(m.maxStopGapPct, 2)} · n={m.stopGapCount}</i></div>
        <div className="kpi"><span>Profit factor</span><b className="num">{m.profitFactor ?? dash}</b><i>prom. G {fmtUsd(m.avgWinUsd)} · P {fmtUsd(m.avgLossUsd)}</i></div>
        <div className="kpi"><span>Rechazos</span><b className="num">{fmtNum(d.rejects.totalRejects)}</b><i>ahorrado {fmtUsd(d.rejects.totalSavedUsd, true)}</i></div>
        <div className="kpi"><span>Abiertas</span><b className="num">{t.openPositions.paper} <span className="muted">+{t.openPositions.shadow}s</span></b><i>papel + sombra</i></div>
      </section>
      <main className="grid">
        <EquitySection d={d} />
        <HealthSection d={d} />
        <PositionsSection d={d} />
        <TicksSection d={d} />
        <RejectsSection d={d} />
        <ShadowSection d={d} />
        <ControlSection runningMode={h.mode} />
      </main>
      <footer className="foot-app muted small">Fuente: <span className="mono">{d.dataDir}</span> · trades.json {d.files.tradesJson.count} · trades.jsonl {d.files.tradesJsonl.count} · rejects.jsonl {d.files.rejectsJsonl.lines} líneas · horas en America/Bogota (COT, UTC−5) · /health vía {h.source ?? "—"}</footer>
    </div>
  );
}
