pipeline {
    agent {
        label 'deployforge-platform-release'
    }

    parameters {
        string(name: 'DF_RELEASE_BRANCH', defaultValue: 'main', description: 'Protected DeployForge platform branch (main)')
        string(name: 'DF_TARGET_COMMIT_SHA', defaultValue: '', description: 'Optional pinned 40-char Git commit SHA to enforce')
        booleanParam(name: 'DF_PUBLISH_IMAGES', defaultValue: false, description: 'Prompt for operator approval to promote scanned quarantine digests to df-platform-release')
        booleanParam(name: 'DF_DEPLOY_STAGING', defaultValue: false, description: 'Prompt for separate operator approval to deploy verified manifest to isolated local staging (9081/9083)')
        booleanParam(name: 'DF_INCLUDE_OPTIONAL_AWS_WORKERS', defaultValue: false, description: 'Also build and scan optional infra-worker and aws-runtime-worker images')
        booleanParam(name: 'DF_RUN_DB_INTEGRATION', defaultValue: false, description: 'Run PostgreSQL/Redis integration tests against configured isolated CI test endpoints')
    }

    options {
        timestamps()
        disableConcurrentBuilds()
        timeout(time: 45, unit: 'MINUTES')
        buildDiscarder(logRotator(numToKeepStr: '25', artifactNumToKeepStr: '15'))
    }

    environment {
        DF_PLATFORM_REPO_URL = 'https://github.com/Scorpion950/DeployForge.git'
        BUILDKIT_ADDR = 'tcp://buildkit:1234'
        REGISTRY_HOST = 'registry:5000'
        TRIVY_CACHE_DIR = '/var/cache/trivy'
        STAGING_DEPLOYER_URL = 'http://host.docker.internal:4030'
        STAGING_DEPLOYER_TOKEN_FILE = '/run/secrets/jenkins/staging_deployer_token'
        DF_TRIVY_FAIL_ON_CRITICAL = 'true'
        DF_TRIVY_MAX_HIGH = '-1'
    }

    stages {
        stage('Checkout & Verify Protected Revision') {
            steps {
                script {
                    def branch = params.DF_RELEASE_BRANCH.trim()
                    if (branch != 'main') {
                        error("Blocked: DF_RELEASE_BRANCH '${branch}' is outside the protected platform allowlist ('main').")
                    }
                    if (params.DF_DEPLOY_STAGING == true && params.DF_PUBLISH_IMAGES != true) {
                        error('Blocked: DF_DEPLOY_STAGING=true requires DF_PUBLISH_IMAGES=true so only published immutable digests are promoted to staging.')
                    }
                    def pinned = params.DF_TARGET_COMMIT_SHA.trim().toLowerCase()
                    if (pinned && !(pinned ==~ /^[0-9a-f]{40}$/)) {
                        error('Blocked: DF_TARGET_COMMIT_SHA must be blank or a full 40-character commit SHA.')
                    }

                    sh '''
                        set -eu
                        rm -rf "${WORKSPACE}/src" "${WORKSPACE}/release-reports"
                        mkdir -p "${WORKSPACE}/src" "${WORKSPACE}/release-reports"
                        git clone --branch "${DF_RELEASE_BRANCH}" --single-branch --depth 50 "${DF_PLATFORM_REPO_URL}" "${WORKSPACE}/src"
                        cd "${WORKSPACE}/src"
                        RESOLVED_SHA=$(git rev-parse HEAD)
                        if [ -n "${DF_TARGET_COMMIT_SHA:-}" ]; then
                            TARGET_LOWER=$(printf '%s' "${DF_TARGET_COMMIT_SHA}" | tr '[:upper:]' '[:lower:]')
                            if [ "${RESOLVED_SHA}" != "${TARGET_LOWER}" ]; then
                                echo "Revision mismatch: expected ${TARGET_LOWER}, got ${RESOLVED_SHA}" >&2
                                exit 1
                            fi
                        fi
                        git checkout --detach "${RESOLVED_SHA}"
                        VERIFY_SHA=$(git rev-parse HEAD)
                        if [ "${VERIFY_SHA}" != "${RESOLVED_SHA}" ] || [ -n "$(git status --porcelain)" ]; then
                            echo "Working tree dirty or revision altered after detached checkout." >&2
                            exit 1
                        fi
                        printf '%s' "${VERIFY_SHA}" > "${WORKSPACE}/release-commit-sha.txt"
                        echo "[DF_PLATFORM] Verified clean revision ${VERIFY_SHA} on branch ${DF_RELEASE_BRANCH}"
                    '''
                    env.RESOLVED_COMMIT_SHA = readFile("${WORKSPACE}/release-commit-sha.txt").trim()
                }
            }
        }

        stage('Install, Compile & Quality Gates') {
            steps {
                sh '''
                    set -eu
                    cd "${WORKSPACE}/src"
                    node -v
                    pnpm -v
                    pnpm install --frozen-lockfile
                    pnpm --filter @deployforge/contracts build
                    pnpm --filter @deployforge/database build
                    pnpm lint
                    pnpm typecheck
                    pnpm --filter @deployforge/web build
                    node --check runtime-runner/server.mjs
                    node --check smoke-runner/server.mjs
                    node --check staging-deployer/server.mjs
                    node --check scripts/release/release-manifest.mjs
                    node --check scripts/release/run-trivy-gate.mjs
                    node --check scripts/release/check-updates.mjs
                    node --check scripts/tests/platform-regression.test.mjs
                    node --check scripts/benchmarks/run-benchmarks.mjs
                    sh -n infra/host-runtime/df-runtime-helper.sh
                '''
            }
        }

        stage('Isolated Unit & Acceptance Verification') {
            steps {
                sh '''
                    set -eu
                    cd "${WORKSPACE}/src"
                    export CI=true
                    export INFRA_AWS_ENABLED=false
                    export AWS_RUNTIME_ENABLED=false
                    export CLOUDWATCH_METRICS_ENABLED=false
                    export CLOUDWATCH_LOGS_ENABLED=false
                    export GITHUB_WEBHOOK_SECRET=""

                    pnpm --filter @deployforge/worker exec vitest run test/build-unit.spec.ts
                    pnpm --filter @deployforge/infra-worker exec vitest run test/infra-worker.spec.ts
                    pnpm --filter @deployforge/aws-runtime-worker exec vitest run test/cloudwatch-monitoring.spec.ts test/aws-rollback.spec.ts
                    pnpm --filter @deployforge/web exec vitest run
                    node scripts/tests/platform-regression.test.mjs
                    if command -v pwsh >/dev/null 2>&1 || command -v powershell.exe >/dev/null 2>&1; then
                        node scripts/tests/upgrade-script.test.mjs
                    else
                        node --check scripts/tests/upgrade-script.test.mjs
                        echo "[DF_PLATFORM] Skipping Windows PowerShell upgrade-script test on Linux agent; syntax verified."
                    fi

                    if [ "${DF_RUN_DB_INTEGRATION}" = "true" ]; then
                        if [ -z "${DF_CI_DATABASE_URL:-}" ] || [ -z "${DF_CI_REDIS_URL:-}" ]; then
                            echo "Fail closed: DF_RUN_DB_INTEGRATION=true requires isolated DF_CI_DATABASE_URL and DF_CI_REDIS_URL." >&2
                            exit 1
                        fi
                        if printf '%s' "${DF_CI_DATABASE_URL}" | grep -q 'deployforge_dev'; then
                            echo "Refusing to run CI database tests against deployforge_dev." >&2
                            exit 1
                        fi
                        export DATABASE_URL="${DF_CI_DATABASE_URL}"
                        export REDIS_URL="${DF_CI_REDIS_URL}"
                        export SESSION_SECRET="${DF_CI_SESSION_SECRET:-ci-ephemeral-session-secret-0123456789abcdef}"
                        export APP_ENCRYPTION_KEY="${DF_CI_ENCRYPTION_KEY:-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef}"
                        export CREDENTIAL_ENCRYPTION_KEY="${DF_CI_CRED_KEY:-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef}"
                        export APP_ORIGIN="http://localhost:9081,http://127.0.0.1:9081"
                        export AUTH_COOKIE_SECURE=false
                        export INFRA_OPERATOR_EMAILS="operator@deployforge.test"

                        pnpm --filter @deployforge/database exec prisma migrate deploy --config=./prisma.config.mjs --schema=./prisma/schema.prisma
                        pnpm --filter @deployforge/api exec vitest run test/security-monitoring.spec.ts test/blue-green-webhook.spec.ts test/upgrade-and-isolation.spec.ts
                        pnpm --filter @deployforge/worker exec vitest run test/blue-green-recovery.spec.ts test/runtime-orchestrator.spec.ts test/staging-isolation.spec.ts
                    fi
                '''
            }
        }

        stage('Build Quarantined First-Party Images (BuildKit)') {
            steps {
                sh '''
                    set -eu
                    cd "${WORKSPACE}/src"
                    SHORT_SHA=$(printf '%.12s' "${RESOLVED_COMMIT_SHA}")
                    Q_TAG="q-${SHORT_SHA}-b${BUILD_NUMBER}"
                    mkdir -p "${WORKSPACE}/quarantine"

                    build_component() {
                        COMP="$1"
                        DOCKERFILE_REL="$2"
                        TARGET_STAGE="$3"
                        REPO="df-platform-quarantine/${COMP}"
                        Q_IMAGE="${REGISTRY_HOST}/${REPO}:${Q_TAG}"
                        META="${WORKSPACE}/quarantine/${COMP}-meta.json"

                        echo "[DF_PLATFORM] Building ${COMP} (${DOCKERFILE_REL}${TARGET_STAGE:+ target=${TARGET_STAGE}}) -> ${Q_IMAGE}"
                        if [ -n "${TARGET_STAGE}" ]; then
                            buildctl --addr "${BUILDKIT_ADDR}" build \
                                --progress=plain \
                                --frontend dockerfile.v0 \
                                --opt "platform=linux/amd64" \
                                --opt "target=${TARGET_STAGE}" \
                                --local "context=${WORKSPACE}/src" \
                                --local "dockerfile=${WORKSPACE}/src/$(dirname "${DOCKERFILE_REL}")" \
                                --opt "filename=$(basename "${DOCKERFILE_REL}")" \
                                --opt "label:org.opencontainers.image.revision=${RESOLVED_COMMIT_SHA}" \
                                --opt "label:deployforge.platform_component=${COMP}" \
                                --output "type=image,name=${Q_IMAGE},push=true,registry.insecure=true" \
                                --metadata-file "${META}"
                        else
                            buildctl --addr "${BUILDKIT_ADDR}" build \
                                --progress=plain \
                                --frontend dockerfile.v0 \
                                --opt "platform=linux/amd64" \
                                --local "context=${WORKSPACE}/src" \
                                --local "dockerfile=${WORKSPACE}/src/$(dirname "${DOCKERFILE_REL}")" \
                                --opt "filename=$(basename "${DOCKERFILE_REL}")" \
                                --opt "label:org.opencontainers.image.revision=${RESOLVED_COMMIT_SHA}" \
                                --opt "label:deployforge.platform_component=${COMP}" \
                                --output "type=image,name=${Q_IMAGE},push=true,registry.insecure=true" \
                                --metadata-file "${META}"
                        fi

                        DIGEST=$(jq -r '."containerimage.digest" // empty' "${META}")
                        if [ -z "${DIGEST}" ]; then
                            echo "BuildKit produced no digest for ${COMP}" >&2
                            exit 1
                        fi
                        printf '%s' "${DIGEST}" > "${WORKSPACE}/quarantine/${COMP}.digest"
                    }

                    build_component "migrate" "apps/api/Dockerfile" "migrate"
                    build_component "api" "apps/api/Dockerfile" "runtime"
                    build_component "worker" "apps/worker/Dockerfile" "runtime"
                    build_component "web" "apps/web/Dockerfile" "runtime"
                    build_component "runtime-runner" "runtime-runner/Dockerfile" ""
                    build_component "smoke-runner" "smoke-runner/Dockerfile" ""

                    if [ "${DF_INCLUDE_OPTIONAL_AWS_WORKERS}" = "true" ]; then
                        build_component "infra-worker" "apps/infra-worker/Dockerfile" "runtime"
                        build_component "aws-runtime-worker" "apps/aws-runtime-worker/Dockerfile" "runtime"
                    fi
                '''
            }
        }

        stage('Trivy Security Gate & Pending Manifest') {
            steps {
                sh '''
                    set -eu
                    cd "${WORKSPACE}/src"
                    rm -rf "${WORKSPACE}/scans"
                    rm -f "${WORKSPACE}/release-reports/release-manifest.json" \
                          "${WORKSPACE}/release-reports/trivy-gate-summary.json" \
                          "${WORKSPACE}/release-manifest.json" \
                          "${WORKSPACE}/release-manifest.sha256"
                    mkdir -p "${WORKSPACE}/scans" "${WORKSPACE}/release-reports"

                    COMPONENTS="migrate api worker web runtime-runner smoke-runner"
                    if [ "${DF_INCLUDE_OPTIONAL_AWS_WORKERS}" = "true" ]; then
                        COMPONENTS="${COMPONENTS} infra-worker aws-runtime-worker"
                    fi

                    trivy --version
                    trivy image --download-db-only --no-progress --cache-dir "${TRIVY_CACHE_DIR}"

                    for COMP in ${COMPONENTS}; do
                        DIGEST=$(cat "${WORKSPACE}/quarantine/${COMP}.digest")
                        Q_REF="${REGISTRY_HOST}/df-platform-quarantine/${COMP}@${DIGEST}"
                        REPORT="${WORKSPACE}/scans/${COMP}-trivy.json"
                        META_STATUS="${WORKSPACE}/scans/${COMP}-exec.json"
                        rm -f "${REPORT}" "${META_STATUS}"

                        echo "[DF_PLATFORM] Scanning ${Q_REF}..."
                        set +e
                        trivy image \
                            --insecure \
                            --no-progress \
                            --cache-dir "${TRIVY_CACHE_DIR}" \
                            --timeout 300s \
                            --format json \
                            --output "${REPORT}" \
                            "${Q_REF}"
                        EXIT_CODE=$?
                        set -e

                        jq -n \
                            --arg comp "${COMP}" \
                            --arg digest "${DIGEST}" \
                            --arg ref "${Q_REF}" \
                            --argjson exitCode "${EXIT_CODE}" \
                            '{component:$comp,digest:$digest,quarantineReference:$ref,exitCode:$exitCode}' \
                            > "${META_STATUS}"
                    done

                    export DF_GATE_COMPONENTS="${COMPONENTS}"
                    node ./scripts/release/run-trivy-gate.mjs
                    cp "${WORKSPACE}/release-reports/release-manifest.json" "${WORKSPACE}/release-manifest.json"
                '''
            }
        }

        stage('Approve & Publish Immutable Release Digests') {
            when {
                expression { return params.DF_PUBLISH_IMAGES == true }
            }
            steps {
                script {
                    if (!fileExists("${WORKSPACE}/release-manifest.json") || !fileExists("${WORKSPACE}/release-manifest.sha256")) {
                        error('Blocked: verified release-manifest.json is missing; refusing to publish.')
                    }
                    def manifestSha = readFile("${WORKSPACE}/release-manifest.sha256").trim()
                    input(
                        id: 'approve-publish',
                        message: "Publish verified images for commit ${env.RESOLVED_COMMIT_SHA.take(12)} (manifest sha256:${manifestSha.take(12)}) from quarantine to df-platform-release?",
                        submitter: 'df_admin',
                        ok: 'Publish Release Digests'
                    )
                    sh '''
                        set -eu
                        SHORT_SHA=$(printf '%.12s' "${RESOLVED_COMMIT_SHA}")
                        REL_TAG="rel-${SHORT_SHA}-b${BUILD_NUMBER}"

                        jq -e '.images | length > 0 and all(.[]; .scan.completed == true and .scan.policyOutcome == "PASSED" and .scan.criticalCount == 0)' "${WORKSPACE}/release-manifest.json" >/dev/null

                        for COMP in $(jq -r '.images | keys[]' "${WORKSPACE}/release-manifest.json"); do
                            EXPECTED_DIGEST=$(jq -r --arg comp "${COMP}" '.images[$comp].digest' "${WORKSPACE}/release-manifest.json")
                            SRC_REF="docker://${REGISTRY_HOST}/df-platform-quarantine/${COMP}@${EXPECTED_DIGEST}"
                            DST_REF="docker://${REGISTRY_HOST}/df-platform-release/${COMP}:${REL_TAG}"

                            echo "[DF_PLATFORM] Promoting immutable digest ${EXPECTED_DIGEST} -> ${DST_REF}"
                            skopeo copy --all --src-tls-verify=false --dest-tls-verify=false "${SRC_REF}" "${DST_REF}"

                            DEST_DIGEST="sha256:$(skopeo inspect --raw --tls-verify=false "docker://${REGISTRY_HOST}/df-platform-release/${COMP}:${REL_TAG}" | sha256sum | awk '{print $1}')"
                            if [ "${DEST_DIGEST}" != "${EXPECTED_DIGEST}" ]; then
                                echo "Digest verification mismatch after publication for ${COMP}: expected ${EXPECTED_DIGEST}, got ${DEST_DIGEST}" >&2
                                exit 1
                            fi
                            ARCH=$(skopeo inspect --tls-verify=false "docker://${REGISTRY_HOST}/df-platform-release/${COMP}@${EXPECTED_DIGEST}" | jq -r '.Architecture')
                            if [ "${ARCH}" != "amd64" ]; then
                                echo "Unexpected platform Architecture=${ARCH} for ${COMP}" >&2
                                exit 1
                            fi
                        done
                        printf '%s\n' "${REL_TAG}" > "${WORKSPACE}/release-reports/published-images.marker"
                    '''
                }
            }
        }

        stage('Approve & Promote to Isolated Local Staging') {
            when {
                allOf {
                    expression { return params.DF_PUBLISH_IMAGES == true }
                    expression { return params.DF_DEPLOY_STAGING == true }
                }
            }
            steps {
                script {
                    if (!fileExists("${WORKSPACE}/release-reports/published-images.marker")) {
                        error('Blocked: staging promotion requires completed release image publication.')
                    }
                    if (!fileExists("${WORKSPACE}/release-manifest.json") || !fileExists("${WORKSPACE}/release-manifest.sha256")) {
                        error('Blocked: verified release-manifest.json is missing; refusing to promote to staging.')
                    }
                    def manifestSha = readFile("${WORKSPACE}/release-manifest.sha256").trim()
                    input(
                        id: 'approve-staging-promote',
                        message: "Promote candidate manifest sha256:${manifestSha.take(12)} (commit ${env.RESOLVED_COMMIT_SHA.take(12)}) to isolated local staging (ports 9081/9083)?",
                        submitter: 'df_admin',
                        ok: 'Promote to Staging'
                    )
                    sh '''
                        { set +x; } 2>/dev/null
                        set -eu
                        if [ ! -r "${STAGING_DEPLOYER_TOKEN_FILE}" ]; then
                            echo "Staging deployer token missing at ${STAGING_DEPLOYER_TOKEN_FILE}." >&2
                            exit 1
                        fi
                        TOKEN=$(tr -d '\r\n' < "${STAGING_DEPLOYER_TOKEN_FILE}")
                        STATUS_CODE=$(curl -sS -o "${WORKSPACE}/release-reports/staging-promote-response.json" -w "%{http_code}" \
                            -X POST "${STAGING_DEPLOYER_URL}/api/staging/promote" \
                            -H "Content-Type: application/json" \
                            -H "Authorization: Bearer ${TOKEN}" \
                            --data-binary @"${WORKSPACE}/release-manifest.json")
                        unset TOKEN
                        cat "${WORKSPACE}/release-reports/staging-promote-response.json"
                        if [ "${STATUS_CODE}" -lt 200 ] || [ "${STATUS_CODE}" -ge 300 ]; then
                            echo "Staging promotion failed with HTTP ${STATUS_CODE}" >&2
                            exit 1
                        fi
                        jq -e '.ok == true and .manifest.status == "VERIFIED"' "${WORKSPACE}/release-reports/staging-promote-response.json" >/dev/null
                        echo ""
                        echo "[DF_PLATFORM] Staging promoter verified deployed digests and authenticated smoke flow."
                    '''
                }
            }
        }

        stage('Release Outcome & Verification Gate') {
            steps {
                script {
                    def imagesPublished = fileExists("${WORKSPACE}/release-reports/published-images.marker")
                    def stagingDeployed = fileExists("${WORKSPACE}/release-reports/staging-promote-response.json")
                    if (params.DF_PUBLISH_IMAGES == true && !imagesPublished) {
                        error('Release failed closed: DF_PUBLISH_IMAGES=true was requested, but image publication did not complete.')
                    }
                    if (params.DF_DEPLOY_STAGING == true && !stagingDeployed) {
                        error('Release failed closed: DF_DEPLOY_STAGING=true was requested, but staging deployment did not complete.')
                    }
                    def releaseMode = 'VERIFICATION_ONLY'
                    if (stagingDeployed) {
                        releaseMode = 'PUBLISHED_AND_DEPLOYED_STAGING'
                    } else if (imagesPublished) {
                        releaseMode = 'PUBLISHED_ONLY'
                    }
                    sh """
                        set -eu
                        jq -n \
                            --arg mode "${releaseMode}" \
                            --arg branch "${params.DF_RELEASE_BRANCH}" \
                            --arg commitSha "${env.RESOLVED_COMMIT_SHA}" \
                            --argjson requestedPublish ${params.DF_PUBLISH_IMAGES} \
                            --argjson requestedStaging ${params.DF_DEPLOY_STAGING} \
                            --argjson published ${imagesPublished} \
                            --argjson stagingDeployed ${stagingDeployed} \
                            '{releaseMode:\$mode,branch:\$branch,commitSha:\$commitSha,requestedPublish:\$requestedPublish,requestedStaging:\$requestedStaging,published:\$published,stagingDeployed:\$stagingDeployed}' \
                            > "\${WORKSPACE}/release-reports/release-outcome.json"
                        echo "[DF_PLATFORM] RELEASE_OUTCOME mode=${releaseMode} published=${imagesPublished} stagingDeployed=${stagingDeployed}"
                    """
                }
            }
        }
    }

    post {
        always {
            archiveArtifacts artifacts: 'release-reports/*.json, scans/*-trivy.json, scans/*-summary.json', allowEmptyArchive: true
            deleteDir()
        }
    }
}
