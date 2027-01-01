# syntax=docker/dockerfile:1

ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Copy workspace manifests first for layer caching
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

# Copy source and build all workspace packages
COPY packages ./packages
COPY apps ./apps
RUN pnpm build

FROM node:${NODE_VERSION}-alpine AS runtime
ARG APP=api
ARG ENTRY=dist/server.js

ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages ./packages
COPY --from=builder --chown=node:node /app/apps/${APP} ./apps/${APP}

WORKDIR /app/apps/${APP}
ENV ENTRY_FILE=${ENTRY}

USER node
CMD ["sh", "-c", "node ${ENTRY_FILE}"]
