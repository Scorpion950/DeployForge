#!/usr/bin/env bash
set -euo pipefail

JENKINS_URL="${JENKINS_URL:-http://jenkins:8080}"
AGENT_NAME="${JENKINS_AGENT_NAME:-deployforge-platform-agent}"
AGENT_USER="${JENKINS_AGENT_AUTH_USER:-platform_agent_connector}"
AGENT_PASS_FILE="${JENKINS_AGENT_CONNECT_PASSWORD_FILE:-/run/secrets/jenkins/platform_agent_password}"
AGENT_WORKDIR="${JENKINS_AGENT_WORKDIR:-/home/jenkins/agent}"

if [ ! -r "${AGENT_PASS_FILE}" ]; then
  echo "[df-platform-agent] Missing agent connector password file at ${AGENT_PASS_FILE}" >&2
  exit 1
fi

AGENT_PASS="$(tr -d '\r\n' < "${AGENT_PASS_FILE}")"

echo "[df-platform-agent] Waiting for Jenkins controller at ${JENKINS_URL}..."
until curl -fsS "${JENKINS_URL}/login" >/dev/null 2>&1; do
  sleep 2
done

SECRET=""
for _ in $(seq 1 30); do
  JNLP_XML="$(curl -fsS -u "${AGENT_USER}:${AGENT_PASS}" "${JENKINS_URL}/computer/${AGENT_NAME}/jenkins-agent.jnlp" || true)"
  if [ -n "${JNLP_XML}" ]; then
    SECRET="$(printf '%s' "${JNLP_XML}" | sed -n 's:.*<argument>\([a-fA-F0-9]\{32,\}\)</argument>.*:\1:p' | head -n 1)"
    if [ -n "${SECRET}" ]; then
      break
    fi
  fi
  sleep 2
done

if [ -z "${SECRET}" ]; then
  echo "[df-platform-agent] Failed to retrieve agent WebSocket secret from ${JENKINS_URL}/computer/${AGENT_NAME}/jenkins-agent.jnlp" >&2
  exit 1
fi

echo "[df-platform-agent] Connecting bounded platform release WebSocket agent '${AGENT_NAME}'..."
exec java -jar /usr/share/jenkins/agent.jar \
  -url "${JENKINS_URL}" \
  -webSocket \
  -name "${AGENT_NAME}" \
  -secret "${SECRET}" \
  -workDir "${AGENT_WORKDIR}"
