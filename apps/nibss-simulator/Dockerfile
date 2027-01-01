# syntax=docker/dockerfile:1
# Build from the repo root (the service needs the shared workspace packages):
#   docker build -f apps/nibss-simulator/Dockerfile -t fintech-wallet/nibss-simulator .

ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine AS builder
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Manifests first, so dependencies are only reinstalled when they change
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/types/package.json packages/types/
COPY packages/db/package.json packages/db/
COPY packages/events/package.json packages/events/
COPY packages/rail-adapter/package.json packages/rail-adapter/
COPY apps/ledger/package.json apps/ledger/
COPY apps/api/package.json apps/api/
COPY apps/payout-worker/package.json apps/payout-worker/
COPY apps/webhook/package.json apps/webhook/
COPY apps/reconciliation/package.json apps/reconciliation/
COPY apps/nibss-simulator/package.json apps/nibss-simulator/
RUN pnpm install --frozen-lockfile

# Build this service and the workspace packages it depends on, then bundle
# them with production dependencies only into /out
COPY packages ./packages
COPY apps ./apps
RUN pnpm --filter-prod "@fintech/nibss-simulator..." build \
 && pnpm --filter "@fintech/nibss-simulator" deploy --prod /out

FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production
# Apply Alpine security updates, and drop the package managers: the service only
# needs node, and their bundled dependencies carry known vulnerabilities
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
      /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
WORKDIR /app
COPY --from=builder /out/package.json ./
COPY --from=builder /out/node_modules ./node_modules
COPY --from=builder /out/dist ./dist

USER node
EXPOSE 4010
CMD ["node", "dist/server.js"]
