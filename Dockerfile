FROM node:22-bookworm-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

RUN corepack enable && corepack prepare pnpm@10 --activate

WORKDIR /app

# Copy workspace manifests first to leverage Docker layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/core/package.json packages/core/
COPY packages/adapters/package.json packages/adapters/
COPY apps/llm-gateway/package.json apps/llm-gateway/
COPY apps/server/package.json apps/server/
COPY apps/worker-agent/package.json apps/worker-agent/
COPY apps/worker-receipt/package.json apps/worker-receipt/
COPY apps/worker-async/package.json apps/worker-async/
COPY apps/cron/package.json apps/cron/
COPY apps/web/package.json apps/web/

RUN pnpm install --frozen-lockfile

# Copy workspace sources and build the web/PWA bundle
COPY packages/protocol/tsconfig.json packages/protocol/
COPY packages/protocol/src packages/protocol/src
COPY packages/core/tsconfig.json packages/core/
COPY packages/core/src packages/core/src
COPY packages/adapters/tsconfig.json packages/adapters/
COPY packages/adapters/src packages/adapters/src
COPY apps/llm-gateway/tsconfig.json apps/llm-gateway/
COPY apps/llm-gateway/src apps/llm-gateway/src
COPY apps/server/tsconfig.json apps/server/
COPY apps/server/src apps/server/src
COPY apps/worker-agent/tsconfig.json apps/worker-agent/
COPY apps/worker-agent/src apps/worker-agent/src
COPY apps/worker-receipt/tsconfig.json apps/worker-receipt/
COPY apps/worker-receipt/src apps/worker-receipt/src
COPY apps/worker-async/tsconfig.json apps/worker-async/
COPY apps/worker-async/src apps/worker-async/src
COPY apps/cron/tsconfig.json apps/cron/
COPY apps/cron/src apps/cron/src
COPY apps/web/tsconfig.json apps/web/vite.config.ts apps/web/index.html apps/web/
COPY apps/web/public apps/web/public
COPY apps/web/src apps/web/src

RUN pnpm build

FROM node:22-bookworm-slim AS node-runtime-base

ENV NODE_ENV=production
ENV HOST=0.0.0.0

WORKDIR /app

RUN chown -R node:node /app

COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/protocol ./packages/protocol
COPY --from=builder --chown=node:node /app/packages/core ./packages/core
COPY --from=builder --chown=node:node /app/packages/adapters ./packages/adapters

FROM node-runtime-base AS api

ENV PORT=3000

COPY --from=builder --chown=node:node /app/apps/server ./apps/server

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "node_modules/tsx/dist/cli.mjs", "apps/server/src/main.ts"]

FROM node-runtime-base AS llm-gateway

ENV PORT=4000

COPY --from=builder --chown=node:node /app/apps/llm-gateway ./apps/llm-gateway

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "node_modules/tsx/dist/cli.mjs", "apps/llm-gateway/src/main.ts"]

FROM node-runtime-base AS worker-agent

ENV PORT=4011

COPY --from=builder --chown=node:node /app/apps/worker-agent ./apps/worker-agent

USER node
EXPOSE 4011

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4011) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "node_modules/tsx/dist/cli.mjs", "apps/worker-agent/src/main.ts"]

FROM node-runtime-base AS worker-receipt

ENV PORT=4012

COPY --from=builder --chown=node:node /app/apps/worker-receipt ./apps/worker-receipt

USER node
EXPOSE 4012

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4012) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "node_modules/tsx/dist/cli.mjs", "apps/worker-receipt/src/main.ts"]

FROM node-runtime-base AS worker-async

ENV PORT=4013

COPY --from=builder --chown=node:node /app/apps/worker-async ./apps/worker-async

USER node
EXPOSE 4013

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4013) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "node_modules/tsx/dist/cli.mjs", "apps/worker-async/src/main.ts"]

FROM node-runtime-base AS cron

COPY --from=builder --chown=node:node /app/apps/cron ./apps/cron

USER node

CMD ["node", "node_modules/tsx/dist/cli.mjs", "apps/cron/src/main.ts"]

FROM nginx:alpine AS web

COPY --from=builder /app/apps/web/dist /app/apps/web/dist
RUN sed -i -E 's/^[[:space:]]*user[[:space:]]+nginx;/# user nginx;/' /etc/nginx/nginx.conf && \
    sed -i 's|/var/run/nginx.pid|/tmp/nginx.pid|g; s|/run/nginx.pid|/tmp/nginx.pid|g' /etc/nginx/nginx.conf && \
    mkdir -p /var/cache/nginx /var/log/nginx /etc/nginx/conf.d && \
    chown -R nginx:nginx /var/cache/nginx /var/log/nginx /etc/nginx/conf.d /app/apps/web/dist
RUN printf '%s\n' \
  'server {' \
  '  listen 8080;' \
  '  server_name _;' \
  '' \
  '  location = /healthz {' \
  '    access_log off;' \
  '    return 200 "ok\n";' \
  '  }' \
  '' \
  '  location = /readyz {' \
  '    access_log off;' \
  '    return 200 "ok\n";' \
  '  }' \
  '' \
  '  location /assets/ {' \
  '    root /app/apps/web/dist;' \
  '    expires 1y;' \
  '    add_header Cache-Control "public, immutable";' \
  '    try_files $uri =404;' \
  '  }' \
  '' \
  '  location / {' \
  '    root /app/apps/web/dist;' \
  '    index index.html;' \
  '    add_header Cache-Control "no-cache";' \
  '    try_files $uri $uri/ /index.html;' \
  '  }' \
  '}' > /etc/nginx/conf.d/default.conf && \
  chown nginx:nginx /etc/nginx/conf.d/default.conf

USER nginx
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 || exit 1
