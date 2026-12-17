#!/usr/bin/env node
// Arranque unificado para el servicio Railway "kairo": worker kairo.js (127.0.0.1:3099) + panel Nitro (0.0.0.0:$PORT, 3098 por defecto).
// AISLAMIENTO (ronda 2 de Brian): si el panel (Nitro) cae, se reinicia SOLO Nitro con backoff corto (1 s → 2 s → 5 s) y el worker
// sigue vivo con el mismo PID. Si el worker kairo.js muere, se apaga el panel y se sale con error para que Railway reinicie el servicio.
// SIGTERM/SIGINT apagan ambos limpiamente (SIGKILL tras KAIRO_SHUTDOWN_GRACE_MS).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const firstExisting = (...c) => c.find((p) => p && fs.existsSync(p));
const workerScript = firstExisting(env.KAIRO_WORKER_SCRIPT, path.join(here, "kairo.js"), path.join(here, "..", "kairo.js"), "/app/kairo.js");
const serverEntry = firstExisting(env.KAIRO_DASHBOARD_ENTRY, path.join(here, ".output", "server", "index.mjs"), path.join(here, "dashboard", ".output", "server", "index.mjs"));
const publicPort = String(env.PORT || 3098);
const workerPort = String(env.KAIRO_WORKER_HEALTH_PORT || 3099);
const graceMs = Number(env.KAIRO_SHUTDOWN_GRACE_MS || 15000);
// Backoff del reinicio del panel: lista en ms (por defecto 1000,2000,5000; el último se repite). Se reinicia la escalera tras 60 s estable.
export const DASHBOARD_BACKOFF_MS = (env.KAIRO_DASHBOARD_RESTART_BACKOFF_MS || "1000,2000,5000").split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x >= 0);
const stableResetMs = Number(env.KAIRO_DASHBOARD_STABLE_RESET_MS || 60000);
const log = (m) => console.log("[start-all] " + m);

if (!serverEntry) { console.error("[start-all] No se encontró .output/server/index.mjs (ejecuta npm run build)."); process.exit(1); }
if (!workerScript) { console.error("[start-all] No se encontró kairo.js (define KAIRO_WORKER_SCRIPT)."); process.exit(1); }

const children = new Map();
let stopping = false;
let exitCode = 0;
let dashRestarts = 0;
let dashAttempt = 0;
let dashTimer = null;

const workerArgs = [workerScript, ...(env.KAIRO_WORKER_ARGS ? env.KAIRO_WORKER_ARGS.split(" ").filter(Boolean) : [])];
const workerEnv = { ...env, PORT: workerPort, KAIRO_HEALTH_PORT: workerPort, KAIRO_HEALTH_HOST: "127.0.0.1" };
const dashEnv = () => ({ ...env, PORT: publicPort, NITRO_PORT: publicPort, HOST: env.HOST || "0.0.0.0", NITRO_HOST: env.HOST || "0.0.0.0", KAIRO_WORKER_HEALTH_PORT: workerPort, KAIRO_DASHBOARD_RESTARTS: String(dashRestarts), KAIRO_WORKER_PID: String(children.get("worker")?.pid ?? "") });

function maybeExit() { if (stopping && children.size === 0) process.exit(exitCode); }

function startWorker() {
  const child = spawn(process.execPath, workerArgs, { env: workerEnv, stdio: "inherit" });
  children.set("worker", child);
  child.on("exit", (code, signal) => {
    children.delete("worker");
    log("worker terminó (code=" + code + ", signal=" + signal + ")");
    if (!stopping) { exitCode = code || 1; shutdown("SIGTERM", "el worker cayó (Railway reinicia el servicio)"); }
    maybeExit();
  });
  return child;
}

function startDashboard() {
  dashTimer = null;
  if (stopping) return;
  const startedAt = Date.now();
  const child = spawn(process.execPath, [serverEntry], { env: dashEnv(), stdio: "inherit" });
  children.set("dashboard", child);
  child.on("exit", (code, signal) => {
    children.delete("dashboard");
    log("panel terminó (code=" + code + ", signal=" + signal + ")");
    if (stopping) return maybeExit();
    // Solo se reinicia el panel; el worker NO se toca.
    if (Date.now() - startedAt >= stableResetMs) dashAttempt = 0;
    const wait = DASHBOARD_BACKOFF_MS.length ? DASHBOARD_BACKOFF_MS[Math.min(dashAttempt, DASHBOARD_BACKOFF_MS.length - 1)] : 1000;
    dashAttempt++; dashRestarts++;
    log("reiniciando SOLO el panel en " + wait + " ms (reinicio #" + dashRestarts + "); worker pid " + (children.get("worker")?.pid ?? "-") + " sigue vivo");
    dashTimer = setTimeout(startDashboard, wait);
  });
  return child;
}

function shutdown(signal, why) {
  if (stopping) return;
  stopping = true;
  if (dashTimer) { clearTimeout(dashTimer); dashTimer = null; }
  log("apagando (" + why + "): reenviando " + signal + " a " + ([...children.keys()].join(", ") || "nadie"));
  for (const c of children.values()) { try { c.kill(signal); } catch {} }
  setTimeout(() => { for (const c of children.values()) { try { c.kill("SIGKILL"); } catch {} } }, graceMs).unref();
  maybeExit();
}

// Worker: el /health interno de kairo.js en 127.0.0.1:3099 (nunca expuesto). PORT se fija para que kairo.js no tome el público.
startWorker();
// Panel Nitro en el puerto público.
startDashboard();
log("worker " + workerScript + " (pid " + children.get("worker")?.pid + ") → 127.0.0.1:" + workerPort + " · panel " + serverEntry + " (pid " + children.get("dashboard")?.pid + ") → 0.0.0.0:" + publicPort);

process.on("SIGTERM", () => { exitCode = 0; shutdown("SIGTERM", "SIGTERM recibido"); });
process.on("SIGINT", () => { exitCode = 0; shutdown("SIGINT", "SIGINT recibido"); });
