# KAIRO · panel web (mesa de radar)

React 19 + Recharts 3 + Vite 6 en el cliente; Nitro 2 (preset node-server, Node 22) en el servidor. Mismo patrón de proyecto que Radar 98 (Vite + React + TS en src/, tests node --test). Sin librerías UI: CSS propio con variables (#08090b / #111318 / #8fb8c4 / #e8eaed / #3d9a7a / #c45c5c).

## Estructura
- src/: SPA (App.tsx, components/sections.tsx con las secciones 1–7, components/Control.tsx con la sección 8, lib/format.ts con horas America/Bogota).
- server/utils/kairoData.js: módulo puro con toda la lectura de /app/data y los cálculos (equity, rechazos por bandera con ahorro, métricas de Brian, posiciones con trailing/stop −8 %/tiempo restante, sombra, tickStall, enmascarado de secretos).
- server/utils/health.js: proxy a kairo.js (127.0.0.1:3099/health) con respaldo en heartbeat.json.
- server/utils/railway.js: GraphQL de Railway (variableUpsert, serviceInstanceRedeploy) + verificación de clave admin.
- server/routes/: rutas Nitro (ver abajo).
- start-all.mjs: arranca kairo.js (PORT=3099, KAIRO_HEALTH_HOST=127.0.0.1) y Nitro (PORT, 3098 por defecto, HOST=0.0.0.0); reenvía SIGTERM/SIGINT.
- Dockerfile.integrated: Dockerfile propuesto para el repo Kairo con el panel en ./dashboard.
- test/: kairoData.test.mjs (unitarios con tmpdir), http.test.mjs (servidor Nitro compilado real + worker y Railway falsos), start-all.test.mjs.

## Rutas HTTP (puerto público)
| Método | Ruta | Qué hace |
|---|---|---|
| GET | / (y cualquier ruta no-API) | SPA compilada |
| GET | /assets/* | bundle Vite (cache inmutable) |
| GET | /health | /health de kairo.js tal cual + objeto dashboard; si el worker arranca, heartbeat.json (200 si fresco, 503 si viejo/ausente) |
| GET | /api/dashboard | payload consolidado (equity, rejects, positions, ticks, shadow, health, metrics, control) |
| GET | /api/control/vars | variables operativas; secretos solo { masked, configured, sensitive } |
| POST | /api/control/mode | { mode: "paper"|"live", confirm: true } → Railway variableUpsert KAIRO_MODE |
| POST | /api/control/vars | { name, value } (lista permitida) → Railway variableUpsert |
| POST | /api/control/redeploy | { confirm: true } → Railway serviceInstanceRedeploy |

Los POST exigen KAIRO_ADMIN_KEY configurada y la cabecera x-kairo-admin-key. Sin KAIRO_ADMIN_KEY responden 403. Sin RAILWAY_API_TOKEN (o RAILWAY_PROJECT_TOKEN) responden 503 railway_control_disabled. IDs: RAILWAY_PROJECT_ID / RAILWAY_ENVIRONMENT_ID / RAILWAY_SERVICE_ID (Railway los inyecta solo) o KAIRO_RAILWAY_*.

## Comandos
npm ci && npm run build && npm test
