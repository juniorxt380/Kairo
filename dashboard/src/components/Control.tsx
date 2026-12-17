import { useEffect, useState } from "react";
import { Panel, Pill } from "./ui";
import { getJson, postJson } from "../lib/api";

type Var = { name: string; sensitive: boolean; configured: boolean; masked?: string | null; value?: string | null; editable: boolean };
type Confirm = { kind: "mode"; mode: "paper" | "live" } | { kind: "redeploy" } | { kind: "var"; name: string; value: string; sensitive: boolean } | null;

export function ControlSection({ runningMode }: { runningMode: string | null }) {
  const [vars, setVars] = useState<Var[]>([]);
  const [meta, setMeta] = useState<any>(null);
  const [adminKey, setAdminKey] = useState<string>(() => sessionStorage.getItem("kairo-admin-key") ?? "");
  const [edit, setEdit] = useState<{ name: string; value: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = () => getJson("/api/control/vars").then((r) => { setVars(r.vars); setMeta(r); }).catch((e) => setMsg({ ok: false, text: "No se pudieron leer las variables: " + e.message }));
  useEffect(() => { load(); }, []);
  useEffect(() => { sessionStorage.setItem("kairo-admin-key", adminKey); }, [adminKey]);

  const run = async () => {
    if (!confirm) return;
    setBusy(true); setMsg(null);
    try {
      let r;
      if (confirm.kind === "mode") r = await postJson("/api/control/mode", confirm.mode === "live" ? { mode: "live", confirm: true, confirmText: typed } : { mode: confirm.mode, confirm: true }, adminKey);
      else if (confirm.kind === "redeploy") r = await postJson("/api/control/redeploy", { confirm: true }, adminKey);
      else r = await postJson("/api/control/vars", { name: confirm.name, value: confirm.value }, adminKey);
      const b: any = r.body;
      if (b.ok) setMsg({ ok: true, text: confirm.kind === "mode" ? "KAIRO_MODE=" + confirm.mode + " guardado en Railway. " + (b.note ?? "") : confirm.kind === "redeploy" ? "Redeploy solicitado a Railway." : confirm.name + " actualizado en Railway (" + (b.sensitive ? "valor oculto" : b.value) + "). Railway redespliega para aplicarlo." });
      else setMsg({ ok: false, text: "Rechazado (" + r.status + "): " + b.error + (b.missing?.length ? " · falta " + b.missing.join(", ") : "") + (b.detail ? " · " + b.detail : "") + (b.hint ? " · " + b.hint : "") });
      if (b.ok) { setEdit(null); load(); }
    } catch (e: any) { setMsg({ ok: false, text: e.message }); }
    setBusy(false); setConfirm(null); setTyped("");
  };

  const target = runningMode === "live" ? "paper" : "live";
  const needsTyped = confirm?.kind === "mode" && confirm.mode === "live";
  return (
    <Panel title="Control" kicker="08 · KAIRO_MODE · variables · redeploy" className="span-12"
      right={<div className="row gap">
        <Pill kind={meta?.railwayControlEnabled ? "ok" : "warn"} title={meta?.railwayMissing?.join(", ")}>{meta?.railwayControlEnabled ? "Railway API conectada" : "Railway API sin token"}</Pill>
        <Pill kind={meta?.adminKeyConfigured ? "ok" : "bad"}>{meta?.adminKeyConfigured ? "clave admin activa" : "KAIRO_ADMIN_KEY no definida"}</Pill>
      </div>}>
      <div className="control">
        <div className="ctl-col">
          <div className="sub-h">Modo de operación</div>
          <div className="mode">
            <div className={"mode-opt " + (runningMode !== "live" ? "on" : "")}>PAPER</div>
            <button className="switch" disabled={busy} onClick={() => setConfirm({ kind: "mode", mode: target as any })} aria-label="Cambiar modo"><span className={"knob " + (runningMode === "live" ? "right" : "")} /></button>
            <div className={"mode-opt live " + (runningMode === "live" ? "on" : "")}>LIVE</div>
          </div>
          <p className="muted small">En ejecución: <b className="mono">{runningMode ?? "—"}</b>. El cambio se guarda en Railway y llega al proceso tras el redeploy.</p>
          <div className="sub-h mt">Clave de administrador</div>
          <input className="inp mono" type="password" placeholder="x-kairo-admin-key" value={adminKey} onChange={(e) => setAdminKey(e.target.value)} autoComplete="off" />
          <p className="muted small">Se guarda solo en esta pestaña (sessionStorage) y viaja en la cabecera <span className="mono">x-kairo-admin-key</span>.</p>
          <button className="btn danger mt" disabled={busy} onClick={() => setConfirm({ kind: "redeploy" })}>Forzar redeploy</button>
          {msg && <div className={"msg " + (msg.ok ? "ok" : "bad")}>{msg.text}</div>}
        </div>
        <div className="ctl-col wide">
          <div className="sub-h">Variables del servicio <span className="muted small">(secretos siempre enmascarados)</span></div>
          <div className="table-wrap tall">
            <table>
              <thead><tr><th>Variable</th><th>Valor</th><th></th></tr></thead>
              <tbody>
                {vars.map((v) => (
                  <tr key={v.name}>
                    <td className="mono">{v.name}{v.sensitive && <span className="tag">secreto</span>}</td>
                    <td className="mono">
                      {edit?.name === v.name ? (
                        <div className="row gap">
                          <input className="inp mono" autoFocus type={v.sensitive ? "password" : "text"} placeholder={v.sensitive ? "nuevo valor (no se muestra el actual)" : ""} value={edit.value} onChange={(e) => setEdit({ name: v.name, value: e.target.value })} />
                          <button className="btn" disabled={!edit.value} onClick={() => setConfirm({ kind: "var", name: v.name, value: edit.value, sensitive: v.sensitive })}>Guardar</button>
                          <button className="btn ghost" onClick={() => setEdit(null)}>Cancelar</button>
                        </div>
                      ) : v.sensitive ? (<span className={v.configured ? "" : "muted"}>{v.configured ? v.masked : "no configurada"}</span>) : (<span className={v.configured ? "" : "muted"}>{v.configured ? v.value : "no configurada"}</span>)}
                    </td>
                    <td className="r">{v.editable && v.name !== "KAIRO_MODE" && edit?.name !== v.name && <button className="btn ghost" onClick={() => setEdit({ name: v.name, value: v.sensitive ? "" : v.value ?? "" })}>Editar</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      {confirm && (
        <div className="modal-bg" onClick={() => !busy && setConfirm(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            {confirm.kind === "mode" && (<>
              <h3>{confirm.mode === "live" ? "Pasar KAIRO a LIVE" : "Volver KAIRO a PAPER"}</h3>
              {confirm.mode === "live" ? <p className="warn-box">Riesgo: en LIVE las órdenes usan DINERO REAL y las pérdidas son reales. Se actualizará <span className="mono">KAIRO_MODE=live</span> en Railway y el servicio se redesplegará. Requiere la clave de administrador y escribir <b className="mono">LIVE</b> para confirmar.</p> : <p>Se actualizará <span className="mono">KAIRO_MODE=paper</span> en Railway y el servicio se redesplegará.</p>}
              {needsTyped && <input className="inp mono" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="LIVE" autoFocus />}
            </>)}
            {confirm.kind === "redeploy" && (<><h3>Forzar redeploy</h3><p>Railway reiniciará el servicio <span className="mono">kairo</span> (worker + panel). El volumen <span className="mono">/app/data</span> se conserva.</p></>)}
            {confirm.kind === "var" && (<><h3>Actualizar {confirm.name}</h3><p>{confirm.sensitive ? "El nuevo valor secreto se enviará a Railway y no se mostrará en ningún lado." : <>Nuevo valor: <span className="mono">{confirm.value}</span></>}</p></>)}
            <div className="row gap end mt">
              <button className="btn ghost" disabled={busy} onClick={() => { setConfirm(null); setTyped(""); }}>Cancelar</button>
              <button className={"btn " + (confirm.kind === "mode" && confirm.mode === "live" ? "danger" : "primary")} disabled={busy || (needsTyped && (typed !== "LIVE" || !adminKey))} onClick={run}>{busy ? "Enviando…" : "Confirmar"}</button>
            </div>
          </div>
        </div>
      )}
    </Panel>
  );
}
