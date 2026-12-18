# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm CI=true
RUN corepack enable
WORKDIR /app
# Manifests first so dependency installation is cached across source changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/mcp-proxy/package.json packages/mcp-proxy/
COPY packages/memory/package.json packages/memory/
COPY packages/model-router/package.json packages/model-router/
COPY packages/policy/package.json packages/policy/
COPY packages/sdk-ts/package.json packages/sdk-ts/
COPY packages/telemetry/package.json packages/telemetry/
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm --filter @aktoris/web build

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=4317 AKTORIS_WEB_ROOT=/app/apps/web/dist
WORKDIR /app
COPY --from=build /app /app
# The runtime only reads secrets from its environment; it never needs write access outside /data.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4317
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/v1/agents').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node_modules/.bin/tsx", "apps/server/src/main.ts"]
