FROM node:24-bookworm-slim AS builder

WORKDIR /repo

RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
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
COPY apps/aws-runtime-worker ./apps/aws-runtime-worker

RUN pnpm --filter @deployforge/contracts build \
  && pnpm --filter @deployforge/database build \
  && pnpm --filter @deployforge/aws-runtime-worker build \
  && PRISMA_CLIENT_PKG=$(node -e "console.log(require.resolve('@prisma/client/package.json', { paths: ['/repo/packages/database'] }))") \
  && mkdir -p /tmp/prisma-generated \
  && cp -a "$(dirname "${PRISMA_CLIENT_PKG}")/../.prisma" /tmp/prisma-generated/.prisma

FROM node:24-bookworm-slim AS prod-deps

WORKDIR /repo

RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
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

RUN pnpm --filter @deployforge/aws-runtime-worker... install --prod --frozen-lockfile

COPY --from=builder /tmp/prisma-generated/.prisma /tmp/prisma-generated/.prisma

RUN PRISMA_CLIENT_PKG=$(node -e "console.log(require.resolve('@prisma/client/package.json', { paths: ['/repo/packages/database'] }))") \
  && rm -rf "$(dirname "${PRISMA_CLIENT_PKG}")/../.prisma" \
  && cp -a /tmp/prisma-generated/.prisma "$(dirname "${PRISMA_CLIENT_PKG}")/../.prisma" \
  && rm -rf /tmp/prisma-generated

FROM node:24-bookworm-slim AS runtime

WORKDIR /repo

RUN apt-get update && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip skopeo \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip \
  && unzip -q /tmp/awscliv2.zip -d /tmp/awscli-install \
  && /tmp/awscli-install/aws/install \
  && rm -rf /tmp/awscliv2.zip /tmp/awscli-install \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg /root/.cache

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
COPY --from=prod-deps /repo/apps/aws-runtime-worker/package.json ./apps/aws-runtime-worker/package.json
COPY --from=builder /repo/apps/aws-runtime-worker/dist ./apps/aws-runtime-worker/dist
COPY --from=prod-deps /repo/apps/aws-runtime-worker/node_modules ./apps/aws-runtime-worker/node_modules

RUN mkdir -p /var/deployforge-aws-work /run/secrets/aws-session \
  && chmod 0700 /var/deployforge-aws-work \
  && chown -R node:node /var/deployforge-aws-work \
  && rm -rf /repo/apps/aws-runtime-worker/dist/test

USER node

CMD ["node", "apps/aws-runtime-worker/dist/main.js"]
