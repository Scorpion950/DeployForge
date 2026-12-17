FROM node:24-alpine

RUN apk add --no-cache docker-cli \
  && mkdir -p /app

WORKDIR /app
COPY smoke-runner/server.mjs /app/server.mjs

EXPOSE 4010
CMD ["node", "/app/server.mjs"]
