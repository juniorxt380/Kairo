#!/usr/bin/env node
// Arranque unificado para el servicio Railway "kairo": worker kairo.js (127.0.0.1:3099) + panel Nitro (0.0.0.0:$PORT, 3098 por defecto).
// Reenvía SIGTERM/SIGINT a ambos hijos y sale cuando terminan. Si uno muere, apaga el otro y sale con error para que Railway reinicie.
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
const log = (m) => console.log("[start-all] " + m);

if (!serverEntry) { console.error("[start-all] No se encontró .output/server/index.mjs (ejecuta npm run build)."); process.exit(1); }
if (!workerScript) { console.error("[start-all] No se encontró kairo.js (define KAIRO_WORKER_SCRIPT)."); process.exit(1); }

const children = new Map();
let stopping = false;
let exitCode = 0;

function start(name, args, childEnv) {
  const child = spawn(process.execPath, args, { env: childEnv, stdio: "inherit" });
  children.set(name, child);
  child.on("exit", (code, signal) => {
    children.delete(name);
    log(name + " terminó (code=" + code + ", signal=" + signal + ")");
    if (!stopping) { exitCode = code || 1; shutdown("SIGTERM", name + " cayó"); }
    if (children.size === 0) process.exit(exitCode);
  });
  return child;
}

function shutdown(signal, why) {
  if (stopping) return;
  stopping = true;
  log("apagando (" + why + "): reenviando " + signal + " a " + [...children.keys()].join(", "));
  for (const c of children.values()) { try { c.kill(signal); } catch {} }
  setTimeout(() => { for (const c of children.values()) { try { c.kill("SIGKILL"); } catch {} } }, graceMs).unref();
}

// Worker: el /health interno de kairo.js en 127.0.0.1:3099 (nunca expuesto). PORT se fija para que kairo.js no tome el público.
start("worker", [workerScript, ...(env.KAIRO_WORKER_ARGS ? env.KAIRO_WORKER_ARGS.split(" ").filter(Boolean) : [])], { ...env, PORT: workerPort, KAIRO_HEALTH_PORT: workerPort, KAIRO_HEALTH_HOST: "127.0.0.1" });
// Panel Nitro en el puerto público.
start("dashboard", [serverEntry], { ...env, PORT: publicPort, NITRO_PORT: publicPort, HOST: env.HOST || "0.0.0.0", NITRO_HOST: env.HOST || "0.0.0.0", KAIRO_WORKER_HEALTH_PORT: workerPort });
log("worker " + workerScript + " → 127.0.0.1:" + workerPort + " · panel " + serverEntry + " → 0.0.0.0:" + publicPort);

process.on("SIGTERM", () => { exitCode = 0; shutdown("SIGTERM", "SIGTERM recibido"); });
process.on("SIGINT", () => { exitCode = 0; shutdown("SIGINT", "SIGINT recibido"); });
