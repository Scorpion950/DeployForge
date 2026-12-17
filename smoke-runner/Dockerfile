FROM node:24-alpine3.24

RUN apk upgrade --no-cache \
  && apk add --no-cache docker-cli \
  && mkdir -p /app \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg /root/.cache /tmp/*

WORKDIR /app
COPY smoke-runner/server.mjs /app/server.mjs

EXPOSE 4010
CMD ["node", "/app/server.mjs"]
