FROM node:24-alpine

RUN apk add --no-cache docker-cli \
  && mkdir -p /app /etc/app-routes

WORKDIR /app
COPY runtime-runner/server.mjs /app/server.mjs

EXPOSE 4020
CMD ["node", "/app/server.mjs"]
