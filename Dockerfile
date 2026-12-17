# KAIRO — imagen para Docker / Railway / Fly.io / cualquier host de contenedores.
# Sin dependencias npm: solo Node y kairo.js.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    KAIRO_MODE=paper \
    KAIRO_DATA_DIR=/app/data \
    KAIRO_HEALTH_HOST=0.0.0.0

WORKDIR /app

RUN useradd --system --uid 10001 --user-group --home-dir /app --shell /usr/sbin/nologin kairo \
 && mkdir -p /app/data \
 && chown -R kairo:kairo /app

COPY --chown=kairo:kairo package.json kairo.js ./
COPY --chown=root:root deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh

# El libro, el heartbeat y el log viven en /app/data: monta ahí un disco persistente (-v en Docker,
# disco de Railway, mount de Fly). NO uses la instrucción de declarar volúmenes en el Dockerfile: Railway la prohíbe
# y falla el build.
EXPOSE 3098

# Usa PORT si la plataforma lo inyecta (Railway/Fly.io), salvo que fijes KAIRO_HEALTH_PORT.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.KAIRO_HEALTH_PORT||process.env.PORT||process.env.KAIRO_PORT||3098;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# El entrypoint (como root) ajusta permisos del disco montado y baja a usuario kairo; luego ejecuta node como PID 1.
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
# Primer plano: el supervisor integrado de kairo.js relanza el worker; Docker/la plataforma supervisan el proceso.
CMD ["node", "/app/kairo.js"]
