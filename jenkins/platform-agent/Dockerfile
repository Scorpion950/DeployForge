FROM node:24-bookworm-slim AS nodebin

FROM jenkins/inbound-agent:3398.v6017b_7079644-1-jdk25

USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends git skopeo jq curl ca-certificates openssl tar gzip python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

ENV COREPACK_HOME=/usr/local/share/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

COPY --from=nodebin /usr/local/bin/node /usr/local/bin/node
COPY --from=nodebin /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN mkdir -p "${COREPACK_HOME}" \
  && ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && ln -sf /usr/local/lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
  && corepack enable \
  && corepack prepare pnpm@12.29.0 --activate \
  && pnpm --version \
  && chmod -R a+rX "${COREPACK_HOME}"

COPY --from=moby/buildkit:v0.35.2-rootless /usr/bin/buildctl /usr/local/bin/buildctl
COPY --from=aquasec/trivy:0.77.0 /usr/local/bin/trivy /usr/local/bin/trivy

COPY jenkins/platform-agent/entrypoint.sh /usr/local/bin/df-platform-agent-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/df-platform-agent-entrypoint.sh \
  && chmod 0755 /usr/local/bin/df-platform-agent-entrypoint.sh \
  && mkdir -p /var/cache/trivy /home/jenkins/agent \
  && chown -R jenkins:jenkins /var/cache/trivy /home/jenkins/agent

USER jenkins

RUN test -x /usr/local/bin/df-platform-agent-entrypoint.sh \
  && head -n 1 /usr/local/bin/df-platform-agent-entrypoint.sh | grep -q '^#!/usr/bin/env bash$' \
  && java -version >/dev/null 2>&1 \
  && test -f /usr/share/jenkins/agent.jar \
  && node -v >/dev/null \
  && pnpm --version >/dev/null \
  && git --version >/dev/null \
  && buildctl --version >/dev/null \
  && trivy --version >/dev/null \
  && skopeo --version >/dev/null \
  && jq --version >/dev/null \
  && curl --version >/dev/null

ENTRYPOINT ["/usr/local/bin/df-platform-agent-entrypoint.sh"]
