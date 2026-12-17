FROM node:24-alpine3.24

RUN apk upgrade --no-cache \
  && apk add --no-cache docker-cli docker-cli-compose \
  && mkdir -p /app /repo/.local-secrets/staging/manifests /repo/.local-secrets/staging/backups

WORKDIR /app
COPY staging-deployer/server.mjs /app/server.mjs
COPY scripts/release/release-manifest.mjs /app/scripts/release/release-manifest.mjs

# Mirror relative import path ../scripts/release/release-manifest.mjs cleanly
RUN mkdir -p /app/staging-deployer && mv /app/server.mjs /app/staging-deployer/server.mjs

EXPOSE 4030
CMD ["node", "/app/staging-deployer/server.mjs"]
