import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeDataDir, freePort } from "./helpers.mjs";

// Determinista y acotado (ronda 2): timeout explícito por test, sin dependencias de red externas,
// y finally que SIEMPRE mata a start-all y a sus hijos (SIGKILL si no salen en 2 s). Nunca puede colgarse 300 s.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const T = { timeout: 20000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Temporizador de carrera que NO mantiene vivo el proceso (evita colas de varios segundos al terminar).
const raceSleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());

async function getJson(url, ms = 1000) {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { connection: "close" } }); return r.ok ? await r.json() : null; } catch { return null; }
}
async function until(fn, timeoutMs = 10000, stepMs = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { const v = await fn(); if (v) return v; await sleep(stepMs); }
  return null;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function killHard(pid) { try { process.kill(pid, "SIGKILL"); } catch {} }

function launch(extraEnv = {}) {
  const { dir } = makeDataDir();
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kairo-sig-")), "signal.txt");
  return (async () => {
    const pub = await freePort(), wport = await freePort();
    const child = spawn(process.execPath, [path.join(root, "start-all.mjs")], {
      env: { PATH: process.env.PATH, PORT: String(pub), HOST: "127.0.0.1", KAIRO_WORKER_HEALTH_PORT: String(wport), KAIRO_WORKER_SCRIPT: path.join(root, "test", "fixtures", "fake-worker.mjs"), KAIRO_DATA_DIR: dir, FAKE_WORKER_MARKER: marker, KAIRO_SHUTDOWN_GRACE_MS: "2000", KAIRO_DASHBOARD_RESTART_BACKOFF_MS: "200,400,1000", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = ""; child.stdout.on("data", (c) => (out += c)); child.stderr.on("data", (c) => (out += c));
    const exited = new Promise((resolve) => child.once("exit", (c, s) => resolve({ code: c, signal: s })));
    const cleanup = async () => {
      const pids = [...out.matchAll(/pid (\d+)/g)].map((m) => Number(m[1]));
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const r = await Promise.race([exited, raceSleep(2000).then(() => null)]);
        if (!r) child.kill("SIGKILL");
        await Promise.race([exited, raceSleep(2000)]);
      }
      for (const p of pids) if (alive(p)) killHard(p);
      child.stdout.destroy(); child.stderr.destroy();
    };
    return { child, pub, wport, marker, exited, cleanup, out: () => out };
  })();
}

test("start-all.mjs: worker en loopback, Nitro en PORT y reenvío limpio de SIGTERM", T, async () => {
  const s = await launch();
  try {
    const h = await until(async () => { const j = await getJson("http://127.0.0.1:" + s.pub + "/health"); return j?.dashboard?.source === "worker" ? j : null; });
    assert.ok(h, s.out());
    assert.equal(h.boundHost, "127.0.0.1", "el worker solo escucha en loopback");
    assert.equal(h.boundPort, s.wport);
    assert.equal(h.envPORT, String(s.wport), "PORT del worker no es el público");
    const page = await fetch("http://127.0.0.1:" + s.pub + "/", { signal: AbortSignal.timeout(2000), headers: { connection: "close" } });
    assert.equal(page.status, 200);
    await page.arrayBuffer();
    s.child.kill("SIGTERM");
    const r = await Promise.race([s.exited, raceSleep(5000).then(() => ({ code: "timeout" }))]);
    assert.equal(r.code, 0, s.out());
    assert.equal(fs.readFileSync(s.marker, "utf8"), "SIGTERM", "el worker recibió SIGTERM");
  } finally { await s.cleanup(); }
});

test("start-all.mjs: si el panel (Nitro) cae, se reinicia SOLO el panel y el worker sigue vivo con el MISMO PID", T, async () => {
  const s = await launch();
  try {
    const w1 = await until(() => getJson("http://127.0.0.1:" + s.wport + "/health"));
    assert.ok(w1?.pid, "el worker falso expone su pid");
    const first = await until(async () => { const m = /panel .* \(pid (\d+)\)/.exec(s.out()); return m ? Number(m[1]) : null; });
    assert.ok(first, s.out());
    await until(() => getJson("http://127.0.0.1:" + s.pub + "/health"));
    process.kill(first, "SIGKILL"); // el panel se cae
    const restarted = await until(() => /reiniciando SOLO el panel en 200 ms/.test(s.out()));
    assert.ok(restarted, s.out());
    const h = await until(async () => { const j = await getJson("http://127.0.0.1:" + s.pub + "/health"); return j?.dashboard?.source === "worker" ? j : null; });
    assert.ok(h, "el panel vuelve a responder: " + s.out());
    const w2 = await getJson("http://127.0.0.1:" + s.wport + "/health");
    assert.equal(w2.pid, w1.pid, "mismo PID del worker: no se reinició");
    assert.ok(alive(w1.pid));
    assert.equal(fs.existsSync(s.marker), false, "el worker no recibió ninguna señal");
    assert.equal(s.child.exitCode, null, "start-all sigue corriendo");
  } finally { await s.cleanup(); }
});

test("start-all.mjs: si el worker muere, se apaga el panel y start-all sale con error (Railway reinicia)", T, async () => {
  const s = await launch();
  try {
    const w = await until(() => getJson("http://127.0.0.1:" + s.wport + "/health"));
    assert.ok(w?.pid);
    process.kill(w.pid, "SIGKILL");
    const r = await Promise.race([s.exited, raceSleep(8000).then(() => ({ code: "timeout" }))]);
    assert.notEqual(r.code, 0, s.out());
    assert.notEqual(r.code, "timeout", s.out());
  } finally { await s.cleanup(); }
});
