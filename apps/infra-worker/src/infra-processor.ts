import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  buildInfraBackendKey,
  calculateAwsDemoCostEstimate,
  type InfraEnvironmentConfigDto,
  type InfraObservedResourcesDto,
  type InfraOperationJobPayload,
} from '@deployforge/contracts';
import {
  DeploymentEventLevel,
  InfraEnvironmentStatus,
  InfraOperationStatus,
  InfraOperationType,
  InfraPlanApprovalStatus,
  InfraPlanIntent,
  type Prisma,
  type PrismaClient,
} from '@deployforge/database';
import {
  loadVerifiedPlanArtifact,
  saveEncryptedPlanArtifact,
} from './artifact-store';
import { verifyAwsProfileAndBackend } from './aws-credentials';
import {
  extractOutputsFromTerraformJson,
  resolveLatestAl2023Ami,
  verifyPostDestroyResiduals,
  verifyProvisionedAwsResources,
} from './aws-verifier';
import { type CommandRunner, redactAwsOutput } from './command-runner';
import type { InfraWorkerConfig } from './config';
import { sanitizeTerraformShowJson } from './plan-parser';

function hashFileOrTree(targetPath: string): string {
  const hash = crypto.createHash('sha256');
  if (!fs.existsSync(targetPath)) {
    return 'missing';
  }
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    hash.update(fs.readFileSync(targetPath));
    return hash.digest('hex');
  }
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.terraform' || entry.name === 'tests') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(tf|hcl)$/.test(entry.name)) {
        hash.update(path.relative(targetPath, full).replace(/\\/g, '/'));
        hash.update(fs.readFileSync(full));
      }
    }
  };
  walk(targetPath);
  return hash.digest('hex');
}

