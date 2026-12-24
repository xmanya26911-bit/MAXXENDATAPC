# MAXXENDATA Always-On Cloud Server (Render / Railway)
# Multi-stage build: compiles Vite SPA + bundles Express vault server via esbuild.

FROM node:22-slim AS builder
WORKDIR /app

COPY package.json ./
# Avoid electron postinstall download inside Linux server container
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm install --no-audit --no-fund

COPY . .
RUN mkdir -p /app/assets /app/src/assets /app/public && \
    npm run build && \
    npx esbuild server.ts --bundle --platform=node --format=cjs --outfile=dist-server/server.cjs --external:vite

FROM node:22-slim AS runtime
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && \
    rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=8080 \
    VAULT_ROOT_DIR=/data \
    MAXXENDATA_CLOUD_MODE=1 \
    MAXXENDATA_NO_AUTOSTART=0

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-server ./dist-server
COPY --from=builder /app/assets ./assets
COPY --from=builder /app/src/assets ./src/assets
COPY --from=builder /app/public ./public

RUN mkdir -p /data/blobs /data/thumbs /data/db /data/tmp

EXPOSE 8080
CMD ["node", "dist-server/server.cjs"]
