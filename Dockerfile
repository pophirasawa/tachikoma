# Multi-stage single-container build for Tachikoma Hub
FROM node:22-slim AS builder

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ git && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/responder/package.json apps/responder/

RUN npm ci

COPY packages/ packages/
COPY apps/ apps/
COPY skills/ skills/
COPY scripts/ scripts/

RUN npm run build

FROM node:22-slim AS runtime

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git sqlite3 ca-certificates && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV TACHIKOMA_HOST=0.0.0.0
ENV TACHIKOMA_PORT=8765
ENV TACHIKOMA_DATA_DIR=/data
ENV TACHIKOMA_WEB_DIST=/app/apps/web/dist
ENV TACHIKOMA_SKILLS_DIR=/app/skills/tachikoma

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/server/package.json ./apps/server/
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/web/dist ./apps/web/dist
COPY --from=builder /app/skills ./skills

VOLUME ["/data"]
EXPOSE 8765

CMD ["node", "apps/server/dist/index.js"]
