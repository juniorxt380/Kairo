import { useMemo } from "react";
import { ResponsiveContainer, AreaChart, Area, XAxis, YAxis, Tooltip, CartesianGrid, ReferenceLine, BarChart, Bar as RBar, Cell, LineChart, Line } from "recharts";
import { Panel, Empty, Pill, Dot, Stat, Bar } from "./ui";
import { fmtUsd, fmtPct, fmtNum, fmtPrice, fmtDur, fmtTime, fmtShort, fmtDateTime, fmtUptime, shortAddr, tone, isNum, dash } from "../lib/format";

const C = { bg: "#08090b", surf: "#111318", line: "#1e232d", accent: "#8fb8c4", text: "#e8eaed", muted: "#8b929e", green: "#3d9a7a", red: "#c45c5c" };
const axis = { stroke: C.muted, fontSize: 11, tickLine: false, axisLine: { stroke: C.line } } as const;
const tipStyle = { contentStyle: { background: C.surf, border: "1px solid " + C.line, borderRadius: 8, color: C.text, fontSize: 12 }, labelStyle: { color: C.muted }, itemStyle: { color: C.text } };
const GROUP_LABEL: Record<string, string> = { pump: "Pump", accel12x: "Aceleración 12×", antirug_l2: "antiRug capa 2", rpc: "RPC / verificación", otros: "Otros filtros" };

// ───────── 1 · Equity curve
export function EquitySection({ d }: { d: any }) {
  const eq = d.equity;
  const data = eq.points.map((p: any) => ({ ...p, label: fmtShort(p.tsMs) }));
  const last = eq.points[eq.points.length - 1];
  return (
    <Panel title="Curva de equity" kicker="01 · trades.jsonl + trades.json" className="span-8"
      right={<div className="row gap"><Stat label="Equity" value={fmtUsd(eq.finalEquityUsd, true)} cls={tone(eq.finalEquityUsd)} /><Stat label="Drawdown máx." value={fmtUsd(eq.maxDrawdownUsd)} cls={eq.maxDrawdownUsd < 0 ? "neg" : ""} /><Stat label="Cierres" value={fmtNum(eq.count)} /></div>}>
      {data.length === 0 ? (
        <Empty>Sin operaciones de papel cerradas en <code>/app/data</code> todavía. La curva aparece con el primer cierre.</Empty>
      ) : (
        <>
          <div className="chart" style={{ height: 230 }}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id="eqG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={C.accent} stopOpacity={0.35} /><stop offset="100%" stopColor={C.accent} stopOpacity={0} /></linearGradient>
                </defs>
                <CartesianGrid stroke={C.line} vertical={false} />
                <XAxis dataKey="label" {...axis} minTickGap={40} />
                <YAxis {...axis} width={64} tickFormatter={(v) => "$" + v} />
                <Tooltip {...tipStyle} formatter={(v: any, n: any) => [fmtUsd(Number(v)), n === "equityUsd" ? "Equity" : n]} labelFormatter={(_l: any, p: any) => (p?.[0]?.payload ? p[0].payload.symbol + " · " + fmtDateTime(p[0].payload.tsMs) + " · " + (p[0].payload.exitReason ?? "") : "")} />
                <ReferenceLine y={eq.startEquityUsd} stroke={C.muted} strokeDasharray="3 3" />
                <Area type="monotone" dataKey="equityUsd" stroke={C.accent} strokeWidth={2} fill="url(#eqG)" isAnimationActive={false} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
          <div className="chart" style={{ height: 90 }}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={data} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                <XAxis dataKey="label" hide />
                <YAxis {...axis} width={64} tickFormatter={(v) => "$" + v} />
                <Tooltip {...tipStyle} formatter={(v: any) => [fmtUsd(Number(v)), "Drawdown"]} />
                <Area type="stepAfter" dataKey="drawdownUsd" stroke={C.red} fill={C.red} fillOpacity={0.18} isAnimationActive={false} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
          <div className="foot">Último cierre: <span className="mono">{last?.symbol ?? dash}</span> · {fmtDateTime(last?.tsMs)} · <span className={tone(last?.pnlUsd)}>{fmtUsd(last?.pnlUsd, true)}</span></div>
        </>
      )}
    </Panel>
  );
}

