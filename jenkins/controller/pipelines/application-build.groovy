pipeline {
    agent {
        label 'deployforge-builder'
    }

    parameters {
        string(name: 'DF_BUILD_ID', defaultValue: '', description: 'Staged isolated build context UUID')
        string(name: 'DF_RUN_ID', defaultValue: '', description: 'DeployForge DeploymentRun UUID')
        string(name: 'DF_PROJECT_ID', defaultValue: '', description: 'DeployForge Project UUID')
        string(name: 'DF_CORRELATION_ID', defaultValue: '', description: 'Structured log correlation UUID')
        string(name: 'DF_ATTEMPT', defaultValue: '1', description: 'Build attempt number')
        string(name: 'DF_FRAMEWORK', defaultValue: 'NODE_SERVICE', description: 'Validated framework type')
        string(name: 'DF_IMAGE_REPO', defaultValue: '', description: 'Target registry repository')
        string(name: 'DF_IMAGE_TAG', defaultValue: '', description: 'Target immutable build tag')
        string(name: 'DF_BUILD_TIMEOUT_SEC', defaultValue: '600', description: 'Build stage timeout in seconds')
        string(name: 'DF_SCAN_TIMEOUT_SEC', defaultValue: '180', description: 'Trivy scan timeout in seconds')
        string(name: 'DF_MAX_IMAGE_BYTES', defaultValue: '1073741824', description: 'Max allowed image size in bytes')
    }

    options {
        timestamps()
        buildDiscarder(logRotator(numToKeepStr: '50'))
    }

    environment {
        BUILDKIT_ADDR = 'tcp://buildkit:1234'
        REGISTRY_HOST = 'registry:5000'
        STAGING_ROOT = '/var/deployforge-staging'
        TRIVY_CACHE_DIR = '/var/cache/trivy'
    }

    stages {
        stage('Prepare Isolated Workspace') {
            steps {
                script {
                    if (!(params.DF_BUILD_ID ==~ /^[0-9a-fA-F-]{36}$/)) {
                        error("Invalid DF_BUILD_ID parameter")
                    }
                    if (!(params.DF_IMAGE_REPO ==~ /^df-[0-9a-fA-F-]+$/)) {
                        error("Invalid DF_IMAGE_REPO parameter")
                    }
                    if (!(params.DF_IMAGE_TAG ==~ /^[a-zA-Z0-9._-]+$/)) {
                        error("Invalid DF_IMAGE_TAG parameter")
                    }
                    sh '''
                        set -eu
                        STAGED_DIR="${STAGING_ROOT}/${DF_BUILD_ID}"
                        if [ ! -f "${STAGED_DIR}/context.tar.gz" ] || [ ! -f "${STAGED_DIR}/manifest.json" ]; then
                            echo "[DF_STAGE:SOURCE_RETRIEVAL] Staged build context not found for ${DF_BUILD_ID}" >&2
                            exit 1
                        fi
                        rm -rf "${WORKSPACE}/ctx"
                        mkdir -p "${WORKSPACE}/ctx"
                        tar -xzf "${STAGED_DIR}/context.tar.gz" -C "${WORKSPACE}/ctx"
                        cp "${STAGED_DIR}/manifest.json" "${WORKSPACE}/manifest.json"
                        echo "[DF_STAGE:SOURCE_RETRIEVAL] Verified staged isolated context for run ${DF_RUN_ID} (correlation=${DF_CORRELATION_ID})"
                    '''
                }
            }
        }

        stage('Build OCI Image (BuildKit)') {
            steps {
                script {
                    def timeoutSec = params.DF_BUILD_TIMEOUT_SEC.toInteger()
                    if (timeoutSec < 10 || timeoutSec > 3600) {
                        error("DF_BUILD_TIMEOUT_SEC out of bounds")
                    }
                    timeout(time: timeoutSec, unit: 'SECONDS') {
                        sh '''
                            set -eu
                            DOCKERFILE_REL=$(jq -r '.dockerfileRelativePath' "${WORKSPACE}/manifest.json")
                            CONTEXT_REL=$(jq -r '.contextRelativePath' "${WORKSPACE}/manifest.json")
                            CONTEXT_DIR="${WORKSPACE}/ctx/${CONTEXT_REL}"
                            DOCKERFILE_FULL="${WORKSPACE}/ctx/${DOCKERFILE_REL}"
                            DOCKERFILE_DIR=$(dirname "${DOCKERFILE_FULL}")
                            DOCKERFILE_NAME=$(basename "${DOCKERFILE_FULL}")

                            if [ ! -d "${CONTEXT_DIR}" ] || [ ! -f "${DOCKERFILE_FULL}" ]; then
                                echo "[DF_STAGE:IMAGE_GENERATION] Missing validated context or Dockerfile in staged archive" >&2
                                exit 1
                            fi

                            IMAGE_NAME="${REGISTRY_HOST}/${DF_IMAGE_REPO}:${DF_IMAGE_TAG}"
                            echo "[DF_STAGE:IMAGE_GENERATION] Starting rootless BuildKit build for ${IMAGE_NAME}"
                            START_MS=$(date +%s%3N 2>/dev/null || echo $(( $(date +%s) * 1000 )))

                            set -- \
                                --progress=plain \
                                --frontend dockerfile.v0 \
                                --opt "platform=linux/amd64" \
                                --local "context=${CONTEXT_DIR}" \
                                --local "dockerfile=${DOCKERFILE_DIR}" \
                                --opt "filename=${DOCKERFILE_NAME}" \
                                --output "type=image,name=${IMAGE_NAME},push=true,registry.insecure=true" \
                                --metadata-file "${WORKSPACE}/buildkit-metadata.json"

                            for kv_b64 in $(jq -r '.publicBuildArgs // {} | to_entries[] | @base64' "${WORKSPACE}/manifest.json"); do
                                [ -z "${kv_b64}" ] && continue
                                decoded=$(printf '%s' "${kv_b64}" | base64 -d)
                                k=$(printf '%s' "${decoded}" | jq -r '.key')
                                v=$(printf '%s' "${decoded}" | jq -r '.value')
                                set -- "$@" --opt "build-arg:${k}=${v}"
                            done

                            buildctl --addr "${BUILDKIT_ADDR}" build "$@"

                            END_MS=$(date +%s%3N 2>/dev/null || echo $(( $(date +%s) * 1000 )))
                            DURATION_MS=$(( END_MS - START_MS ))
                            DIGEST=$(jq -r '."containerimage.digest" // empty' "${WORKSPACE}/buildkit-metadata.json")
                            if [ -z "${DIGEST}" ]; then
                                echo "[DF_STAGE:IMAGE_GENERATION] BuildKit did not output containerimage.digest" >&2
                                exit 1
                            fi

                            echo "${DIGEST}" > "${WORKSPACE}/image-digest.txt"
                            echo "${DURATION_MS}" > "${WORKSPACE}/build-duration-ms.txt"
                            echo "[DF_STAGE:IMAGE_GENERATION] Pushed immutable digest ${DIGEST} in ${DURATION_MS}ms"
                        '''
                    }
                }
            }
        }

        stage('Vulnerability Scan (Trivy)') {
            steps {
                script {
                    def scanTimeoutSec = params.DF_SCAN_TIMEOUT_SEC.toInteger()
                    if (scanTimeoutSec < 10 || scanTimeoutSec > 1200) {
                        error("DF_SCAN_TIMEOUT_SEC out of bounds")
                    }
                    timeout(time: scanTimeoutSec, unit: 'SECONDS') {
                        sh '''
                            set -eu
                            DIGEST=$(cat "${WORKSPACE}/image-digest.txt")
                            DURATION_MS=$(cat "${WORKSPACE}/build-duration-ms.txt")
                            IMMUTABLE_REF="${REGISTRY_HOST}/${DF_IMAGE_REPO}@${DIGEST}"
                            TRIVY_VER=$(trivy --version | head -n 1 | tr -d '\r')
                            echo "[DF_STAGE:VULNERABILITY_SCAN] Running ${TRIVY_VER} against ${IMMUTABLE_REF}"

                            set +e
                            trivy image \
                                --insecure \
                                --no-progress \
                                --cache-dir "${TRIVY_CACHE_DIR}" \
                                --timeout "${DF_SCAN_TIMEOUT_SEC}s" \
                                --format json \
                                --output "${WORKSPACE}/trivy-report.json" \
                                "${IMMUTABLE_REF}"
                            TRIVY_EXIT=$?
                            set -e

                            TRIVY_DB_UPDATED_AT=""
                            if [ -f "${TRIVY_CACHE_DIR}/db/metadata.json" ]; then
                                TRIVY_DB_UPDATED_AT=$(jq -r '.UpdatedAt // empty' "${TRIVY_CACHE_DIR}/db/metadata.json" 2>/dev/null || true)
                            fi
                            if [ -z "${TRIVY_DB_UPDATED_AT}" ]; then
                                TRIVY_DB_UPDATED_AT=$(trivy --cache-dir "${TRIVY_CACHE_DIR}" --version 2>/dev/null | sed -n 's/.*UpdatedAt: //p' | head -n 1 | tr -d '\r' || true)
                            fi

                            if [ ${TRIVY_EXIT} -ne 0 ] || [ ! -s "${WORKSPACE}/trivy-report.json" ]; then
                                echo "[DF_STAGE:VULNERABILITY_SCAN] Trivy scanner failed with exit=${TRIVY_EXIT}" >&2
                                jq -n \
                                    --arg digest "${DIGEST}" \
                                    --arg repo "${DF_IMAGE_REPO}" \
                                    --arg tag "${DF_IMAGE_TAG}" \
                                    --arg ref "${IMMUTABLE_REF}" \
                                    --argjson duration "${DURATION_MS}" \
                                    --arg trivyVersion "${TRIVY_VER}" \
                                    --arg trivyDbUpdatedAt "${TRIVY_DB_UPDATED_AT}" \
                                    --arg scanError "Trivy exited with status ${TRIVY_EXIT}" \
                                    '{digest:$digest,imageRepository:$repo,imageTag:$tag,imageReference:$ref,buildDurationMs:$duration,trivyVersion:$trivyVersion,trivyDbUpdatedAt:(if $trivyDbUpdatedAt == "" then null else $trivyDbUpdatedAt end),scanCompleted:false,scanError:$scanError}' \
                                    > "${WORKSPACE}/build-result.json"
                                exit 1
                            fi

                            CRIT=$(jq '[.Results[]?.Vulnerabilities[]? | select(.Severity=="CRITICAL")] | length' "${WORKSPACE}/trivy-report.json")
                            HIGH=$(jq '[.Results[]?.Vulnerabilities[]? | select(.Severity=="HIGH")] | length' "${WORKSPACE}/trivy-report.json")
                            MED=$(jq '[.Results[]?.Vulnerabilities[]? | select(.Severity=="MEDIUM")] | length' "${WORKSPACE}/trivy-report.json")
                            LOW=$(jq '[.Results[]?.Vulnerabilities[]? | select(.Severity=="LOW")] | length' "${WORKSPACE}/trivy-report.json")
                            UNK=$(jq '[.Results[]?.Vulnerabilities[]? | select(.Severity=="UNKNOWN")] | length' "${WORKSPACE}/trivy-report.json")

                            echo "[DF_STAGE:VULNERABILITY_SCAN] Summary CRITICAL=${CRIT} HIGH=${HIGH} MEDIUM=${MED} LOW=${LOW} UNKNOWN=${UNK}"

                            jq -n \
                                --arg digest "${DIGEST}" \
                                --arg repo "${DF_IMAGE_REPO}" \
                                --arg tag "${DF_IMAGE_TAG}" \
                                --arg ref "${IMMUTABLE_REF}" \
                                --argjson duration "${DURATION_MS}" \
                                --arg trivyVersion "${TRIVY_VER}" \
                                --arg trivyDbUpdatedAt "${TRIVY_DB_UPDATED_AT}" \
                                '{digest:$digest,imageRepository:$repo,imageTag:$tag,imageReference:$ref,buildDurationMs:$duration,trivyVersion:$trivyVersion,trivyDbUpdatedAt:(if $trivyDbUpdatedAt == "" then null else $trivyDbUpdatedAt end),scanCompleted:true,scanError:null}' \
                                > "${WORKSPACE}/build-result.json"
                        '''
                    }
                }
            }
        }
    }

    post {
        always {
            script {
                if (fileExists('build-result.json') || fileExists('trivy-report.json')) {
                    archiveArtifacts artifacts: 'build-result.json,trivy-report.json', allowEmptyArchive: true, fingerprint: false
                }
            }
            deleteDir()
        }
    }
}
