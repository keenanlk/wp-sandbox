# syntax=docker/dockerfile:1

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY view ./view
COPY scripts ./scripts
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist

# firewall.sh runs from this same image as the "firewall" service.
RUN apk add --no-cache iptables iptables-legacy
COPY firewall.sh ./

ENV NODE_ENV=production PORT=8080

# Unprivileged, but in the host's docker group (group_add in compose.yaml) so it
# can reach the socket. Note that socket access is root-equivalent on the host
# regardless; the real limit is the bearer token in front of /mcp.
# Mount point for the uploads volume; a fresh named volume copies this
# ownership, so the manager can write uploaded zips without root.
RUN mkdir -p /data/uploads && chown 1000:1000 /data/uploads

USER 1000:1000
EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1 || exit 1

CMD ["node", "dist/index.js"]
