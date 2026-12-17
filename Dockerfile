# KAIRO — worker kairo.js + panel web (React + Recharts + Vite + Nitro) en UN solo servicio Railway.
# Supone el panel dentro del repo Kairo en ./dashboard (copia de /workspace/kairo-dashboard).
# Railway: mismo servicio "kairo", mismo volumen en /app/data, healthcheckPath /health (railway.json sin cambios).

# ── 1) Build del panel (cliente Vite + servidor Nitro autocontenido en .output)
FROM node:22-bookworm-slim AS dashboard
WORKDIR /build
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY dashboard/ ./
RUN npm run build && npm test

# ── 2) Imagen final: solo Node + kairo.js + .output (sin node_modules)
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    KAIRO_MODE=paper \
    KAIRO_DATA_DIR=/app/data \
    KAIRO_HEALTH_HOST=127.0.0.1 \
    KAIRO_WORKER_HEALTH_PORT=3099 \
    HOST=0.0.0.0

WORKDIR /app

RUN useradd --system --uid 10001 --user-group --home-dir /app --shell /usr/sbin/nologin kairo \
 && mkdir -p /app/data \
 && chown -R kairo:kairo /app

COPY --chown=kairo:kairo package.json kairo.js ./
COPY --chown=kairo:kairo --from=dashboard /build/.output ./.output
COPY --chown=kairo:kairo dashboard/start-all.mjs ./start-all.mjs
COPY --chown=root:root deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh

# Público: Nitro en $PORT (Railway lo inyecta; 3098 por defecto). Interno: kairo.js en 127.0.0.1:3099 (no se expone).
# NO declarar volúmenes en el Dockerfile (Railway lo prohíbe): el disco se monta en /app/data desde Railway.
EXPOSE 3098

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.PORT||3098;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
# start-all arranca kairo.js (con su supervisor) + Nitro y reenvía SIGTERM/SIGINT a ambos.
CMD ["node", "/app/start-all.mjs"]