// ───────── 6 · Health
export function HealthSection({ d }: { d: any }) {
  const h = d.health;
  const cb = h.circuitBreaker?.state;
  const rows: [string, any, "ok" | "bad" | "warn" | "muted"][] = [
    ["Modo", (h.mode ?? dash).toUpperCase(), h.mode === "live" ? "warn" : h.mode === "paper" ? "ok" : "muted"],
    ["Worker", h.workerReachable ? "responde" : h.source === "heartbeat" ? "arrancando (heartbeat)" : "sin respuesta", h.workerReachable ? "ok" : h.source === "heartbeat" ? "warn" : "bad"],
    ["Telegram", h.telegramConfigured === true ? "configurado" : h.telegramConfigured === false ? "no configurado" : dash, h.telegramConfigured ? "ok" : "bad"],
    ["Helius", h.heliusConfigured === true ? "activo" : h.heliusConfigured === false ? "inactivo" : dash, h.heliusConfigured ? "ok" : "bad"],
    ["Circuit breaker", cb ?? dash, cb === "CLOSED" ? "ok" : cb === "HALF_OPEN" ? "warn" : cb ? "bad" : "muted"],
    ["Heartbeat", h.heartbeatFresh ? "fresco (" + (h.heartbeatAgeSec ?? 0) + " s)" : h.heartbeatFresh === false ? "viejo" : dash, h.heartbeatFresh ? "ok" : "bad"],
    ["No-buy", h.noBuy ? "activo (RPC)" : h.noBuyWindowNow ? "ventana 18–06 COT" : "no", h.noBuy ? "bad" : h.noBuyWindowNow ? "warn" : "ok"],
  ];
  return (
    <Panel title="Healthcheck" kicker="06 · /health en vivo" className="span-4" right={<Pill kind={h.ok ? "ok" : "bad"}>{h.ok ? "OK" : "NO SANO"}</Pill>}>
      <ul className="kv">
        {rows.map(([k, v, kind]) => <li key={k}><span>{k}</span><span className="kv-v"><Dot kind={kind} />{v}</span></li>)}
      </ul>
      <div className="sub-h">RPC</div>
      <ul className="kv mono small">
        <li><span>Primario</span><span className="kv-v">{h.rpc?.primary ?? dash}</span></li>
        <li><span>Respaldo</span><span className="kv-v">{h.rpc?.fallback ?? dash}</span></li>
        <li><span>WebSocket</span><span className="kv-v">{h.rpc ? (h.rpc.wsActive ? "activo" : h.rpc.wsConfigured ? "configurado" : "no configurado") : dash}</span></li>
        <li><span>Llamadas / fallos</span><span className="kv-v num">{fmtNum(h.rpc?.calls)} / <span className={h.rpc?.failures ? "neg" : ""}>{fmtNum(h.rpc?.failures)}</span></span></li>
        <li><span>Presupuesto RPC</span><span className="kv-v num">{isNum(h.rpc?.callsLastMin) && isNum(h.rpc?.budgetPerMin) ? h.rpc.callsLastMin + " / " + h.rpc.budgetPerMin + " por min · 429: " + (h.rpc.rateLimit429Count ?? 0) : dash}</span></li>
        <li><span>Última latencia</span><span className="kv-v num">{isNum(h.rpc?.lastLatencyMs) ? h.rpc.lastLatencyMs + " ms" : dash}</span></li>
      </ul>
      <div className="grid3 mt">
        <Stat label="Uptime worker" value={fmtUptime(h.uptimeSec)} />
        <Stat label="Reinicios" value={fmtNum(h.restarts)} cls={h.restarts ? "warn" : ""} />
        <Stat label="Seguim. descartados" value={fmtNum(h.followupsDroppedOverCap)} cls={h.followupsDroppedOverCap ? "neg" : ""} sub="followupsDroppedOverCap" />
      </div>
      {h.lastError && <div className="err mono small">Último error: {String(h.lastError)}</div>}
    </Panel>
  );
}

