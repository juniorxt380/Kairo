import type { ReactNode } from "react";

export function Panel({ title, kicker, right, children, className = "" }: { title: string; kicker?: string; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={"panel " + className}>
      <header className="panel-h">
        <div>
          {kicker && <span className="kicker">{kicker}</span>}
          <h2>{title}</h2>
        </div>
        {right && <div className="panel-r">{right}</div>}
      </header>
      <div className="panel-b">{children}</div>
    </section>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty"><span className="empty-dot" />{children}</div>;
}
export function Pill({ kind = "muted", children, title }: { kind?: "ok" | "bad" | "warn" | "accent" | "muted"; children: ReactNode; title?: string }) {
  return <span className={"pill pill-" + kind} title={title}>{children}</span>;
}
export function Dot({ kind }: { kind: "ok" | "bad" | "warn" | "muted" }) { return <span className={"dot dot-" + kind} />; }
export function Stat({ label, value, sub, cls = "" }: { label: string; value: ReactNode; sub?: ReactNode; cls?: string }) {
  return (
    <div className="stat">
      <span className="stat-l">{label}</span>
      <span className={"stat-v num " + cls}>{value}</span>
      {sub !== undefined && <span className="stat-s">{sub}</span>}
    </div>
  );
}
export function Bar({ pct, kind = "accent" }: { pct: number | null; kind?: "accent" | "ok" | "bad" | "warn" }) {
  const w = pct === null || !Number.isFinite(pct) ? 0 : Math.max(0, Math.min(100, pct));
  return <div className="bar"><div className={"bar-f bar-" + kind} style={{ width: w + "%" }} /></div>;
}
