import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeDataDir, freePort, waitForHttp } from "./helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("start-all.mjs: worker en 127.0.0.1:3099-like, Nitro en PORT y reenvío limpio de SIGTERM", async () => {
  const { dir } = makeDataDir();
  const pub = await freePort(), wport = await freePort();
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kairo-sig-")), "signal.txt");
  const child = spawn(process.execPath, [path.join(root, "start-all.mjs")], {
    env: { PATH: process.env.PATH, PORT: String(pub), HOST: "127.0.0.1", KAIRO_WORKER_HEALTH_PORT: String(wport), KAIRO_WORKER_SCRIPT: path.join(root, "test", "fixtures", "fake-worker.mjs"), KAIRO_DATA_DIR: dir, FAKE_WORKER_MARKER: marker },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = ""; child.stdout.on("data", (c) => (out += c)); child.stderr.on("data", (c) => (out += c));
  try {
    let h;
    for (let i = 0; i < 100; i++) {
      await waitForHttp("http://127.0.0.1:" + pub + "/health");
      h = await (await fetch("http://127.0.0.1:" + pub + "/health")).json();
      if (h.dashboard?.source === "worker") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(h.dashboard.source, "worker", out);
    assert.equal(h.boundHost, "127.0.0.1", "el worker solo escucha en loopback");
    assert.equal(h.boundPort, wport);
    assert.equal(h.envPORT, String(wport), "PORT del worker no es el público");
    const page = await fetch("http://127.0.0.1:" + pub + "/");
    assert.equal(page.status, 200);
  } finally {
    const code = await new Promise((resolve) => { child.once("exit", (c) => resolve(c)); child.kill("SIGTERM"); });
    assert.equal(code, 0, out);
  }
  assert.equal(fs.readFileSync(marker, "utf8"), "SIGTERM", "el worker recibió SIGTERM");
});
