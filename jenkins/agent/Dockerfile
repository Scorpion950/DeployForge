FROM jenkins/inbound-agent:latest-jdk17

USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl jq tar gzip ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --from=moby/buildkit:v0.21.0-rootless /usr/bin/buildctl /usr/local/bin/buildctl
COPY --from=aquasec/trivy:0.60.0 /usr/local/bin/trivy /usr/local/bin/trivy

COPY jenkins/agent/entrypoint.sh /usr/local/bin/df-agent-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/df-agent-entrypoint.sh \
  && chmod 0755 /usr/local/bin/df-agent-entrypoint.sh \
  && mkdir -p /var/cache/trivy /home/jenkins/agent \
  && chown -R jenkins:jenkins /var/cache/trivy /home/jenkins/agent

USER jenkins

ENTRYPOINT ["/usr/local/bin/df-agent-entrypoint.sh"]
