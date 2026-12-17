import { defineNitroConfig } from "nitropack/config";
import { fileURLToPath } from "node:url";

const client = fileURLToPath(new URL("./dist/client", import.meta.url));

export default defineNitroConfig({
  compatibilityDate: "2026-12-01",
  preset: "node-server",
  srcDir: "server",
  imports: false,
  publicAssets: [{ dir: client, baseURL: "/", maxAge: 0 }],
  serverAssets: [{ baseName: "spa", dir: client, pattern: "index.html" }],
  routeRules: { "/assets/**": { headers: { "cache-control": "public, max-age=31536000, immutable" } } },
});
