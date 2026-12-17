FROM node:24-slim AS builder

WORKDIR /app

RUN npm install -g pnpm@11.24.0

COPY plugins/hermes/hy_memory ./plugins/hermes/hy_memory
COPY memhub ./memhub

WORKDIR /app/memhub
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @one-memory/contracts build \
 && pnpm --filter @one-memory/host-bridge build

FROM node:24-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder /app/memhub/packages/host-bridge/dist/mcp.cjs /app/mcp.cjs

USER node

ENTRYPOINT ["node", "/app/mcp.cjs"]
