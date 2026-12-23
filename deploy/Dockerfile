# The owner's console. Scripted demos only: no model keys, no signing secret and no sealed scenario files go in.
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production CONSOLE_DATA_DIR=/data CONSOLE_HOST=0.0.0.0 CONSOLE_PORT=8140
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src src
COPY sim sim
COPY registry registry
COPY test/restart.smoke.mjs test/restart.smoke.mjs
COPY world/world.yaml world/world.yaml
RUN mkdir -p /data data && chown node:node /data data
USER node
EXPOSE 8140
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD node -e "fetch('http://127.0.0.1:8140/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--import", "tsx", "src/console/main.ts"]