// ───────── 3 · Open positions
export function PositionsSection({ d }: { d: any }) {
  const ps: any[] = d.positions;
  return (
    <Panel title="Posiciones abiertas" kicker="03 · papel + sombra" className="span-7" right={<span className="muted small num">{ps.length} abiertas</span>}>
      {ps.length === 0 ? <Empty>Sin posiciones abiertas ahora. {d.health.noBuyWindowNow ? "Ventana sin compras 18:00–06:00 COT." : ""}</Empty> : (
        <div className="positions">
          {ps.map((p) => {
            const negCut = p.time.toNegativeCutMs, maxHold = p.time.toMaxHoldMs;
            return (
              <div className="posn" key={p.id}>
                <div className="pos-h">
                  <div><span className="sym">{p.symbol ?? shortAddr(p.contract)}</span> {p.shadow ? <Pill kind="accent">SOMBRA</Pill> : <Pill kind="ok">PAPEL</Pill>} <span className="mono muted small">{shortAddr(p.poolAddress, 5)}</span></div>
                  <div className={"big num " + tone(p.pnlPct)}>{fmtPct(p.pnlPct)} <span className="small">{fmtUsd(p.pnlUsd, true)}</span></div>
                </div>
                <div className="grid4">
                  <Stat label="Entrada" value={<span className="mono">{fmtPrice(p.entryPrice)}</span>} sub={fmtTime(p.entryTimeMs) + " COT"} />
                  <Stat label="Actual" value={<span className="mono">{fmtPrice(p.currentPrice)}</span>} sub={p.currentPriceSource === "tick" ? "tick " + fmtTime(p.lastTickAt) : p.currentPriceSource ?? "sin precio"} />
                  <Stat label={p.trailing.active ? "Trailing stop" : "Trailing (+" + p.trailing.activatePct + " %)"} value={<span className="mono">{p.trailing.active ? fmtPrice(p.trailing.stopPrice) : "inactivo"}</span>} sub={p.trailing.active ? "a " + fmtPct(p.trailing.distancePct) : "−" + p.trailing.dropPct + " % bajo el máximo"} cls={p.trailing.active ? "accent" : "muted"} />
                  <Stat label="Stop −8 % on-chain" value={<span className="mono">{fmtPrice(p.stop8.price)}</span>} sub={p.stop8.armed ? "a " + fmtPct(p.stop8.distancePct) : "reemplazado por trailing"} cls={p.stop8.armed && isNum(p.stop8.distancePct) && p.stop8.distancePct < 3 ? "neg" : ""} />
                </div>
                <div className="pos-t">
                  <div><span className="muted small">Corte −60 min {p.time.negativeCutApplies ? "(en negativo)" : "(solo si está en negativo)"}</span><Bar pct={isNum(negCut) ? 100 - (negCut / 3600000) * 100 : null} kind={p.time.negativeCutApplies ? "bad" : "accent"} /><span className="num small">{fmtDur(negCut)}</span></div>
                  <div><span className="muted small">Límite 4 h</span><Bar pct={isNum(maxHold) ? 100 - (maxHold / 14400000) * 100 : null} kind="warn" /><span className="num small">{fmtDur(maxHold)}</span></div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Panel>
  );
}

// ───────── 4 · Live ticks
export function TicksSection({ d }: { d: any }) {
  const t = d.ticks;
  const latestTrade = t.recent[0]?.tradeId;
  const series = useMemo(() => t.recent.filter((x: any) => x.tradeId === latestTrade && isNum(x.price)).slice().reverse().map((x: any) => ({ ts: fmtTime(x.tsMs), price: x.price })), [t.recent, latestTrade]);
  const age = t.tickAgeMs;
  return (
    <Panel title="Ticks en vivo" kicker="04 · ticks.jsonl" className={"span-5" + (t.tickStall ? " stall" : "")}
      right={t.tickStall ? <Pill kind="bad">TICK ESTANCADO</Pill> : t.openPositions.total ? <Pill kind="ok">FLUYENDO</Pill> : <Pill kind="muted">EN ESPERA</Pill>}>
      <div className="grid4">
        <Stat label="lastTickAt" value={<span className="mono">{fmtTime(t.lastTickAt)}</span>} sub={isNum(age) ? "hace " + fmtDur(age) : "sin ticks"} cls={t.tickStall ? "neg" : ""} />
        <Stat label="Abiertas papel" value={fmtNum(t.openPositions.paper)} />
        <Stat label="Abiertas sombra" value={fmtNum(t.openPositions.shadow)} />
        <Stat label="Umbral" value={(t.stallMs / 1000) + " s"} sub="alarma si se supera" />
      </div>
      {series.length > 1 && (
        <div className="chart" style={{ height: 90 }}>
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={series} margin={{ top: 6, right: 6, left: 0, bottom: 0 }}>
              <XAxis dataKey="ts" hide /><YAxis hide domain={["auto", "auto"]} />
              <Tooltip {...tipStyle} formatter={(v: any) => [fmtPrice(Number(v)), "precio"]} />
              <Line dataKey="price" stroke={C.accent} dot={false} strokeWidth={1.6} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
      {t.recent.length === 0 ? <Empty>ticks.jsonl vacío: el escritor solo corre con posiciones abiertas (papel o sombra).</Empty> : (
        <div className="table-wrap tall">
          <table>
            <thead><tr><th>Hora COT</th><th>Trade</th><th className="r">Precio</th><th className="r">poolSol</th><th>Fuente</th><th>RPC</th></tr></thead>
            <tbody>
              {t.recent.map((x: any, i: number) => (
                <tr key={i} className={x.stale ? "stale" : ""}>
                  <td className="mono">{fmtTime(x.tsMs)}</td>
                  <td className="mono">{shortAddr(String(x.tradeId), 5)}{x.shadow ? <span className="tag">S</span> : null}</td>
                  <td className="mono r">{fmtPrice(x.price)}</td>
                  <td className="mono r">{fmtNum(x.poolSol, 2)}</td>
                  <td>{x.stale ? <Pill kind="bad">stale</Pill> : <Pill kind={x.source === "ws" ? "accent" : "muted"}>{x.source ?? dash}</Pill>}</td>
                  <td className="mono small muted">{Array.isArray(x.rpcUsed) ? x.rpcUsed.join(",") : x.rpcUsed ?? (x.error ?? dash)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

// ───────── 2 · Rejects by flag
export function RejectsSection({ d }: { d: any }) {
  const r = d.rejects;
  const chart = r.flags.filter((f: any) => f.count > 0).slice(0, 12).map((f: any) => ({ name: f.label, count: f.count, group: f.group }));
  const groupColor: Record<string, string> = { pump: "#6f8fa0", accel12x: "#a08a5c", antirug_l2: C.red, rpc: "#7b7f8c", otros: "#4a5262" };
  return (
    <Panel title="Rechazos por bandera" kicker="02 · rejects.jsonl" className="span-7"
      right={<div className="row gap"><Stat label="Rechazos" value={fmtNum(r.totalRejects)} /><Stat label="Con resultado" value={fmtNum(r.rejectsWithOutcome)} /><Stat label="Ahorrado neto" value={fmtUsd(r.totalSavedUsd, true)} cls={tone(r.totalSavedUsd)} /></div>}>
      <div className="groups">{r.groups.map((g: any) => <span key={g.group} className="grp"><i style={{ background: groupColor[g.group] }} />{GROUP_LABEL[g.group] ?? g.group} <b className="num">{g.count}</b></span>)}</div>
      {chart.length > 0 && (
        <div className="chart" style={{ height: Math.max(120, chart.length * 26) }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chart} layout="vertical" margin={{ top: 0, right: 16, left: 8, bottom: 0 }}>
              <XAxis type="number" {...axis} allowDecimals={false} />
              <YAxis type="category" dataKey="name" {...axis} width={210} />
              <Tooltip {...tipStyle} cursor={{ fill: "#ffffff08" }} />
              <RBar dataKey="count" radius={[0, 4, 4, 0]} isAnimationActive={false}>{chart.map((c: any, i: number) => <Cell key={i} fill={groupColor[c.group] ?? C.accent} />)}</RBar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
      <div className="table-wrap">
        <table>
          <thead><tr><th>Bandera</th><th>Grupo</th><th className="r">Conteo</th><th className="r">+15m</th><th className="r">+24h</th><th className="r">Sombra</th><th className="r">Ret. 24h</th><th className="r">Ahorrado</th></tr></thead>
          <tbody>
            {r.flags.map((f: any) => (
              <tr key={f.flag}>
                <td><div>{f.label}</div><div className="mono small muted">{f.flag}</div></td>
                <td className="small muted">{GROUP_LABEL[f.group] ?? f.group}</td>
                <td className="num r">{fmtNum(f.count)}</td>
                <td className="num r">{fmtNum(f.withFollowup15m)}</td>
                <td className="num r">{fmtNum(f.withFollowup24h)}</td>
                <td className="num r">{fmtNum(f.withShadow)}</td>
                <td className={"num r " + tone(f.avgReturn24hPct)}>{fmtPct(f.avgReturn24hPct)}</td>
                <td className={"num r " + tone(f.savedUsd)} title={f.savedBasis}>{f.savedUsd === null ? <span className="muted small">sin seguimiento</span> : fmtUsd(f.savedUsd, true)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="foot">Ahorrado = −(P&L hipotético de entrar con {fmtUsd(r.entrySizeUsd)}) usando compra sombra cerrada, o seguimiento +24 h, o +15 m. Positivo = pérdida evitada · negativo = costo de oportunidad.</div>
    </Panel>
  );
}

// ───────── 5 · Shadow buys
export function ShadowSection({ d }: { d: any }) {
  const s = d.shadow;
  return (
    <Panel title="Compras sombra de las bloqueadas" kicker="05 · shadow-tracker.json" className="span-5" right={<span className="muted small num">{s.openCount} abiertas · {s.closedCount} cerradas</span>}>
      {s.flags.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Bandera</th><th className="r">Abiertas/Cerr.</th><th className="r">G / P</th><th className="r">Costo real</th></tr></thead>
            <tbody>
              {s.flags.map((f: any) => (
                <tr key={f.flag}>
                  <td><div>{f.label}</div><div className="mono small muted">{f.flag}</div></td>
                  <td className="num r">{f.opened - f.closed} / {f.closed}</td>
                  <td className="num r"><span className="pos">{f.wins}</span> / <span className="neg">{f.losses}</span></td>
                  <td className={"num r " + (f.flagCostUsd === null ? "" : f.flagCostUsd > 0 ? "neg" : "pos")} title={f.interpretation ?? ""}>{f.flagCostUsd === null ? (f.unrealizedUsd !== null ? <span className="muted">{fmtUsd(f.unrealizedUsd, true)} est.</span> : dash) : fmtUsd(f.flagCostUsd, true)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {s.rows.length === 0 ? <Empty>Sin compras sombra registradas todavía. Se abren cuando antiRug bloquea una candidata.</Empty> : (
        <div className="table-wrap tall">
          <table>
            <thead><tr><th>Token</th><th>Banderas</th><th className="r">Entrada</th><th className="r">Seguimiento</th><th className="r">Resultado</th></tr></thead>
            <tbody>
              {s.rows.map((x: any) => (
                <tr key={x.id}>
                  <td><div className="mono">{x.symbol ?? shortAddr(x.contract)}</div><div className="small muted">{fmtShort(x.entryTimeMs)} · {x.status === "open" ? "abierta" : x.exitReason ?? "cerrada"}</div></td>
                  <td className="small">{x.flags.map((fl: string) => <span key={fl} className="tag">{fl.replace(/_/g, " ").toLowerCase()}</span>)}</td>
                  <td className="mono r">{fmtPrice(x.entryPrice)}</td>
                  <td className="mono r">{fmtPrice(x.followPrice)}<div className="small muted">{x.followSource}</div></td>
                  <td className={"num r " + tone(x.resultUsd)}>{fmtPct(x.resultPct)}<div className="small">{fmtUsd(x.resultUsd, true)}{x.estimated ? " est." : ""}</div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="foot">Costo real de la bandera = P&L sombra realizado: positivo (rojo) = ganancia que la bandera nos hizo perder; negativo (verde) = pérdida evitada.</div>
    </Panel>
  );
}
