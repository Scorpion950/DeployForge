FROM node:24-alpine AS builder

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
  && pnpm --filter @deployforge/worker build

FROM node:24-alpine AS runtime

WORKDIR /repo

RUN apk add --no-cache openssl

ENV NODE_ENV=production

COPY --from=builder /repo/package.json ./package.json
COPY --from=builder /repo/node_modules ./node_modules
COPY --from=builder /repo/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=builder /repo/packages/contracts/dist ./packages/contracts/dist
COPY --from=builder /repo/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=builder /repo/packages/database/package.json ./packages/database/package.json
COPY --from=builder /repo/packages/database/dist ./packages/database/dist
COPY --from=builder /repo/packages/database/node_modules ./packages/database/node_modules
COPY --from=builder /repo/packages/database/prisma ./packages/database/prisma
COPY --from=builder /repo/apps/worker/package.json ./apps/worker/package.json
COPY --from=builder /repo/apps/worker/dist ./apps/worker/dist
COPY --from=builder /repo/apps/worker/node_modules ./apps/worker/node_modules

RUN mkdir -p /var/deployforge-staging && chown -R node:node /var/deployforge-staging

USER node

CMD ["node", "apps/worker/dist/main.js"]
