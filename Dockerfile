# syntax=docker/dockerfile:1

FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    PYTHONDONTWRITEBYTECODE=1 \
    PATH="/opt/ingest/bin:$PATH"

WORKDIR /app

# Install production dependencies first so this layer is cached when only source
# files change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

# The ingestion scripts (stats and advancements) are bundled so they can run
# inside this container. Install them in an isolated venv; only python3 is
# needed at the OS level because it ships its own pip.
COPY ingest/requirements.txt ./ingest/requirements.txt
RUN apk add --no-cache python3 \
    && python3 -m venv /opt/ingest \
    && /opt/ingest/bin/pip install --no-cache-dir -r ingest/requirements.txt \
    && find /opt/ingest -name '__pycache__' -type d -prune -exec rm -rf {} +

# The app has no build step; copy the source and runtime assets as-is.
COPY --chown=node:node . .

# On-demand head fetching writes into this directory. It is a volume in the
# Compose file so cached heads survive container rebuilds.
RUN mkdir -p /app/player_skins \
    && chown node:node /app/player_skins

USER node

EXPOSE 3000

# /api/health checks database connectivity and returns 503 when it cannot reach
# the database. It does not require any ingestion table to exist.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "src/server.js"]
