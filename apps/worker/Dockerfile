FROM node:24-alpine3.24 AS builder

WORKDIR /repo

RUN apk add --no-cache openssl \
  && corepack enable \
  && corepack prepare pnpm@12.18.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/worker/package.json ./apps/worker/package.json
COPY apps/infra-worker/package.json ./apps/infra-worker/package.json
COPY apps/aws-runtime-worker/package.json ./apps/aws-runtime-worker/package.json

RUN pnpm install --frozen-lockfile

COPY packages/contracts ./packages/contracts
COPY packages/database ./packages/database
COPY apps/worker ./apps/worker

RUN pnpm --filter @deployforge/contracts build \
  && pnpm --filter @deployforge/database build \
  && pnpm --filter @deployforge/worker build \
  && PRISMA_CLIENT_PKG=$(node -e "console.log(require.resolve('@prisma/client/package.json', { paths: ['/repo/packages/database'] }))") \
  && mkdir -p /tmp/prisma-generated \
  && cp -a "$(dirname "${PRISMA_CLIENT_PKG}")/../.prisma" /tmp/prisma-generated/.prisma

FROM node:24-alpine3.24 AS prod-deps

WORKDIR /repo

RUN apk add --no-cache openssl \
  && corepack enable \
  && corepack prepare pnpm@12.18.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/worker/package.json ./apps/worker/package.json
COPY apps/infra-worker/package.json ./apps/infra-worker/package.json
COPY apps/aws-runtime-worker/package.json ./apps/aws-runtime-worker/package.json

RUN pnpm --filter @deployforge/worker... install --prod --frozen-lockfile

COPY --from=builder /tmp/prisma-generated/.prisma /tmp/prisma-generated/.prisma

RUN PRISMA_CLIENT_PKG=$(node -e "console.log(require.resolve('@prisma/client/package.json', { paths: ['/repo/packages/database'] }))") \
  && rm -rf "$(dirname "${PRISMA_CLIENT_PKG}")/../.prisma" \
  && cp -a /tmp/prisma-generated/.prisma "$(dirname "${PRISMA_CLIENT_PKG}")/../.prisma" \
  && rm -rf /tmp/prisma-generated

FROM node:24-alpine3.24 AS runtime

WORKDIR /repo

RUN apk upgrade --no-cache \
  && apk add --no-cache openssl \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg /root/.cache /tmp/*

ENV NODE_ENV=production

COPY --from=prod-deps /repo/package.json ./package.json
COPY --from=prod-deps /repo/node_modules ./node_modules
COPY --from=prod-deps /repo/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=builder /repo/packages/contracts/dist ./packages/contracts/dist
COPY --from=prod-deps /repo/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=prod-deps /repo/packages/database/package.json ./packages/database/package.json
COPY --from=builder /repo/packages/database/dist ./packages/database/dist
COPY --from=prod-deps /repo/packages/database/node_modules ./packages/database/node_modules
COPY --from=builder /repo/packages/database/prisma ./packages/database/prisma
COPY --from=prod-deps /repo/apps/worker/package.json ./apps/worker/package.json
COPY --from=builder /repo/apps/worker/dist ./apps/worker/dist
COPY --from=prod-deps /repo/apps/worker/node_modules ./apps/worker/node_modules

RUN mkdir -p /var/deployforge-staging && chown -R node:node /var/deployforge-staging

USER node

CMD ["node", "apps/worker/dist/main.js"]
