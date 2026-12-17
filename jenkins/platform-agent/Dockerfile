FROM node:24-bookworm-slim AS nodebin

FROM jenkins/inbound-agent:latest-jdk17

USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends git skopeo jq curl ca-certificates openssl tar gzip python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY --from=nodebin /usr/local/bin/node /usr/local/bin/node
COPY --from=nodebin /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && ln -sf /usr/local/lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
  && corepack enable \
  && corepack prepare pnpm@12.18.0 --activate

COPY --from=moby/buildkit:v0.21.0-rootless /usr/bin/buildctl /usr/local/bin/buildctl
COPY --from=aquasec/trivy:0.60.0 /usr/local/bin/trivy /usr/local/bin/trivy

COPY jenkins/platform-agent/entrypoint.sh /usr/local/bin/df-platform-agent-entrypoint.sh
RUN chmod +x /usr/local/bin/df-platform-agent-entrypoint.sh \
  && mkdir -p /var/cache/trivy /home/jenkins/agent \
  && chown -R jenkins:jenkins /var/cache/trivy /home/jenkins/agent

USER jenkins

ENTRYPOINT ["/usr/local/bin/df-platform-agent-entrypoint.sh"]
