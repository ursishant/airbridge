# syntax=docker/dockerfile:1

# Stage 1: Build the production React/Vite frontend bundle into /build/server/public
FROM --platform=$BUILDPLATFORM node:20-bookworm-slim AS frontend-builder
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --ignore-scripts
COPY frontend/ ./
RUN npm run build

# Stage 2: Install production-only pure-JS server dependencies
FROM --platform=$BUILDPLATFORM node:20-alpine AS server-deps
WORKDIR /build/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Stage 3: Minimal non-root runtime image with OpenSSL for local HTTPS certificates
FROM node:20-alpine AS runtime

RUN apk add --no-cache openssl \
  && mkdir -p /data/uploads /data/config /data/ssl \
  && chown -R node:node /data \
  && chmod 700 /data/ssl

WORKDIR /app

COPY --chown=node:node package.json ./package.json
COPY --chown=node:node bin/lib ./bin/lib
COPY --chown=node:node server/package.json ./server/package.json
COPY --chown=node:node server/index.js ./server/index.js
COPY --chown=node:node server/lib ./server/lib
COPY --chown=node:node server/middleware ./server/middleware
COPY --chown=node:node server/routes ./server/routes
COPY --chown=node:node server/security ./server/security
COPY --from=server-deps --chown=node:node /build/server/node_modules ./server/node_modules
COPY --from=frontend-builder --chown=node:node /build/server/public ./server/public

ENV NODE_ENV=production \
    AUTO_OPEN=false \
    AIRBRIDGE_DISABLE_AUTO_UPDATE=1 \
    AIRBRIDGE_DATA_DIR=/data/config \
    AIRBRIDGE_UPLOADS_DIR=/data/uploads \
    AIRBRIDGE_SSL_DIR=/data/ssl \
    PORT=5050 \
    HTTPS_PORT=5443

USER node

EXPOSE 5050 5443

VOLUME ["/data/uploads", "/data/config", "/data/ssl"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 5050) + '/api/info').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.js"]