export class InfraValidationProcessor {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly runner: CommandRunner,
    private readonly config: InfraWorkerConfig,
    private readonly notifyInfraEvent: (payload: {
      projectId: string;
      environmentId: string;
      operationId?: string;
      seq?: number;
    }) => Promise<void>,
  ) {}

  private async emitEvent(params: {
    environmentId: string;
    operationId: string;
    projectId: string;
    type: string;
    level?: DeploymentEventLevel;
    status?: InfraOperationStatus;
    environmentStatus?: InfraEnvironmentStatus;
    phase?: string;
    message: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const ev = await this.prisma.infraOperationEvent.create({
      data: {
        environmentId: params.environmentId,
        operationId: params.operationId,
        type: params.type,
        level: params.level ?? DeploymentEventLevel.INFO,
        status: params.status ?? null,
        environmentStatus: params.environmentStatus ?? null,
        phase: params.phase ?? null,
        message: redactAwsOutput(params.message).slice(0, 1000),
        metadata: (params.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
    await this.notifyInfraEvent({
      projectId: params.projectId,
      environmentId: params.environmentId,
      operationId: params.operationId,
      seq: ev.seq,
    });
  }

  async recoverAbandonedLeases(): Promise<void> {
    const now = new Date();
    const expiredOps = await this.prisma.infraOperation.findMany({
      where: {
        status: InfraOperationStatus.IN_PROGRESS,
        leaseExpiresAt: { lt: now },
      },
      include: { environment: true },
    });

    for (const op of expiredOps) {
      const isMutation =
        op.type === InfraOperationType.APPLY ||
        op.type === InfraOperationType.DESTROY_APPLY;

      await this.prisma.infraOperation.updateMany({
        where: { id: op.id, status: InfraOperationStatus.IN_PROGRESS },
        data: {
          status: InfraOperationStatus.FAILED,
          finishedAt: now,
          failureCode: 'INFRA_WORKER_LEASE_EXPIRED',
          failureMessage: isMutation
            ? 'Worker lease expired during AWS mutation. Infrastructure state is uncertain and requires reconciliation before another change.'
            : 'Read-only infrastructure worker lease expired. Re-request a fresh plan cleanly.',
        },
      });

      const nextEnvStatus = isMutation
        ? InfraEnvironmentStatus.NEEDS_RECONCILIATION
        : op.environment.lastAppliedAt && !op.environment.destroyedAt
          ? InfraEnvironmentStatus.DRIFTED
          : InfraEnvironmentStatus.FAILED;

      await this.prisma.infraEnvironment.update({
        where: { id: op.environmentId },
        data: {
          status: nextEnvStatus,
          activeOperationId: null,
          lastErrorCode: 'INFRA_WORKER_LEASE_EXPIRED',
          lastErrorMessage: isMutation
            ? 'Interrupted mutation requires an explicit reconciliation plan.'
            : 'Operation timed out or worker restarted cleanly.',
        },
      });

      await this.emitEvent({
        environmentId: op.environmentId,
        operationId: op.id,
        projectId: op.projectId,
        type: 'LEASE_RECOVERED',
        level: DeploymentEventLevel.WARN,
        status: InfraOperationStatus.FAILED,
        environmentStatus: nextEnvStatus,
        phase: op.phase ?? 'INTERRUPTED',
        message: isMutation
          ? 'Detected interrupted APPLY/DESTROY operation; marked NEEDS_RECONCILIATION without blind retries.'
          : 'Recovered expired read-only operation lease.',
      });
    }
  }

  private async prepareIsolatedWorkspace(params: {
    opId: string;
    stateBucket: string;
    backendKey: string;
    region: string;
    scopedAwsEnv: Record<string, string>;
    tfvars: Record<string, unknown>;
  }): Promise<{
    opRoot: string;
    tfEnv: Record<string, string>;
    backendHclPath: string;
    tfvarsPath: string;
    sourceHash: string;
    lockfileHash: string;
  }> {
    if (!fs.existsSync(this.config.terraformRootDir)) {
      throw new Error(`Bundled Terraform root missing at ${this.config.terraformRootDir}`);
    }

    fs.mkdirSync(this.config.workDir, { recursive: true, mode: 0o700 });
    const opRoot = fs.mkdtempSync(path.join(this.config.workDir, `op-${params.opId.slice(0, 8)}-`));
    const tfDataDir = path.join(opRoot, '.tf-data');
    fs.mkdirSync(tfDataDir, { recursive: true, mode: 0o700 });

    const backendHclPath = path.join(opRoot, 'backend.hcl');
    const tfvarsPath = path.join(opRoot, 'inputs.auto.tfvars.json');

    fs.writeFileSync(
      backendHclPath,
      [
        `bucket       = ${JSON.stringify(params.stateBucket)}`,
        `key          = ${JSON.stringify(params.backendKey)}`,
        `region       = ${JSON.stringify(params.region)}`,
        `encrypt      = true`,
        `use_lockfile = true`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    fs.writeFileSync(tfvarsPath, JSON.stringify(params.tfvars, null, 2), { mode: 0o600 });

    const sourceHash = hashFileOrTree(this.config.terraformRootDir);
    const lockfileHash = hashFileOrTree(path.join(this.config.terraformRootDir, '.terraform.lock.hcl'));

    const tfEnv: Record<string, string> = {
      ...params.scopedAwsEnv,
      TF_IN_AUTOMATION: '1',
      TF_INPUT: '0',
      TF_DATA_DIR: tfDataDir,
    };

    return { opRoot, tfEnv, backendHclPath, tfvarsPath, sourceHash, lockfileHash };
  }

  async processOperation(payload: InfraOperationJobPayload): Promise<void> {
    if (!this.config.awsEnabled) {
      throw new Error('INFRA_AWS_ENABLED is false; refusing AWS operation.');
    }

    const claimToken = crypto.randomBytes(12).toString('hex');
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + this.config.leaseMs);

    const claimed = await this.prisma.infraOperation.updateMany({
      where: {
        id: payload.infraOperationId,
        environmentId: payload.environmentId,
        fencingToken: payload.fencingToken,
        status: InfraOperationStatus.QUEUED,
      },
      data: {
        status: InfraOperationStatus.IN_PROGRESS,
        claimToken,
        startedAt: now,
        heartbeatAt: now,
        leaseExpiresAt,
        phase: 'CREDENTIAL_PREFLIGHT',
      },
    });

    if (claimed.count !== 1) {
      return;
    }

    const op = await this.prisma.infraOperation.findUnique({
      where: { id: payload.infraOperationId },
      include: { environment: true, plan: true },
    });
    if (!op) return;

    const env = op.environment;
    const isMutation =
      op.type === InfraOperationType.APPLY || op.type === InfraOperationType.DESTROY_APPLY;
    const secretsToRedact: string[] = [];
    let isolatedRootToClean: string | null = null;

    const heartbeatTimer = setInterval(() => {
      void this.prisma.infraOperation.updateMany({
        where: { id: op.id, claimToken },
        data: {
          heartbeatAt: new Date(),
          leaseExpiresAt: new Date(Date.now() + this.config.leaseMs),
        },
      });
    }, Math.max(5000, Math.floor(this.config.leaseMs / 3)));
    heartbeatTimer.unref();

    try {
      const desiredCfg = env.desiredConfig as unknown as InfraEnvironmentConfigDto | null;
      if (!desiredCfg) {
        throw new Error('Missing normalized infrastructure configuration on environment.');
      }

      const profile = isMutation
        ? this.config.applyProfile || this.config.planProfile
        : this.config.planProfile;
      const stateBucket = env.backendBucket || this.config.stateBucket;
      if (!stateBucket) {
        throw new Error('Terraform S3 state bucket is not configured.');
      }

      await this.emitEvent({
        environmentId: env.id,
        operationId: op.id,
        projectId: op.projectId,
        type: 'CREDENTIAL_PREFLIGHT',
        status: InfraOperationStatus.IN_PROGRESS,
        environmentStatus: env.status,
        phase: 'CREDENTIAL_PREFLIGHT',
        message: 'Verifying short-lived AWS CLI session identity, account, region, and S3 backend.',
      });

      const verifiedSession = await verifyAwsProfileAndBackend({
        runner: this.runner,
        config: this.config,
        profile,
        region: desiredCfg.region,
        expectedAccountId: env.accountId || this.config.allowedAccountId,
        stateBucket,
      });
      secretsToRedact.push(...verifiedSession.secretsToRedact);

      const backendKey = buildInfraBackendKey(
        this.config.statePrefix,
        verifiedSession.accountId,
        desiredCfg.region,
        env.environmentName,
        env.stackId,
      );

      let resolvedAmiId = desiredCfg.pinnedAmiId;
      if (!resolvedAmiId) {
        resolvedAmiId = await resolveLatestAl2023Ami({
          runner: this.runner,
          config: this.config,
          scopedAwsEnv: verifiedSession.scopedAwsEnv,
          secrets: secretsToRedact,
        });
      }

      const tfvars = {
        aws_region: desiredCfg.region,
        expected_account_id: verifiedSession.accountId,
        environment_name: env.environmentName,
        project_id: env.projectId,
        stack_id: env.stackId,
        availability_zone: desiredCfg.availabilityZone,
        vpc_cidr: desiredCfg.vpcCidr,
        public_subnet_cidr: desiredCfg.publicSubnetCidr,
        instance_type: desiredCfg.instanceType,
        ami_id: resolvedAmiId,
        root_volume_size_gb: desiredCfg.rootVolumeSizeGb,
        root_volume_delete_on_termination: desiredCfg.rootVolumeDeleteOnTermination,
        assign_public_ip: desiredCfg.assignPublicIp,
        instance_profile_name: desiredCfg.instanceProfileName,
        create_instance_profile: false,
        enable_ecr: desiredCfg.enableEcr,
        app_ingress_cidr: desiredCfg.appIngressCidr ?? null,
        enable_cloudwatch_logs: Boolean((desiredCfg as { enableCloudWatchLogs?: boolean }).enableCloudWatchLogs),
        cloudwatch_log_retention_days:
          (desiredCfg as { cloudWatchLogRetentionDays?: number }).cloudWatchLogRetentionDays ?? 7,
      };

      const ws = await this.prepareIsolatedWorkspace({
        opId: op.id,
        stateBucket,
        backendKey,
        region: desiredCfg.region,
        scopedAwsEnv: verifiedSession.scopedAwsEnv,
        tfvars,
      });
      isolatedRootToClean = ws.opRoot;

      await this.emitEvent({
        environmentId: env.id,
        operationId: op.id,
        projectId: op.projectId,
        type: 'TERRAFORM_INIT',
        status: InfraOperationStatus.IN_PROGRESS,
        phase: 'TERRAFORM_INIT',
        message: 'Running isolated terraform init -lockfile=readonly against encrypted S3 backend.',
      });

      const initRes = await this.runner.exec(
        this.config.terraformBin,
        [
          `-chdir=${this.config.terraformRootDir}`,
          'init',
          '-input=false',
          '-no-color',
          '-lockfile=readonly',
          `-backend-config=${ws.backendHclPath}`,
        ],
        { env: ws.tfEnv, timeoutMs: this.config.commandTimeoutMs },
      );
      if (initRes.exitCode !== 0) {
        throw new Error(
          `terraform init failed: ${redactAwsOutput(initRes.stderr || initRes.stdout, secretsToRedact).slice(0, 400)}`,
        );
      }

      const validateRes = await this.runner.exec(
        this.config.terraformBin,
        [`-chdir=${this.config.terraformRootDir}`, 'validate', '-no-color'],
        { env: ws.tfEnv, timeoutMs: 60_000 },
      );
      if (validateRes.exitCode !== 0) {
        throw new Error(
          `terraform validate failed: ${redactAwsOutput(validateRes.stderr || validateRes.stdout, secretsToRedact).slice(0, 400)}`,
        );
      }

      if (op.type === InfraOperationType.DRIFT_CHECK) {
        await this.emitEvent({
          environmentId: env.id,
          operationId: op.id,
          projectId: op.projectId,
          type: 'DRIFT_CHECK_RUNNING',
          status: InfraOperationStatus.IN_PROGRESS,
          phase: 'DRIFT_CHECK',
          message: 'Executing read-only terraform plan -refresh-only -detailed-exitcode.',
        });

        const driftRes = await this.runner.exec(
          this.config.terraformBin,
          [
            `-chdir=${this.config.terraformRootDir}`,
            'plan',
            '-input=false',
            '-no-color',
            '-refresh-only',
            '-lock-timeout=60s',
            '-detailed-exitcode',
            `-var-file=${ws.tfvarsPath}`,
          ],
          { env: ws.tfEnv, timeoutMs: this.config.commandTimeoutMs },
        );

        if (driftRes.exitCode === 1) {
          throw new Error(
            `Drift check failed: ${redactAwsOutput(driftRes.stderr || driftRes.stdout, secretsToRedact).slice(0, 400)}`,
          );
        }

        const driftDetected = driftRes.exitCode === 2;
        const nextEnvStatus = driftDetected
          ? InfraEnvironmentStatus.DRIFTED
          : InfraEnvironmentStatus.READY;

        await this.prisma.infraEnvironment.update({
          where: { id: env.id },
          data: {
            status: nextEnvStatus,
            driftDetected,
            lastDriftCheckedAt: new Date(),
            activeOperationId: null,
          },
        });
        await this.prisma.infraOperation.update({
          where: { id: op.id },
          data: {
            status: InfraOperationStatus.SUCCEEDED,
            phase: 'COMPLETED',
            finishedAt: new Date(),
          },
        });
        await this.emitEvent({
          environmentId: env.id,
          operationId: op.id,
          projectId: op.projectId,
          type: 'DRIFT_CHECK_COMPLETED',
          status: InfraOperationStatus.SUCCEEDED,
          environmentStatus: nextEnvStatus,
          phase: 'COMPLETED',
          message: driftDetected
            ? 'External drift detected in AWS. Review and approve a reconciliation plan before applying changes.'
            : 'No drift detected; live AWS resources match saved state.',
        });
        return;
      }

      if (
        op.type === InfraOperationType.PLAN ||
        op.type === InfraOperationType.RECONCILE_PLAN ||
        op.type === InfraOperationType.DESTROY_PLAN
      ) {
        const isDestroyPlan = op.type === InfraOperationType.DESTROY_PLAN;
        const rawPlanPath = path.join(ws.opRoot, 'review.tfplan');

        const planArgs = [
          `-chdir=${this.config.terraformRootDir}`,
          'plan',
          '-input=false',
          '-no-color',
          '-lock-timeout=60s',
          '-detailed-exitcode',
          ...(isDestroyPlan ? ['-destroy'] : []),
          `-var-file=${ws.tfvarsPath}`,
          `-out=${rawPlanPath}`,
        ];

        const planRes = await this.runner.exec(this.config.terraformBin, planArgs, {
          env: ws.tfEnv,
          timeoutMs: this.config.commandTimeoutMs,
        });
        if (planRes.exitCode === 1) {
          throw new Error(
            `terraform plan failed: ${redactAwsOutput(planRes.stderr || planRes.stdout, secretsToRedact).slice(0, 500)}`,
          );
        }

        const showRes = await this.runner.exec(
          this.config.terraformBin,
          [`-chdir=${this.config.terraformRootDir}`, 'show', '-json', rawPlanPath],
          { env: ws.tfEnv, timeoutMs: 60_000 },
        );
        if (showRes.exitCode !== 0) {
          throw new Error('terraform show -json failed on generated plan.');
        }

        const sanitized = sanitizeTerraformShowJson(showRes.stdout, { isDestroyPlan });
        const rawPlanBytes = fs.readFileSync(rawPlanPath);
        const planId = crypto.randomUUID();
        const storedMeta = saveEncryptedPlanArtifact({
          artifactsRoot: this.config.artifactsDir,
          encryptionKey: this.config.encryptionKey,
          environmentId: env.id,
          planId,
          rawPlanBytes,
        });

        const costEstimate = calculateAwsDemoCostEstimate({
          instanceType: desiredCfg.instanceType,
          rootVolumeSizeGb: desiredCfg.rootVolumeSizeGb,
          assignPublicIp: desiredCfg.assignPublicIp,
          enableEcr: desiredCfg.enableEcr,
          demoHours: desiredCfg.estimatedDemoHours,
        });

        const intent = isDestroyPlan
          ? InfraPlanIntent.DESTROY
          : op.type === InfraOperationType.RECONCILE_PLAN
            ? InfraPlanIntent.RECONCILE
            : !sanitized.hasChanges
              ? InfraPlanIntent.NO_OP
              : env.lastAppliedAt && !env.destroyedAt
                ? InfraPlanIntent.UPDATE
                : InfraPlanIntent.CREATE;

        const nextConfig =
          desiredCfg.pinnedAmiId === resolvedAmiId
            ? desiredCfg
            : { ...desiredCfg, pinnedAmiId: resolvedAmiId };

        await this.prisma.$transaction(async (tx) => {
          await tx.infraPlan.updateMany({
            where: {
              environmentId: env.id,
              approvalStatus: {
                in: [InfraPlanApprovalStatus.PENDING, InfraPlanApprovalStatus.APPROVED],
              },
            },
            data: { approvalStatus: InfraPlanApprovalStatus.SUPERSEDED },
          });

          await tx.infraPlan.create({
            data: {
              id: planId,
              environmentId: env.id,
              projectId: op.projectId,
              requestedByUserId: op.requestedByUserId,
              intent,
              approvalStatus: InfraPlanApprovalStatus.PENDING,
              isDestroyPlan,
              accountId: verifiedSession.accountId,
              region: desiredCfg.region,
              desiredConfigVersion: env.desiredConfigVersion,
              normalizedInputs: nextConfig as unknown as Prisma.InputJsonValue,
              planSha256: storedMeta.planSha256,
              sourceHash: ws.sourceHash,
              lockfileHash: ws.lockfileHash,
              terraformVersion: sanitized.terraformVersion,
              providerVersion: sanitized.providerVersion,
              stateLineage: env.stateLineage,
              stateSerial: env.stateSerial,
              artifactRelativePath: storedMeta.relativePath,
              artifactHmacSha256: storedMeta.artifactHmacSha256,
              artifactSizeBytes: storedMeta.sizeBytes,
              changeSummary: sanitized.changeSummary as unknown as Prisma.InputJsonValue,
              riskFlags: sanitized.riskFlags as unknown as Prisma.InputJsonValue,
              costEstimate: costEstimate as unknown as Prisma.InputJsonValue,
              hasChanges: sanitized.hasChanges,
              expiresAt: new Date(Date.now() + this.config.planTtlMinutes * 60_000),
            },
          });

          const nextStatus =
            sanitized.hasChanges || isDestroyPlan
              ? InfraEnvironmentStatus.AWAITING_APPROVAL
              : env.lastAppliedAt && !env.destroyedAt
                ? InfraEnvironmentStatus.READY
                : InfraEnvironmentStatus.NOT_CONFIGURED;

          await tx.infraEnvironment.update({
            where: { id: env.id },
            data: {
              status: nextStatus,
              accountId: verifiedSession.accountId,
              backendBucket: stateBucket,
              backendKey,
              backendRegion: desiredCfg.region,
              sourceHash: ws.sourceHash,
              lockfileHash: ws.lockfileHash,
              desiredConfig: nextConfig as unknown as Prisma.InputJsonValue,
              lastPlanAt: new Date(),
              activeOperationId: null,
            },
          });

          await tx.infraOperation.update({
            where: { id: op.id },
            data: {
              status: InfraOperationStatus.SUCCEEDED,
              planId,
              phase: 'COMPLETED',
              finishedAt: new Date(),
            },
          });
        });

        await this.emitEvent({
          environmentId: env.id,
          operationId: op.id,
          projectId: op.projectId,
          type: 'PLAN_READY',
          status: InfraOperationStatus.SUCCEEDED,
          environmentStatus:
            sanitized.hasChanges || isDestroyPlan
              ? InfraEnvironmentStatus.AWAITING_APPROVAL
              : env.status,
          phase: 'COMPLETED',
          message: `Generated sanitized ${intent} plan (${sanitized.changeSummary.counts.create} create, ${sanitized.changeSummary.counts.update} update, ${sanitized.changeSummary.counts.replace} replace, ${sanitized.changeSummary.counts.delete} delete).`,
        });
        return;
      }

      if (
        op.type === InfraOperationType.APPLY ||
        op.type === InfraOperationType.DESTROY_APPLY
      ) {
        const plan = op.plan;
        if (!plan || plan.approvalStatus !== InfraPlanApprovalStatus.CONSUMED) {
          throw new Error('Execution refused: operation does not own a consumed approved plan.');
        }
        if (plan.accountId !== verifiedSession.accountId || plan.region !== desiredCfg.region) {
          throw new Error('Plan account/region binding does not match active verified session.');
        }
        if (plan.sourceHash !== ws.sourceHash || plan.lockfileHash !== ws.lockfileHash) {
          throw new Error('Terraform modules or provider lockfile changed after plan generation.');
        }

        const planBytes = loadVerifiedPlanArtifact({
          artifactsRoot: this.config.artifactsDir,
          encryptionKey: this.config.encryptionKey,
          environmentId: env.id,
          planId: plan.id,
          relativePath: plan.artifactRelativePath,
          expectedPlanSha256: plan.planSha256,
          expectedHmacSha256: plan.artifactHmacSha256,
        });

        const stagedPlanPath = path.join(ws.opRoot, 'approved.tfplan');
        fs.writeFileSync(stagedPlanPath, planBytes, { mode: 0o600 });

        await this.emitEvent({
          environmentId: env.id,
          operationId: op.id,
          projectId: op.projectId,
          type: 'TERRAFORM_APPLY_STARTED',
          status: InfraOperationStatus.IN_PROGRESS,
          phase: 'TERRAFORM_APPLY',
          message: `Applying reviewed plan ${plan.planSha256.slice(0, 12)} via locked Terraform workflow.`,
        });

        const applyRes = await this.runner.exec(
          this.config.terraformBin,
          [
            `-chdir=${this.config.terraformRootDir}`,
            'apply',
            '-input=false',
            '-no-color',
            '-lock-timeout=60s',
            stagedPlanPath,
          ],
          { env: ws.tfEnv, timeoutMs: this.config.commandTimeoutMs },
        );

        if (applyRes.exitCode !== 0) {
          await this.prisma.infraPlan.update({
            where: { id: plan.id },
            data: { approvalStatus: InfraPlanApprovalStatus.FAILED_EXECUTION },
          });
          throw new Error(
            `terraform apply exited ${applyRes.exitCode}: ${redactAwsOutput(applyRes.stderr || applyRes.stdout, secretsToRedact).slice(0, 500)}`,
          );
        }

        if (op.type === InfraOperationType.DESTROY_APPLY) {
          const residualReport = await verifyPostDestroyResiduals({
            runner: this.runner,
            config: this.config,
            scopedAwsEnv: verifiedSession.scopedAwsEnv,
            priorObserved: (env.observedResources as InfraObservedResourcesDto | null) ?? null,
            stateBucket,
            backendKey,
          });

          await this.prisma.infraEnvironment.update({
            where: { id: env.id },
            data: {
              status: InfraEnvironmentStatus.DESTROYED,
              observedResources: null as unknown as Prisma.InputJsonValue,
              cloudwatchLogGroupName: null,
              cloudwatchLogRetentionDays: null,
              cloudwatchLogsEnabled: false,
              cloudwatchMetricsEnabled: false,
              driftDetected: false,
              destroyedAt: new Date(),
              activeOperationId: null,
              lastResidualReport: residualReport as unknown as Prisma.InputJsonValue,
            },
          });
          await this.prisma.infraOperation.update({
            where: { id: op.id },
            data: {
              status: InfraOperationStatus.SUCCEEDED,
              phase: 'DESTROYED',
              finishedAt: new Date(),
            },
          });
          await this.emitEvent({
            environmentId: env.id,
            operationId: op.id,
            projectId: op.projectId,
            type: 'INFRA_DESTROYED',
            status: InfraOperationStatus.SUCCEEDED,
            environmentStatus: InfraEnvironmentStatus.DESTROYED,
            phase: 'DESTROYED',
            message: 'Approved destroy plan completed and post-destroy residual inventory recorded.',
          });
          return;
        }

        await this.prisma.infraEnvironment.update({
          where: { id: env.id },
          data: { status: InfraEnvironmentStatus.VERIFYING },
        });
        await this.emitEvent({
          environmentId: env.id,
          operationId: op.id,
          projectId: op.projectId,
          type: 'AWS_VERIFYING',
          status: InfraOperationStatus.IN_PROGRESS,
          environmentStatus: InfraEnvironmentStatus.VERIFYING,
          phase: 'AWS_VERIFYING',
          message: 'Verifying provisioned EC2 state, encrypted gp3 volume, security group, and SSM readiness.',
        });

        const outRes = await this.runner.exec(
          this.config.terraformBin,
          [`-chdir=${this.config.terraformRootDir}`, 'output', '-json'],
          { env: ws.tfEnv, timeoutMs: 30_000 },
        );
        if (outRes.exitCode !== 0) {
          throw new Error('Failed to read Terraform outputs after apply.');
        }

        const outputs = extractOutputsFromTerraformJson(outRes.stdout);
        const observed = await verifyProvisionedAwsResources({
          runner: this.runner,
          config: this.config,
          scopedAwsEnv: verifiedSession.scopedAwsEnv,
          secrets: secretsToRedact,
          accountId: verifiedSession.accountId,
          region: desiredCfg.region,
          stateBucket,
          outputs,
        });

        await this.prisma.infraEnvironment.update({
          where: { id: env.id },
          data: {
            status: InfraEnvironmentStatus.READY,
            verifiedAccountId: verifiedSession.accountId,
            verifiedRegion: desiredCfg.region,
            verifiedAt: new Date(),
            observedResources: observed as unknown as Prisma.InputJsonValue,
            cloudwatchLogGroupName: outputs.cloudwatchLogGroupName ?? null,
            cloudwatchLogRetentionDays: outputs.cloudwatchLogRetentionDays ?? null,
            driftDetected: false,
            lastAppliedAt: new Date(),
            destroyedAt: null,
            activeOperationId: null,
          },
        });
        await this.prisma.infraOperation.update({
          where: { id: op.id },
          data: {
            status: InfraOperationStatus.SUCCEEDED,
            phase: 'READY',
            finishedAt: new Date(),
          },
        });
        await this.emitEvent({
          environmentId: env.id,
          operationId: op.id,
          projectId: op.projectId,
          type: 'INFRA_READY',
          status: InfraOperationStatus.SUCCEEDED,
          environmentStatus: InfraEnvironmentStatus.READY,
          phase: 'READY',
          message: `Infrastructure verified in ${desiredCfg.region} (EC2 ${observed.instanceId ?? 'n/a'}, SSM ${observed.ssmPingStatus ?? 'Pending'}).`,
        });
      }
    } catch (error) {
      const msg = redactAwsOutput(
        error instanceof Error ? error.message : 'Infrastructure operation failed.',
        secretsToRedact,
      ).slice(0, 600);
      const code =
        (error as { code?: string })?.code || 'INFRA_OPERATION_FAILED';
      const failedEnvStatus = isMutation
        ? InfraEnvironmentStatus.NEEDS_RECONCILIATION
        : env.lastAppliedAt && !env.destroyedAt
          ? env.driftDetected
            ? InfraEnvironmentStatus.DRIFTED
            : InfraEnvironmentStatus.READY
          : InfraEnvironmentStatus.FAILED;

      await this.prisma.infraOperation.update({
        where: { id: op.id },
        data: {
          status: InfraOperationStatus.FAILED,
          failureCode: code,
          failureMessage: msg,
          phase: 'FAILED',
          finishedAt: new Date(),
        },
      });
      await this.prisma.infraEnvironment.update({
        where: { id: env.id },
        data: {
          status: failedEnvStatus,
          activeOperationId: null,
          lastErrorCode: code,
          lastErrorMessage: msg,
        },
      });
      await this.emitEvent({
        environmentId: env.id,
        operationId: op.id,
        projectId: op.projectId,
        type: 'OPERATION_FAILED',
        level: DeploymentEventLevel.ERROR,
        status: InfraOperationStatus.FAILED,
        environmentStatus: failedEnvStatus,
        phase: 'FAILED',
        message: msg,
      });
    } finally {
      clearInterval(heartbeatTimer);
      if (isolatedRootToClean && fs.existsSync(isolatedRootToClean)) {
        fs.rmSync(isolatedRootToClean, { recursive: true, force: true });
      }
    }
  }
}
