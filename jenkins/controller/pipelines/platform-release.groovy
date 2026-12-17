pipeline {
    agent {
        label 'deployforge-platform-release'
    }

    parameters {
        string(name: 'DF_RELEASE_BRANCH', defaultValue: 'feat/platform-foundation', description: 'Protected DeployForge platform branch (feat/platform-foundation or main)')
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
                    if (!(branch in ['feat/platform-foundation', 'main'])) {
                        error("Blocked: DF_RELEASE_BRANCH '${branch}' is outside the protected platform allowlist.")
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

                        pnpm --filter @deployforge/database exec prisma migrate deploy --schema=./prisma/schema.prisma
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
                    node --input-type=module <<'NODE_EOF'
                    import crypto from 'node:crypto';
                    import fs from 'node:fs';
                    import { computeConfigBundleInfo, computeMigrationRange } from './scripts/release/release-manifest.mjs';

                    const ws = process.env.WORKSPACE;
                    const repoRoot = `${ws}/src`;
                    const commitSha = process.env.RESOLVED_COMMIT_SHA;
                    const trivyCacheDir = process.env.TRIVY_CACHE_DIR || '/var/cache/trivy';
                    const failOnCritical = process.env.DF_TRIVY_FAIL_ON_CRITICAL === 'true';
                    const maxHigh = Number.parseInt(process.env.DF_TRIVY_MAX_HIGH ?? '-1', 10);
                    const components = (process.env.DF_GATE_COMPONENTS || '')
                      .split(/\s+/)
                      .map((s) => s.trim())
                      .filter(Boolean);

                    let dbUpdatedAt = null;
                    try {
                      const dbMeta = JSON.parse(fs.readFileSync(`${trivyCacheDir}/db/metadata.json`, 'utf8'));
                      dbUpdatedAt = dbMeta.UpdatedAt || null;
                    } catch {
                      dbUpdatedAt = null;
                    }

                    const summaries = [];
                    let gateBlocked = false;

                    for (const comp of components) {
                      const execMeta = JSON.parse(fs.readFileSync(`${ws}/scans/${comp}-exec.json`, 'utf8'));
                      const digest = execMeta.digest;
                      const expectedRef = execMeta.quarantineReference;
                      const reportPath = `${ws}/scans/${comp}-trivy.json`;

                      let summary;

                      if (execMeta.exitCode !== 0) {
                        gateBlocked = true;
                        summary = {
                          component: comp,
                          digest,
                          quarantineReference: expectedRef,
                          completed: false,
                          policyOutcome: 'SCANNER_ERROR',
                          policyReason: `Trivy exited with code ${execMeta.exitCode}`,
                          scannerError: `Trivy exited with code ${execMeta.exitCode}`,
                          os: null,
                          criticalCount: null,
                          highCount: null,
                          mediumCount: null,
                          lowCount: null,
                          unknownCount: null,
                          findings: [],
                        };
                      } else if (!fs.existsSync(reportPath) || fs.statSync(reportPath).size === 0) {
                        gateBlocked = true;
                        summary = {
                          component: comp,
                          digest,
                          quarantineReference: expectedRef,
                          completed: false,
                          policyOutcome: 'SCANNER_ERROR',
                          policyReason: 'Missing or empty Trivy JSON report',
                          scannerError: 'Missing or empty Trivy JSON report',
                          os: null,
                          criticalCount: null,
                          highCount: null,
                          mediumCount: null,
                          lowCount: null,
                          unknownCount: null,
                          findings: [],
                        };
                      } else {
                        let report;
                        try {
                          report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
                        } catch (err) {
                          report = null;
                        }

                        if (!report || typeof report !== 'object' || !Array.isArray(report.Results)) {
                          gateBlocked = true;
                          summary = {
                            component: comp,
                            digest,
                            quarantineReference: expectedRef,
                            completed: false,
                            policyOutcome: 'SCANNER_ERROR',
                            policyReason: 'Malformed Trivy JSON report (missing Results array)',
                            scannerError: 'Malformed Trivy JSON report (missing Results array)',
                            os: null,
                            criticalCount: null,
                            highCount: null,
                            mediumCount: null,
                            lowCount: null,
                            unknownCount: null,
                            findings: [],
                          };
                        } else {
                          const artifactName = String(report.ArtifactName || '');
                          const repoDigests = Array.isArray(report.Metadata?.RepoDigests)
                            ? report.Metadata.RepoDigests.map(String)
                            : [];
                          const expectedRepoSuffix = `df-platform-quarantine/${comp}@${digest}`;
                          const digestMatches =
                            artifactName === expectedRef ||
                            artifactName.endsWith(`/${expectedRepoSuffix}`) ||
                            repoDigests.some((d) => d === expectedRef || d.endsWith(`/${expectedRepoSuffix}`));

                          if (!digestMatches) {
                            gateBlocked = true;
                            summary = {
                              component: comp,
                              digest,
                              quarantineReference: expectedRef,
                              completed: false,
                              policyOutcome: 'SCANNER_ERROR',
                              policyReason: `Report digest mismatch (expected ${expectedRef}, artifact=${artifactName || 'none'})`,
                              scannerError: `Report digest mismatch (expected ${expectedRef}, artifact=${artifactName || 'none'})`,
                              os: report.Metadata?.OS || null,
                              criticalCount: null,
                              highCount: null,
                              mediumCount: null,
                              lowCount: null,
                              unknownCount: null,
                              findings: [],
                            };
                          } else {
                            const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
                            const findings = [];
                            for (const result of report.Results) {
                              for (const vuln of result.Vulnerabilities || []) {
                                const sev = String(vuln.Severity || 'UNKNOWN').toUpperCase();
                                counts[sev] = (counts[sev] || 0) + 1;
                                if (sev === 'CRITICAL' || sev === 'HIGH') {
                                  findings.push({
                                    severity: sev,
                                    vulnerabilityId: vuln.VulnerabilityID || 'UNKNOWN',
                                    packageName: vuln.PkgName || 'unknown',
                                    installedVersion: vuln.InstalledVersion || 'unknown',
                                    fixedVersion: vuln.FixedVersion || 'unfixed',
                                    type: result.Type || 'unknown',
                                    location: vuln.PkgPath || result.Target || '',
                                  });
                                }
                              }
                            }
                            findings.sort((a, b) => {
                              if (a.severity !== b.severity) return a.severity === 'CRITICAL' ? -1 : 1;
                              if (a.packageName !== b.packageName) return a.packageName.localeCompare(b.packageName);
                              return a.vulnerabilityId.localeCompare(b.vulnerabilityId);
                            });

                            let policyOutcome = 'PASSED';
                            let policyReason = 'Passed Trivy security policy';
                            if (failOnCritical && counts.CRITICAL > 0) {
                              policyOutcome = 'FAILED_POLICY';
                              policyReason = `${counts.CRITICAL} CRITICAL vulnerabilities exceed limit 0`;
                              gateBlocked = true;
                            } else if (maxHigh >= 0 && counts.HIGH > maxHigh) {
                              policyOutcome = 'FAILED_POLICY';
                              policyReason = `${counts.HIGH} HIGH vulnerabilities exceed limit ${maxHigh}`;
                              gateBlocked = true;
                            }

                            summary = {
                              component: comp,
                              digest,
                              quarantineReference: expectedRef,
                              completed: true,
                              policyOutcome,
                              policyReason,
                              scannerError: null,
                              os: report.Metadata?.OS || null,
                              criticalCount: counts.CRITICAL,
                              highCount: counts.HIGH,
                              mediumCount: counts.MEDIUM,
                              lowCount: counts.LOW,
                              unknownCount: counts.UNKNOWN,
                              findings,
                            };
                          }
                        }
                      }

                      fs.writeFileSync(`${ws}/scans/${comp}-summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
                      summaries.push(summary);

                      const osDesc = summary.os ? `${summary.os.Family || 'unknown'}:${summary.os.Name || 'unknown'}${summary.os.EOSL ? ' (EOSL)' : ''}` : 'unknown';
                      console.log(
                        `[DF_PLATFORM] Trivy ${comp} (${digest.slice(0, 19)} os=${osDesc}): outcome=${summary.policyOutcome} CRITICAL=${summary.criticalCount ?? 'ERR'} HIGH=${summary.highCount ?? 'ERR'} MEDIUM=${summary.mediumCount ?? 'ERR'} LOW=${summary.lowCount ?? 'ERR'}`,
                      );
                      if (summary.scannerError) {
                        console.error(`  [ERROR] ${summary.scannerError}`);
                      }
                      for (const f of summary.findings) {
                        console.log(
                          `  [${f.severity}] ${f.vulnerabilityId} | ${f.packageName}@${f.installedVersion} -> ${f.fixedVersion} | ${f.type} | ${f.location}`,
                        );
                      }
                    }

                    const gateReport = {
                      generatedAt: new Date().toISOString(),
                      commitSha,
                      dbUpdatedAt,
                      policy: { failOnCritical, maxHigh },
                      overallOutcome: gateBlocked ? 'BLOCKED' : 'PASSED',
                      components: summaries,
                    };
                    fs.writeFileSync(`${ws}/release-reports/trivy-gate-summary.json`, `${JSON.stringify(gateReport, null, 2)}\n`);

                    console.log('');
                    console.log(`[DF_PLATFORM] === Security Gate Summary (dbUpdatedAt=${dbUpdatedAt || 'unknown'}) ===`);
                    for (const s of summaries) {
                      console.log(
                        `[DF_PLATFORM]   ${s.component.padEnd(16)} ${s.policyOutcome.padEnd(14)} CRIT=${String(s.criticalCount ?? 'ERR').padEnd(4)} HIGH=${String(s.highCount ?? 'ERR').padEnd(4)} MED=${String(s.mediumCount ?? 'ERR').padEnd(4)} LOW=${String(s.lowCount ?? 'ERR').padEnd(4)} ${s.digest}`,
                      );
                    }

                    if (gateBlocked) {
                      console.error('[DF_PLATFORM] Security gate BLOCKED: one or more images failed policy or scanner validation.');
                      process.exit(1);
                    }

                    const cfg = computeConfigBundleInfo(repoRoot);
                    const mig = computeMigrationRange(repoRoot);
                    const images = {};
                    for (const s of summaries) {
                      if (!s.completed || s.policyOutcome !== 'PASSED') {
                        throw new Error(`Refusing to add unverified image ${s.component} to release manifest.`);
                      }
                      images[s.component] = {
                        repository: `df-platform-release/${s.component}`,
                        quarantineRepository: `df-platform-quarantine/${s.component}`,
                        digest: s.digest,
                        platform: 'linux/amd64',
                        reference: `df-platform-release/${s.component}@${s.digest}`,
                        scan: {
                          component: s.component,
                          digest: s.digest,
                          completed: s.completed,
                          policyOutcome: s.policyOutcome,
                          criticalCount: s.criticalCount,
                          highCount: s.highCount,
                          mediumCount: s.mediumCount,
                          lowCount: s.lowCount,
                          unknownCount: s.unknownCount,
                        },
                      };
                    }
                    const manifest = {
                      manifestSchemaVersion: 1,
                      manifestId: `rel-${commitSha.slice(0, 12)}-b${process.env.BUILD_NUMBER}`,
                      buildId: process.env.BUILD_TAG || String(process.env.BUILD_NUMBER),
                      commitSha,
                      branch: process.env.DF_RELEASE_BRANCH,
                      target: 'staging',
                      composeProject: 'deployforge-platform-staging',
                      status: 'PENDING_PROMOTION',
                      createdAt: new Date().toISOString(),
                      configBundleSha256: cfg.configBundleSha256,
                      configFiles: cfg.files,
                      migrationRange: mig,
                      images,
                    };
                    const json = JSON.stringify(manifest, null, 2);
                    fs.writeFileSync(`${ws}/release-reports/release-manifest.json`, `${json}\n`);
                    const manifestSha = crypto.createHash('sha256').update(json).digest('hex');
                    fs.writeFileSync(`${ws}/release-manifest.sha256`, manifestSha);
NODE_EOF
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
                        cat "${WORKSPACE}/release-reports/staging-promote-response.json"
                        if [ "${STATUS_CODE}" -lt 200 ] || [ "${STATUS_CODE}" -ge 300 ]; then
                            echo "Staging promotion failed with HTTP ${STATUS_CODE}" >&2
                            exit 1
                        fi
                    '''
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
