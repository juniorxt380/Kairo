import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = { target: "http://127.0.0.1:3098", changeOrigin: true };
export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist/client", emptyOutDir: true, chunkSizeWarningLimit: 1200 },
  server: { port: 5174, proxy: { "/api": api, "/health": api } },
});
