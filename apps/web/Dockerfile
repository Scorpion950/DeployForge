FROM node:24-alpine3.24 AS builder

WORKDIR /repo

RUN corepack enable && corepack prepare pnpm@12.18.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/worker/package.json ./apps/worker/package.json
COPY apps/infra-worker/package.json ./apps/infra-worker/package.json
COPY apps/aws-runtime-worker/package.json ./apps/aws-runtime-worker/package.json

RUN pnpm install --frozen-lockfile --filter @deployforge/web...

COPY packages/contracts ./packages/contracts
COPY apps/web ./apps/web

ARG VITE_APP_NAME=DeployForge
ARG VITE_API_BASE_URL=/api/v1
ENV VITE_APP_NAME=$VITE_APP_NAME
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL

RUN pnpm --filter @deployforge/contracts build \
  && pnpm --filter @deployforge/web build

FROM nginx:stable-alpine AS runtime

RUN apk upgrade --no-cache

COPY --from=builder /repo/apps/web/dist /usr/share/nginx/html
COPY nginx/web.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
