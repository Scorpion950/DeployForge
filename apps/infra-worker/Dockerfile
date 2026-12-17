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
COPY apps/infra-worker ./apps/infra-worker

RUN pnpm --filter @deployforge/contracts build \
  && pnpm --filter @deployforge/database build \
  && pnpm --filter @deployforge/infra-worker build \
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

RUN pnpm --filter @deployforge/infra-worker... install --prod --frozen-lockfile

COPY --from=builder /tmp/prisma-generated/.prisma /tmp/prisma-generated/.prisma

RUN PRISMA_CLIENT_PKG=$(node -e "console.log(require.resolve('@prisma/client/package.json', { paths: ['/repo/packages/database'] }))") \
  && rm -rf "$(dirname "${PRISMA_CLIENT_PKG}")/../.prisma" \
  && cp -a /tmp/prisma-generated/.prisma "$(dirname "${PRISMA_CLIENT_PKG}")/../.prisma" \
  && rm -rf /tmp/prisma-generated

FROM node:24-bookworm-slim AS runtime

ARG TERRAFORM_VERSION=1.17.3

WORKDIR /repo

RUN apt-get update && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" -o "/tmp/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" \
  && curl -fsSL "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_SHA256SUMS" -o /tmp/terraform.sha256 \
  && (cd /tmp && grep "terraform_${TERRAFORM_VERSION}_linux_amd64.zip" terraform.sha256 | sha256sum -c -) \
  && unzip "/tmp/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" -d /usr/local/bin \
  && chmod 0755 /usr/local/bin/terraform \
  && rm -f "/tmp/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" /tmp/terraform.sha256 \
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
COPY --from=prod-deps /repo/apps/infra-worker/package.json ./apps/infra-worker/package.json
COPY --from=builder /repo/apps/infra-worker/dist ./apps/infra-worker/dist
COPY --from=prod-deps /repo/apps/infra-worker/node_modules ./apps/infra-worker/node_modules

# Bundle audited platform Terraform modules and host runtime helper read-only
COPY infra/terraform /opt/deployforge/terraform
COPY infra/host-runtime /opt/deployforge/host-runtime

RUN mkdir -p /var/deployforge-infra-artifacts /var/deployforge-infra-work /run/secrets/aws-session \
  && chmod 0700 /var/deployforge-infra-artifacts /var/deployforge-infra-work \
  && chown -R node:node /var/deployforge-infra-artifacts /var/deployforge-infra-work \
  && chmod -R a-w /opt/deployforge/terraform /opt/deployforge/host-runtime \
  && rm -rf /repo/apps/infra-worker/dist/test

USER node

CMD ["node", "apps/infra-worker/dist/main.js"]
