#!/usr/bin/env bash
set -euo pipefail

# DeployForge audited host-side runtime helper (invoked only via dedicated SSM document).
# Version is checked by bootstrap_check; update DF_HELPER_VERSION when changing behavior.
DF_HELPER_VERSION="1.1.0"

# Test overrides are strictly inaccessible from installed production host paths
# and require explicit temporary sandbox state directories during offline unit exercises.
_ALLOW_TEST_OVERRIDES="0"
case "${0:-}" in
  /usr/local/libexec/deployforge/*) _ALLOW_TEST_OVERRIDES="0" ;;
  *)
    if [ "${DF_TEST_MODE:-0}" = "1" ] && [ "$(id -u)" != "0" ]; then
      case "${DF_STATE_DIR:-}" in
        /tmp/*|/var/tmp/*) _ALLOW_TEST_OVERRIDES="1" ;;
      esac
    fi
    ;;
esac

if [ "$_ALLOW_TEST_OVERRIDES" = "1" ]; then
  STATE_DIR="${DF_STATE_DIR}"
  RUN_DIR="${DF_RUN_DIR:-${DF_STATE_DIR}/run}"
  NGINX_CONF="${DF_NGINX_CONF_PATH:-${DF_STATE_DIR}/df-app.conf}"
  NGINX_RELOAD_CMD="${DF_NGINX_RELOAD_CMD:-nginx -s reload}"
  DOCKER_BIN="${DF_DOCKER_BIN:-docker}"
  NGINX_BIN="${DF_NGINX_BIN:-nginx}"
  AWS_BIN="${DF_AWS_BIN:-aws}"
  CURL_BIN="${DF_CURL_BIN:-curl}"
  IPTABLES_BIN="${DF_IPTABLES_BIN:-iptables}"
  SKIP_IMDS_CHECK="${DF_SKIP_IMDS_CHECK:-0}"
  TEST_SSM_VERSION="${DF_TEST_SSM_VERSION:-}"
  TEST_SKIP_ECR_LOGIN="${DF_TEST_SKIP_ECR_LOGIN:-}"
  STABILIZE_PROBES="${DF_STABILIZE_PROBES:-2}"
else
  STATE_DIR="/var/lib/deployforge"
  RUN_DIR="/run/deployforge"
  NGINX_CONF="/etc/nginx/conf.d/df-app.conf"
  NGINX_RELOAD_CMD="systemctl reload nginx"
  DOCKER_BIN="docker"
  NGINX_BIN="nginx"
  AWS_BIN="aws"
  CURL_BIN="curl"
  IPTABLES_BIN="iptables"
  SKIP_IMDS_CHECK="0"
  TEST_SSM_VERSION=""
  TEST_SKIP_ECR_LOGIN=""
  STABILIZE_PROBES="3"
fi
HEALTH_TIMEOUT_SEC="${DF_HEALTH_TIMEOUT_SEC:-25}"
MIN_SSM_AGENT_VERSION="3.3.2746.0"

ACTION="${SSM_Action:-}"
OP_ID="${SSM_OperationId:-none}"
PROJECT_ID="${SSM_ProjectId:-00000000-0000-0000-0000-000000000000}"
GENERATION="${SSM_Generation:-0}"
IMAGE_REF="${SSM_ImageRef:-none}"
INTERNAL_PORT="${SSM_InternalPort:-8080}"
HEALTH_PATH="${SSM_HealthPath:-/}"
RELEASE_MARKER="${SSM_ReleaseMarker:-none}"
ENV_PARAM_PATH="${SSM_EnvParamPath:-none}"
APP_FRAMEWORK="${SSM_AppFramework:-NODE_SERVICE}"
LOG_TAIL="${SSM_LogTail:-120}"

mkdir -p "${STATE_DIR}/completed-ops" "${RUN_DIR}"
chmod 0700 "${STATE_DIR}" "${RUN_DIR}"

STATE_FILE="${STATE_DIR}/runtime-state.json"
LOCK_FILE="${STATE_DIR}/runtime.lock"

json_error() {
  local code="$1"
  local msg="$2"
  jq -n --arg code "$code" --arg message "$msg" --arg action "$ACTION" \
    '{ok:false,code:$code,message:$message,action:$action}'
}

version_gte() {
  local actual="$1"
  local required="$2"
  [ "$(printf '%s\n%s\n' "$required" "$actual" | sort -V | head -n1)" = "$required" ]
}

check_imds_isolation() {
  if [ "$SKIP_IMDS_CHECK" = "1" ]; then
    return 0
  fi
  if ! command -v "$IPTABLES_BIN" >/dev/null 2>&1; then
    return 1
  fi
  "$IPTABLES_BIN" -C DOCKER-USER -i df_app0 -d 169.254.169.254/32 -j DROP >/dev/null 2>&1
}

ensure_docker_network() {
  if ! "$DOCKER_BIN" network inspect df_app_net >/dev/null 2>&1; then
    "$DOCKER_BIN" network create \
      --driver bridge \
      --opt com.docker.network.bridge.name=df_app0 \
      df_app_net >/dev/null
  fi
}

reload_nginx() {
  "$NGINX_BIN" -t 9>&- >/dev/null 2>&1
  sh -c "$NGINX_RELOAD_CMD" 9>&- >/dev/null 2>&1
}

write_closed_nginx_conf() {
  local reason="$1"
  local tmp_next="${NGINX_CONF}.next"
  local backup="${NGINX_CONF}.bak"
  if [ -f "$NGINX_CONF" ]; then
    cp -f "$NGINX_CONF" "$backup"
  fi
  cat > "$tmp_next" <<EOF
server {
    listen 80 default_server;
    server_name _;

    add_header X-DeployForge-Managed "aws-ec2-nginx" always;

    location = /__deployforge_health {
        access_log off;
        default_type application/json;
        add_header X-DeployForge-Managed "aws-ec2-nginx" always;
        return 503 '{"status":"${reason}"}';
    }

    location / {
        default_type application/json;
        add_header X-DeployForge-Managed "aws-ec2-nginx" always;
        return 503 '{"status":"${reason}","message":"No active application release is serving."}';
    }
}
EOF
  mv -f "$tmp_next" "$NGINX_CONF"
  if ! reload_nginx; then
    if [ -f "$backup" ]; then
      mv -f "$backup" "$NGINX_CONF"
      reload_nginx || true
    fi
    return 1
  fi
  return 0
}

verify_nginx_route_with_retry() {
  local health_path="$1"
  local release_marker="$2"
  local attempt=0
  local probe_out status marker_ok
  while [ "$attempt" -lt 12 ]; do
    probe_out=$(probe_http_local 80 "$health_path" "$release_marker")
    status="${probe_out%%:*}"
    marker_ok="${probe_out#*:}"
    if [ "$status" -ge 200 ] && [ "$status" -lt 400 ] && [ "$marker_ok" = "true" ]; then
      rm -f "${NGINX_CONF}.bak"
      printf '%s:%s' "$status" "$marker_ok"
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 0.25
  done
  printf '%s:%s' "${status:-000}" "${marker_ok:-false}"
  return 1
}

write_active_nginx_conf() {
  local host_port="$1"
  local release_marker="$2"
  local gen="$3"
  local tmp_next="${NGINX_CONF}.next"
  local backup="${NGINX_CONF}.bak"
  if [ -f "$NGINX_CONF" ]; then
    cp -f "$NGINX_CONF" "$backup"
  fi
  cat > "$tmp_next" <<EOF
server {
    listen 80 default_server;
    server_name _;

    add_header X-DeployForge-Managed "aws-ec2-nginx" always;
    add_header X-DeployForge-Release "${release_marker}" always;

    location = /__deployforge_health {
        access_log off;
        default_type application/json;
        add_header X-DeployForge-Managed "aws-ec2-nginx" always;
        add_header X-DeployForge-Release "${release_marker}" always;
        return 200 '{"status":"ok","release":"${release_marker}","generation":${gen}}';
    }

    location / {
        proxy_pass http://127.0.0.1:${host_port};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_hide_header X-DeployForge-Release;
        proxy_hide_header X-DeployForge-Managed;
        proxy_connect_timeout 5s;
        proxy_read_timeout 60s;
    }
}
EOF
  mv -f "$tmp_next" "$NGINX_CONF"
  if ! reload_nginx; then
    if [ -f "$backup" ]; then
      mv -f "$backup" "$NGINX_CONF"
      reload_nginx || true
    fi
    return 1
  fi
  return 0
}

verify_nginx_route_with_retry() {
  local health_path="$1"
  local release_marker="$2"
  local attempt=0
  local probe_out status marker_ok
  while [ "$attempt" -lt 12 ]; do
    probe_out=$(probe_http_local 80 "$health_path" "$release_marker")
    status="${probe_out%%:*}"
    marker_ok="${probe_out#*:}"
    if [ "$status" -ge 200 ] && [ "$status" -lt 400 ] && [ "$marker_ok" = "true" ]; then
      rm -f "${NGINX_CONF}.bak"
      printf '%s:%s' "$status" "$marker_ok"
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 0.25
  done
  printf '%s:%s' "${status:-000}" "${marker_ok:-false}"
  return 1
}

restore_nginx_backup() {
  local backup="${NGINX_CONF}.bak"
  if [ -f "$backup" ]; then
    mv -f "$backup" "$NGINX_CONF"
    reload_nginx || true
  fi
}

check_container_loopback_bind() {
  local container_name="$1"
  local internal_port="$2"
  local hex_port
  hex_port=$(printf '%04X' "$internal_port")
  local tcp_info
  tcp_info=$("$DOCKER_BIN" exec "$container_name" sh -c 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null || true' 2>/dev/null || true)
  if printf '%s\n' "$tcp_info" | grep -qiE "0100007F:${hex_port}|00000000000000000000000001000000:${hex_port}"; then
    if ! printf '%s\n' "$tcp_info" | grep -qiE "00000000:${hex_port}|00000000000000000000000000000000:${hex_port}"; then
      return 0
    fi
  fi
  return 1
}

probe_http_local() {
  local host_port="$1"
  local path="$2"
  local expected_marker="${3:-}"
  local hdr_file="${RUN_DIR}/probe-hdr-${OP_ID}-$$.txt"
  rm -f "$hdr_file"
  local status
  status=$("$CURL_BIN" -sS --noproxy '*' --max-time 3 -D "$hdr_file" -o /dev/null -w '%{http_code}' "http://127.0.0.1:${host_port}${path}" 2>/dev/null || echo "000")
  local matched_marker="true"
  if [ -n "$expected_marker" ]; then
    if ! grep -qi "^X-DeployForge-Release: ${expected_marker}" "$hdr_file" 2>/dev/null; then
      matched_marker="false"
    fi
  fi
  rm -f "$hdr_file"
  printf '%s:%s' "$status" "$matched_marker"
}

read_state_json() {
  if [ -f "$STATE_FILE" ]; then
    cat "$STATE_FILE"
  else
    echo '{"activeGeneration":0,"status":"NOT_DEPLOYED"}'
  fi
}

write_state_json() {
  local content="$1"
  local tmp="${STATE_FILE}.tmp.$$"
  printf '%s\n' "$content" > "$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$STATE_FILE"
}

save_completed_op() {
  local content="$1"
  if [ "$OP_ID" != "none" ] && [ -n "$OP_ID" ]; then
    local target="${STATE_DIR}/completed-ops/${OP_ID}.json"
    local tmp="${target}.tmp.$$"
    printf '%s\n' "$content" > "$tmp"
    chmod 0600 "$tmp"
    mv -f "$tmp" "$target"
  fi
}

validate_inputs() {
  case "$ACTION" in
    bootstrap_check|deploy|start|stop|restart|remove|status|logs) ;;
    *)
      json_error "INVALID_ACTION" "Unsupported action."
      exit 2
      ;;
  esac
  if ! printf '%s' "$PROJECT_ID" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'; then
    json_error "INVALID_PROJECT_ID" "Invalid ProjectId."
    exit 2
  fi
  if ! printf '%s' "$GENERATION" | grep -Eq '^[0-9]{1,8}$'; then
    json_error "INVALID_GENERATION" "Invalid Generation."
    exit 2
  fi
  if ! printf '%s' "$INTERNAL_PORT" | grep -Eq '^[1-9][0-9]{0,4}$' || [ "$INTERNAL_PORT" -gt 65535 ]; then
    json_error "INVALID_PORT" "Invalid InternalPort."
    exit 2
  fi
  if ! printf '%s' "$HEALTH_PATH" | grep -Eq '^/[A-Za-z0-9._~/?=&%-]{0,200}$'; then
    json_error "INVALID_HEALTH_PATH" "Invalid HealthPath."
    exit 2
  fi
  if ! printf '%s' "$RELEASE_MARKER" | grep -Eq '^(none|df-rel-[a-z0-9-]{4,64})$'; then
    json_error "INVALID_RELEASE_MARKER" "Invalid ReleaseMarker."
    exit 2
  fi
}

do_bootstrap_check() {
  local docker_ver nginx_ver ssm_ver aws_ver imds_blocked disk_free_mb mem_avail_mb
  if ! "$DOCKER_BIN" info >/dev/null 2>&1; then
    json_error "BOOTSTRAP_INCOMPLETE" "Docker daemon is not running or inaccessible."
    exit 1
  fi
  docker_ver=$("$DOCKER_BIN" version --format '{{.Server.Version}}' 2>/dev/null || echo "unknown")

  if ! "$NGINX_BIN" -t >/dev/null 2>&1; then
    json_error "BOOTSTRAP_INCOMPLETE" "Nginx configuration test failed."
    exit 1
  fi
  nginx_ver=$("$NGINX_BIN" -v 2>&1 | sed 's/.*nginx\///' | tr -d '\r\n' || echo "unknown")

  if command -v amazon-ssm-agent >/dev/null 2>&1; then
    ssm_ver=$(amazon-ssm-agent -version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | head -n1 || echo "0.0.0.0")
  elif [ -n "$TEST_SSM_VERSION" ]; then
    ssm_ver="$TEST_SSM_VERSION"
  else
    ssm_ver="0.0.0.0"
  fi
  if ! version_gte "$ssm_ver" "$MIN_SSM_AGENT_VERSION"; then
    json_error "SSM_AGENT_UNSUPPORTED" "SSM Agent version ${ssm_ver} is below required ${MIN_SSM_AGENT_VERSION} for ENV_VAR parameter isolation."
    exit 1
  fi

  aws_ver=$("$AWS_BIN" --version 2>&1 | head -n1 | tr -d '\r\n' || echo "unknown")
  ensure_docker_network

  if check_imds_isolation; then
    imds_blocked="true"
  else
    imds_blocked="false"
    json_error "IMDS_ISOLATION_MISSING" "DOCKER-USER iptables isolation rule blocking container access to 169.254.169.254 is not active."
    exit 1
  fi

  disk_free_mb=$(df -Pm / | awk 'NR==2 {print $4}' || echo "0")
  mem_avail_mb=$(awk '/MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo "0")

  jq -n \
    --arg helperVersion "$DF_HELPER_VERSION" \
    --arg dockerVersion "$docker_ver" \
    --arg nginxVersion "$nginx_ver" \
    --arg ssmAgentVersion "$ssm_ver" \
    --arg awsCliVersion "$aws_ver" \
    --argjson imdsBlocked "$imds_blocked" \
    --argjson diskFreeMb "${disk_free_mb:-0}" \
    --argjson memAvailableMb "${mem_avail_mb:-0}" \
    '{
      ok: true,
      bootstrapVerified: true,
      helperVersion: $helperVersion,
      dockerVersion: $dockerVersion,
      nginxVersion: $nginxVersion,
      ssmAgentVersion: $ssmAgentVersion,
      awsCliVersion: $awsCliVersion,
      imdsBlocked: $imdsBlocked,
      diskFreeMb: $diskFreeMb,
      memAvailableMb: $memAvailableMb
    }'
}

do_deploy() {
  if [ "$IMAGE_REF" = "none" ] || [ "$RELEASE_MARKER" = "none" ]; then
    json_error "INVALID_DEPLOY_ARGS" "ImageRef and ReleaseMarker are required for deploy."
    exit 2
  fi

  local state_json active_gen active_container active_host_port
  state_json=$(read_state_json)
  active_gen=$(printf '%s' "$state_json" | jq -r '.activeGeneration // 0')
  active_container=$(printf '%s' "$state_json" | jq -r '.activeContainerName // ""')
  active_host_port=$(printf '%s' "$state_json" | jq -r '.activeHostPort // 0')

  if [ "$GENERATION" -le "$active_gen" ]; then
    json_error "STALE_GENERATION" "Requested generation ${GENERATION} is not newer than active generation ${active_gen}."
    exit 1
  fi

  ensure_docker_network
  if ! check_imds_isolation; then
    json_error "IMDS_ISOLATION_MISSING" "Refusing to start workload because IMDSv2 container isolation is not active."
    exit 1
  fi

  # Memory capacity guard when running a side-by-side candidate over an active container
  local mem_total_mb mem_avail_mb container_mem_mb
  mem_total_mb=$(awk '/MemTotal:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo "1024")
  mem_avail_mb=$(awk '/MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo "512")
  if [ "$mem_total_mb" -ge 3500 ]; then
    container_mem_mb=1024
  elif [ "$mem_total_mb" -ge 1700 ]; then
    container_mem_mb=512
  else
    container_mem_mb=384
  fi

  if [ -n "$active_container" ] && "$DOCKER_BIN" inspect -f '{{.State.Running}}' "$active_container" 2>/dev/null | grep -q true; then
    if [ "$mem_avail_mb" -lt 180 ]; then
      json_error "INSUFFICIENT_HOST_CAPACITY" "Available host memory (${mem_avail_mb} MiB) is too low to safely run a side-by-side candidate container while generation ${active_gen} is active. Stop the running app first or upgrade the EC2 instance type."
      exit 1
    fi
  fi

  # Choose alternating blue/green loopback port not currently bound by active container
  local host_port=18080 slot="BLUE"
  if [ "$active_host_port" = "18080" ]; then
    host_port=18081
    slot="GREEN"
  fi

  local short_proj
  short_proj=$(printf '%s' "$PROJECT_ID" | tr -d '-' | cut -c1-12)
  local candidate_name="df-app-${short_proj}-g${GENERATION}"

  local docker_cfg_dir="${RUN_DIR}/docker-cfg-${OP_ID}-$$"
  local env_file="${RUN_DIR}/env-${OP_ID}-$$.env"
  cleanup_ephemeral() {
    rm -rf "${docker_cfg_dir:-}" "${env_file:-}"
  }
  trap cleanup_ephemeral RETURN EXIT

  # Ephemeral ECR pull auth (never stored in ~/.docker/config.json)
  if [ -z "$TEST_SKIP_ECR_LOGIN" ]; then
    local ecr_registry="${IMAGE_REF%%/*}"
    mkdir -p "$docker_cfg_dir"
    chmod 0700 "$docker_cfg_dir"
    "$AWS_BIN" ecr get-authorization-token --region ap-south-1 --output text --query 'authorizationData[0].authorizationToken' \
      | base64 -d | cut -d: -f2 \
      | DOCKER_CONFIG="$docker_cfg_dir" "$DOCKER_BIN" login --username AWS --password-stdin "$ecr_registry" >/dev/null
    DOCKER_CONFIG="$docker_cfg_dir" "$DOCKER_BIN" pull "$IMAGE_REF" >/dev/null
    rm -rf "$docker_cfg_dir"
  fi

  # Verify pulled image architecture & digest
  local img_arch img_os
  img_arch=$("$DOCKER_BIN" image inspect --format '{{.Architecture}}' "$IMAGE_REF" 2>/dev/null || echo "")
  img_os=$("$DOCKER_BIN" image inspect --format '{{.Os}}' "$IMAGE_REF" 2>/dev/null || echo "")
  if [ "$img_arch" != "amd64" ] || [ "$img_os" != "linux" ]; then
    json_error "INCOMPATIBLE_IMAGE_ARCHITECTURE" "Pulled image platform ${img_os}/${img_arch} is incompatible with linux/amd64 EC2 host."
    exit 1
  fi

  # Retrieve runtime environment variables just-in-time (never for REACT_VITE)
  : > "$env_file"
  chmod 0600 "$env_file"
  if [ "$APP_FRAMEWORK" != "REACT_VITE" ] && [ "$ENV_PARAM_PATH" != "none" ] && [ -n "$ENV_PARAM_PATH" ]; then
    "$AWS_BIN" ssm get-parameter --name "$ENV_PARAM_PATH" --with-decryption --query 'Parameter.Value' --output text > "$env_file"
    chmod 0600 "$env_file"
  fi

  "$DOCKER_BIN" rm -f "$candidate_name" >/dev/null 2>&1 || true

  local container_id
  container_id=$("$DOCKER_BIN" run -d \
    --name "$candidate_name" \
    --network df_app_net \
    -p "127.0.0.1:${host_port}:${INTERNAL_PORT}" \
    --restart unless-stopped \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --pids-limit=256 \
    --memory="${container_mem_mb}m" \
    --cpus="1.0" \
    --log-driver=json-file \
    --log-opt max-size=10m \
    --log-opt max-file=3 \
    --label deployforge.managed=true \
    --label "deployforge.project_id=${PROJECT_ID}" \
    --label "deployforge.generation=${GENERATION}" \
    --label "deployforge.slot=${slot}" \
    --label "deployforge.release_marker=${RELEASE_MARKER}" \
    --env-file "$env_file" \
    "$IMAGE_REF")

  # Immediately shred ephemeral env file after container start
  rm -f "$env_file"

  # Bounded candidate health check on loopback upstream (2 consecutive successes)
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SEC ))
  local probe_status="000"
  local consecutive_ok=0
  local healthy="false"
  while [ "$(date +%s)" -le "$deadline" ]; do
    local is_running
    is_running=$("$DOCKER_BIN" inspect -f '{{.State.Running}}' "$candidate_name" 2>/dev/null || echo "false")
    if [ "$is_running" != "true" ]; then
      local exit_code
      exit_code=$("$DOCKER_BIN" inspect -f '{{.State.ExitCode}}' "$candidate_name" 2>/dev/null || echo "1")
      "$DOCKER_BIN" rm -f "$candidate_name" >/dev/null 2>&1 || true
      json_error "CONTAINER_EXITED" "Candidate container exited prematurely with exit code ${exit_code}."
      exit 1
    fi

    local probe_out
    probe_out=$(probe_http_local "$host_port" "$HEALTH_PATH" "")
    probe_status="${probe_out%%:*}"
    if [ "$probe_status" -ge 200 ] && [ "$probe_status" -lt 400 ]; then
      consecutive_ok=$((consecutive_ok + 1))
      if [ "$consecutive_ok" -ge 2 ]; then
        healthy="true"
        break
      fi
    else
      consecutive_ok=0
    fi
    sleep 1
  done

  if [ "$healthy" != "true" ]; then
    local diag="Candidate health check failed on ${HEALTH_PATH} (port ${INTERNAL_PORT}, HTTP ${probe_status})."
    if check_container_loopback_bind "$candidate_name" "$INTERNAL_PORT"; then
      diag="Application process is listening on 127.0.0.1:${INTERNAL_PORT} inside the container instead of 0.0.0.0:${INTERNAL_PORT}, so host Nginx cannot reach it."
    fi
    "$DOCKER_BIN" rm -f "$candidate_name" >/dev/null 2>&1 || true
    json_error "CANDIDATE_UNHEALTHY" "$diag"
    exit 1
  fi

  # Atomic Nginx switch + reload + release marker verification + bounded stabilization
  if ! write_active_nginx_conf "$host_port" "$RELEASE_MARKER" "$GENERATION"; then
    "$DOCKER_BIN" rm -f "$candidate_name" >/dev/null 2>&1 || true
    json_error "NGINX_RELOAD_FAILED" "Nginx configuration validation or reload failed; previous release preserved."
    exit 1
  fi

  local nginx_probe nginx_status marker_ok
  nginx_probe=$(verify_nginx_route_with_retry "$HEALTH_PATH" "$RELEASE_MARKER" || true)
  nginx_status="${nginx_probe%%:*}"
  marker_ok="${nginx_probe#*:}"
  if [ "$nginx_status" -lt 200 ] || [ "$nginx_status" -ge 400 ] || [ "$marker_ok" != "true" ]; then
    restore_nginx_backup
    "$DOCKER_BIN" rm -f "$candidate_name" >/dev/null 2>&1 || true
    json_error "NGINX_ROUTE_VERIFY_FAILED" "Nginx route verification failed (HTTP ${nginx_status}, marker=${marker_ok}); restored previous route."
    exit 1
  fi

  # Bounded post-switch stabilization check while previous container remains ready to serve
  local stab_i=0
  while [ "$stab_i" -lt "$STABILIZE_PROBES" ]; do
    local stab_probe stab_status stab_marker
    stab_probe=$(probe_http_local 80 "$HEALTH_PATH" "$RELEASE_MARKER")
    stab_status="${stab_probe%%:*}"
    stab_marker="${stab_probe#*:}"
    if [ "$stab_status" -lt 200 ] || [ "$stab_status" -ge 400 ] || [ "$stab_marker" != "true" ]; then
      restore_nginx_backup
      "$DOCKER_BIN" rm -f "$candidate_name" >/dev/null 2>&1 || true
      json_error "POST_SWITCH_STABILIZATION_FAILED" "Candidate failed stabilization probe after switch (HTTP ${stab_status}, marker=${stab_marker}); previous release restored."
      exit 1
    fi
    stab_i=$((stab_i + 1))
    [ "$stab_i" -lt "$STABILIZE_PROBES" ] && sleep 1
  done

  # Gracefully drain active generation container (keep stopped for quick audit/slot tracking) and remove older containers
  local old_containers
  old_containers=$("$DOCKER_BIN" ps -aq --filter "label=deployforge.project_id=${PROJECT_ID}" --filter "label=deployforge.managed=true" || true)
  for cid in $old_containers; do
    local c_gen
    c_gen=$("$DOCKER_BIN" inspect -f '{{index .Config.Labels "deployforge.generation"}}' "$cid" 2>/dev/null || echo "")
    if [ "$c_gen" = "$active_gen" ] && [ "$active_gen" != "0" ]; then
      "$DOCKER_BIN" stop -t 10 "$cid" >/dev/null 2>&1 || true
    elif [ "$c_gen" != "$GENERATION" ]; then
      "$DOCKER_BIN" rm -f "$cid" >/dev/null 2>&1 || true
    fi
  done

  local now_iso
  now_iso=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  local new_state
  new_state=$(jq -n \
    --arg projectId "$PROJECT_ID" \
    --argjson activeGeneration "$GENERATION" \
    --arg activeSlot "$slot" \
    --arg lastOperationId "$OP_ID" \
    --arg activeContainerId "$container_id" \
    --arg activeContainerName "$candidate_name" \
    --argjson activeHostPort "$host_port" \
    --argjson internalPort "$INTERNAL_PORT" \
    --arg healthPath "$HEALTH_PATH" \
    --arg activeImageRef "$IMAGE_REF" \
    --arg activeReleaseMarker "$RELEASE_MARKER" \
    --arg status "RUNNING" \
    --arg updatedAt "$now_iso" \
    '{
      projectId: $projectId,
      activeGeneration: $activeGeneration,
      activeSlot: $activeSlot,
      lastOperationId: $lastOperationId,
      activeContainerId: $activeContainerId,
      activeContainerName: $activeContainerName,
      activeHostPort: $activeHostPort,
      internalPort: $internalPort,
      healthPath: $healthPath,
      activeImageRef: $activeImageRef,
      activeReleaseMarker: $activeReleaseMarker,
      status: $status,
      updatedAt: $updatedAt
    }')
  write_state_json "$new_state"

  local result_json
  result_json=$(jq -n \
    --arg containerId "$container_id" \
    --arg containerName "$candidate_name" \
    --arg slot "$slot" \
    --arg imageRef "$IMAGE_REF" \
    --arg releaseMarker "$RELEASE_MARKER" \
    --argjson generation "$GENERATION" \
    --argjson hostPort "$host_port" \
    --argjson httpStatus "$nginx_status" \
    '{
      ok: true,
      action: "deploy",
      status: "RUNNING",
      generation: $generation,
      slot: $slot,
      containerId: $containerId,
      containerName: $containerName,
      imageRef: $imageRef,
      releaseMarker: $releaseMarker,
      hostPort: $hostPort,
      httpStatus: $httpStatus,
      nginxVerified: true
    }')
  save_completed_op "$result_json"
  printf '%s\n' "$result_json"
}

do_stop() {
  local state_json active_gen active_container
  state_json=$(read_state_json)
  active_gen=$(printf '%s' "$state_json" | jq -r '.activeGeneration // 0')
  active_container=$(printf '%s' "$state_json" | jq -r '.activeContainerName // ""')

  if [ "$GENERATION" -lt "$active_gen" ]; then
    json_error "STALE_GENERATION" "Requested generation ${GENERATION} is older than active generation ${active_gen}."
    exit 1
  fi

  write_closed_nginx_conf "stopped"
  if [ -n "$active_container" ]; then
    "$DOCKER_BIN" stop -t 10 "$active_container" >/dev/null 2>&1 || true
  fi

  local now_iso
  now_iso=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  local next_state
  next_state=$(printf '%s' "$state_json" | jq --arg status "STOPPED" --arg op "$OP_ID" --arg updated "$now_iso" \
    '.status=$status | .lastOperationId=$op | .updatedAt=$updated')
  write_state_json "$next_state"

  local result_json
  result_json=$(jq -n --arg containerName "$active_container" --argjson generation "$active_gen" \
    '{ok:true,action:"stop",status:"STOPPED",generation:$generation,containerName:$containerName}')
  save_completed_op "$result_json"
  printf '%s\n' "$result_json"
}

do_start_or_restart() {
  local mode="$1"
  local state_json active_gen active_container active_host_port health_path release_marker
  state_json=$(read_state_json)
  active_gen=$(printf '%s' "$state_json" | jq -r '.activeGeneration // 0')
  active_container=$(printf '%s' "$state_json" | jq -r '.activeContainerName // ""')
  active_host_port=$(printf '%s' "$state_json" | jq -r '.activeHostPort // 18080')
  health_path=$(printf '%s' "$state_json" | jq -r '.healthPath // "/"')
  release_marker=$(printf '%s' "$state_json" | jq -r '.activeReleaseMarker // "none"')

  if [ "$GENERATION" -lt "$active_gen" ]; then
    json_error "STALE_GENERATION" "Requested generation ${GENERATION} is older than active generation ${active_gen}."
    exit 1
  fi
  if [ -z "$active_container" ] || ! "$DOCKER_BIN" inspect "$active_container" >/dev/null 2>&1; then
    json_error "CONTAINER_NOT_FOUND" "No deployed container exists on host to ${mode}."
    exit 1
  fi

  if [ "$mode" = "start" ]; then
    "$DOCKER_BIN" start "$active_container" >/dev/null
  else
    "$DOCKER_BIN" restart -t 10 "$active_container" >/dev/null
  fi

  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SEC ))
  local probe_status="000"
  local healthy="false"
  while [ "$(date +%s)" -le "$deadline" ]; do
    local probe_out
    probe_out=$(probe_http_local "$active_host_port" "$health_path" "")
    probe_status="${probe_out%%:*}"
    if [ "$probe_status" -ge 200 ] && [ "$probe_status" -lt 400 ]; then
      healthy="true"
      break
    fi
    sleep 1
  done

  if [ "$healthy" != "true" ]; then
    json_error "CONTAINER_UNHEALTHY" "Container did not respond healthy after ${mode} (HTTP ${probe_status})."
    exit 1
  fi

  if ! write_active_nginx_conf "$active_host_port" "$release_marker" "$active_gen"; then
    json_error "NGINX_RELOAD_FAILED" "Nginx configuration reload failed during ${mode}."
    exit 1
  fi

  local nginx_probe nginx_status marker_ok
  nginx_probe=$(verify_nginx_route_with_retry "$health_path" "$release_marker" || true)
  nginx_status="${nginx_probe%%:*}"
  marker_ok="${nginx_probe#*:}"
  if [ "$nginx_status" -lt 200 ] || [ "$nginx_status" -ge 400 ] || [ "$marker_ok" != "true" ]; then
    restore_nginx_backup
    json_error "NGINX_ROUTE_VERIFY_FAILED" "Nginx verification failed after ${mode} (HTTP ${nginx_status}, marker=${marker_ok})."
    exit 1
  fi

  local now_iso
  now_iso=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  local next_state
  next_state=$(printf '%s' "$state_json" | jq --arg status "RUNNING" --arg op "$OP_ID" --arg updated "$now_iso" \
    '.status=$status | .lastOperationId=$op | .updatedAt=$updated')
  write_state_json "$next_state"

  local result_json
  result_json=$(jq -n \
    --arg action "$mode" \
    --arg containerName "$active_container" \
    --arg releaseMarker "$release_marker" \
    --argjson generation "$active_gen" \
    --argjson httpStatus "$nginx_status" \
    '{ok:true,action:$action,status:"RUNNING",generation:$generation,containerName:$containerName,releaseMarker:$releaseMarker,httpStatus:$httpStatus,nginxVerified:true}')
  save_completed_op "$result_json"
  printf '%s\n' "$result_json"
}

do_remove() {
  local state_json active_gen
  state_json=$(read_state_json)
  active_gen=$(printf '%s' "$state_json" | jq -r '.activeGeneration // 0')
  if [ "$GENERATION" -lt "$active_gen" ]; then
    json_error "STALE_GENERATION" "Requested generation ${GENERATION} is older than active generation ${active_gen}."
    exit 1
  fi

  write_closed_nginx_conf "removed" || true

  local containers
  containers=$("$DOCKER_BIN" ps -aq --filter "label=deployforge.project_id=${PROJECT_ID}" --filter "label=deployforge.managed=true" || true)
  for cid in $containers; do
    "$DOCKER_BIN" rm -f "$cid" >/dev/null 2>&1 || true
  done

  rm -rf "${RUN_DIR}/env-"* "${RUN_DIR}/docker-cfg-"* 2>/dev/null || true

  local now_iso
  now_iso=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  local removed_state
  removed_state=$(jq -n --arg projectId "$PROJECT_ID" --argjson activeGeneration "$active_gen" --arg op "$OP_ID" --arg updated "$now_iso" \
    '{projectId:$projectId,activeGeneration:$activeGeneration,lastOperationId:$op,status:"REMOVED",updatedAt:$updated}')
  write_state_json "$removed_state"

  local result_json
  result_json=$(jq -n --argjson generation "$active_gen" '{ok:true,action:"remove",status:"REMOVED",generation:$generation}')
  save_completed_op "$result_json"
  printf '%s\n' "$result_json"
}

do_status() {
  local state_json active_gen active_container active_host_port health_path release_marker active_image
  state_json=$(read_state_json)
  active_gen=$(printf '%s' "$state_json" | jq -r '.activeGeneration // 0')
  active_container=$(printf '%s' "$state_json" | jq -r '.activeContainerName // ""')
  active_host_port=$(printf '%s' "$state_json" | jq -r '.activeHostPort // 0')
  health_path=$(printf '%s' "$state_json" | jq -r '.healthPath // "/"')
  release_marker=$(printf '%s' "$state_json" | jq -r '.activeReleaseMarker // "none"')
  active_image=$(printf '%s' "$state_json" | jq -r '.activeImageRef // ""')

  local running="false" container_id="" nginx_status="0" marker_ok="false" imds_blocked="false"
  if [ -n "$active_container" ]; then
    running=$("$DOCKER_BIN" inspect -f '{{.State.Running}}' "$active_container" 2>/dev/null || echo "false")
    container_id=$("$DOCKER_BIN" inspect -f '{{.Id}}' "$active_container" 2>/dev/null || echo "")
  fi
  if [ "$running" = "true" ] && [ "$active_host_port" -gt 0 ]; then
    local probe_out
    probe_out=$(probe_http_local 80 "$health_path" "$release_marker")
    nginx_status="${probe_out%%:*}"
    marker_ok="${probe_out#*:}"
  fi
  if check_imds_isolation; then
    imds_blocked="true"
  fi

  jq -n \
    --arg status "$(printf '%s' "$state_json" | jq -r '.status // "NOT_DEPLOYED"')" \
    --argjson generation "$active_gen" \
    --arg containerName "$active_container" \
    --arg containerId "$container_id" \
    --arg imageRef "$active_image" \
    --arg releaseMarker "$release_marker" \
    --argjson containerRunning "$running" \
    --argjson nginxHttpStatus "${nginx_status:-0}" \
    --argjson nginxMarkerMatch "$marker_ok" \
    --argjson imdsBlocked "$imds_blocked" \
    '{
      ok: true,
      action: "status",
      status: $status,
      generation: $generation,
      containerName: $containerName,
      containerId: $containerId,
      imageRef: $imageRef,
      releaseMarker: $releaseMarker,
      containerRunning: $containerRunning,
      nginxHttpStatus: $nginxHttpStatus,
      nginxMarkerMatch: $nginxMarkerMatch,
      imdsBlocked: $imdsBlocked
    }'
}

do_logs() {
  local state_json active_container
  state_json=$(read_state_json)
  active_container=$(printf '%s' "$state_json" | jq -r '.activeContainerName // ""')
  if [ -z "$active_container" ] || ! "$DOCKER_BIN" inspect "$active_container" >/dev/null 2>&1; then
    jq -n '{ok:true,action:"logs",entries:[]}'
    return
  fi

  local entries
  entries=$("$DOCKER_BIN" logs --tail "$LOG_TAIL" --timestamps "$active_container" 2>&1 | head -c 32768 | jq -R -s 'split("\n") | map(select(length > 0)) | .[-200:]')
  jq -n --arg containerName "$active_container" --argjson entries "$entries" \
    '{ok:true,action:"logs",containerName:$containerName,entries:$entries}'
}

validate_inputs

exec 9>"$LOCK_FILE"
if ! flock -w 30 9; then
  json_error "HOST_LOCK_TIMEOUT" "Timed out waiting for host deployment lock."
  exit 1
fi

if [ "$OP_ID" != "none" ] && [ -f "${STATE_DIR}/completed-ops/${OP_ID}.json" ]; then
  cat "${STATE_DIR}/completed-ops/${OP_ID}.json"
  exit 0
fi

case "$ACTION" in
  bootstrap_check) do_bootstrap_check ;;
  deploy)          do_deploy ;;
  stop)            do_stop ;;
  start)           do_start_or_restart "start" ;;
  restart)         do_start_or_restart "restart" ;;
  remove)          do_remove ;;
  status)          do_status ;;
  logs)            do_logs ;;
esac
