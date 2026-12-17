import * as crypto from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  GITHUB_PUSH_INTENT_JOB_NAME,
  type GitHubPushIntentJobPayload,
  type InfraObservedResourcesDto,
  type ProjectAutomationDetailResponseDto,
  type ProjectAutomationRuleDto,
  type ResumeAutomationRuleInput,
  type UpdateAutomationRuleInput,
  type WebhookDeliveryReceiptDto,
} from '@deployforge/contracts';
import {
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  AutomationTriggerStatus,
  DeploymentOutboxStatus,
  DeployTarget,
  InfraEnvironmentStatus,
  NotificationCategory,
  NotificationSeverity,
  Prisma,
  WebhookDeliveryOutcome,
  type ProjectAutomationRule,
} from '@deployforge/database';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { loadAppConfig } from '../config/app-config';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import { DeploymentsService } from './deployments.service';
import { OutboxRelayService } from './outbox-relay.service';

const FullShaRegex = /^[0-9a-f]{40}$/i;
const ZeroSha = '0000000000000000000000000000000000000000';

const GitHubPushPayloadSchema = z.object({
  ref: z.string().min(1),
  after: z.string().regex(FullShaRegex),
  deleted: z.boolean().optional().default(false),
  forced: z.boolean().optional().default(false),
  repository: z.object({
    id: z.union([z.number(), z.string()]),
    full_name: z.string().min(3),
  }),
  installation: z.object({
    id: z.union([z.number(), z.string()]),
  }),
});

@Injectable()
export class GitHubWebhookService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(DeploymentsService) private readonly deploymentsService: DeploymentsService,
    @Inject(OutboxRelayService) private readonly outboxRelay: OutboxRelayService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(NotificationsService) private readonly notificationsService: NotificationsService,
  ) {}

  private isWebhookConfigured(): boolean {
    return loadAppConfig().github.webhookSecret.length > 0;
  }

  private toRuleDto(rule: ProjectAutomationRule): ProjectAutomationRuleDto {
    return {
      id: rule.id,
      projectId: rule.projectId,
      target: rule.target,
      enabled: rule.enabled,
      paused: rule.paused,
      pauseReason: rule.pauseReason,
      pausedAt: rule.pausedAt?.toISOString() ?? null,
      repoFullName: rule.repoFullName,
      githubRepoId: rule.githubRepoId,
      installationId: rule.installationId,
      branch: rule.branch,
      approvedConfigVersion: rule.approvedConfigVersion,
      awsOperatorOptIn: rule.awsOperatorOptIn,
      consentVersion: rule.consentVersion,
      consentedAt: rule.consentedAt?.toISOString() ?? null,
      lastDeliveryId: rule.lastDeliveryId,
      lastDeliveryOutcome: rule.lastDeliveryOutcome,
      lastDeliveryReason: rule.lastDeliveryReason,
      lastDeliveryAt: rule.lastDeliveryAt?.toISOString() ?? null,
      version: rule.version,
      webhookConfigured: this.isWebhookConfigured(),
      updatedAt: rule.updatedAt.toISOString(),
    };
  }

  async getAutomationDetail(
    userId: string,
    projectId: string,
  ): Promise<ProjectAutomationDetailResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const [rules, intents] = await Promise.all([
      this.prisma.projectAutomationRule.findMany({
        where: { projectId },
        orderBy: { target: 'asc' },
      }),
      this.prisma.webhookDeploymentIntent.findMany({
        where: { projectId },
        include: { delivery: true },
        orderBy: { createdAt: 'desc' },
        take: 15,
      }),
    ]);

    const repoIds = Array.from(new Set(rules.map((r) => r.githubRepoId).filter((v): v is string => Boolean(v))));
    const recentRawDeliveries =
      repoIds.length > 0
        ? await this.prisma.gitHubWebhookDelivery.findMany({
            where: { githubRepoId: { in: repoIds } },
            orderBy: { receivedAt: 'desc' },
            take: 15,
          })
        : [];

    const intentByDeliveryId = new Map<string, (typeof intents)[number]>();
    for (const intent of intents) {
      if (!intentByDeliveryId.has(intent.deliveryId)) {
        intentByDeliveryId.set(intent.deliveryId, intent);
      }
    }

    const combinedReceipts: WebhookDeliveryReceiptDto[] = recentRawDeliveries.map((d) => {
      const matchedIntent = intentByDeliveryId.get(d.id) ?? null;
      return {
        id: d.id,
        deliveryGuid: d.deliveryGuid,
        eventType: d.eventType,
        repoFullName: d.repoFullName,
        ref: d.ref,
        afterSha: d.afterSha,
        forced: d.forced,
        outcome: d.outcome,
        reason: matchedIntent?.reason ?? d.reason,
        receivedAt: d.receivedAt.toISOString(),
        processedAt: d.processedAt?.toISOString() ?? null,
        intentStatus: matchedIntent?.status ?? null,
        deploymentRunId: matchedIntent?.deploymentRunId ?? null,
      };
    });

    return {
      webhookConfigured: this.isWebhookConfigured(),
      rules: rules.map((r) => this.toRuleDto(r)),
      recentDeliveries: combinedReceipts,
    };
  }

  async updateAutomationRule(
    userId: string,
    projectId: string,
    input: UpdateAutomationRuleInput,
  ): Promise<ProjectAutomationRuleDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const target = input.target as DeployTarget;

    const [project, repo, config, existing] = await Promise.all([
      this.prisma.project.findUniqueOrThrow({
        where: { id: projectId },
        include: { owner: { select: { email: true } } },
      }),
      this.prisma.projectRepository.findUnique({ where: { projectId } }),
      this.prisma.applicationConfig.findUnique({
        where: { projectId_target: { projectId, target } },
      }),
      this.prisma.projectAutomationRule.findUnique({
        where: { projectId_target: { projectId, target } },
      }),
    ]);

    if (
      input.expectedVersion !== undefined &&
      existing &&
      existing.version !== input.expectedVersion
    ) {
      throw new ConflictException({
        code: 'AUTOMATION_VERSION_CONFLICT',
        message: 'Automation settings were updated elsewhere. Refresh and retry.',
      });
    }

    if (!input.enabled) {
      const disabled = await this.prisma.projectAutomationRule.upsert({
        where: { projectId_target: { projectId, target } },
        create: {
          projectId,
          target,
          enabled: false,
          paused: false,
          branch: input.branch.trim(),
          repoFullName: repo?.fullName ?? null,
          githubRepoId: repo?.githubRepoId ?? null,
          installationId: repo?.installationId ?? null,
          approvedConfigVersion: config?.version ?? null,
        },
        update: {
          enabled: false,
          paused: false,
          pauseReason: null,
          pausedAt: null,
          branch: input.branch.trim(),
          version: { increment: 1 },
        },
      });
      await this.prisma.webhookDeploymentIntent.updateMany({
        where: { ruleId: disabled.id, status: AutomationTriggerStatus.QUEUED },
        data: { status: AutomationTriggerStatus.CANCELLED, reason: 'Automation disabled by owner.' },
      });
      await this.auditService.record({
        actorUserId: userId,
        actorType: AuditActorType.USER,
        actorLabel: project.owner.email,
        projectId,
        projectName: project.name,
        target,
        action: 'AUTOMATION_DISABLED',
        decision: AuditDecision.ALLOW,
        outcome: AuditOutcome.SUCCEEDED,
        summary: `Disabled GitHub push auto-deploy for ${target} (${disabled.branch}).`,
        correlationId: disabled.id,
        metadata: { branch: disabled.branch },
      });
      return this.toRuleDto(disabled);
    }

    if (!input.confirmPolicy) {
      throw new BadRequestException({
        code: 'AUTOMATION_CONFIRMATION_REQUIRED',
        message: 'Confirm trusted branch push policy before enabling automatic deployments.',
      });
    }
    if (!repo || !repo.installationId) {
      throw new ConflictException({
        code: 'REPOSITORY_NOT_BOUND',
        message: 'Connect an authorized GitHub App repository to this project first.',
      });
    }
    const auth = await this.deploymentsService.isRepositoryAuthorizedForBuild(repo.fullName);
    if (!auth.authorized) {
      throw new ForbiddenException({
        code: 'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
        message: auth.reason || `Repository "${repo.fullName}" is not in the trusted execution allowlist.`,
      });
    }
    if (!config) {
      throw new ConflictException({
        code: 'APP_CONFIG_REQUIRED',
        message: `Save verified ${target} application build/runtime settings before enabling push deployments.`,
      });
    }

    if (target === DeployTarget.AWS) {
      const cfg = loadAppConfig();
      if (!cfg.infra.awsEnabled || !cfg.infra.awsRuntimeEnabled) {
        throw new ConflictException({
          code: 'AWS_RUNTIME_DISABLED',
          message: 'AWS push automation requires INFRA_AWS_ENABLED=true and AWS_RUNTIME_ENABLED=true.',
        });
      }
      if (!input.awsOperatorOptIn) {
        throw new BadRequestException({
          code: 'AWS_OPERATOR_OPT_IN_REQUIRED',
          message:
            'Enabling AWS automatic push deployments requires explicit operator opt-in acknowledging EC2/ECR runtime usage on an already provisioned READY host.',
        });
      }
      const allowedEmails = cfg.infra.operatorEmails;
      if (allowedEmails.length > 0 && !allowedEmails.includes(project.owner.email.toLowerCase())) {
        throw new ForbiddenException({
          code: 'OPERATOR_APPROVAL_REQUIRED',
          message: 'Only authorized AWS operators can opt into automated AWS deployments.',
        });
      }
      const infraEnv = await this.prisma.infraEnvironment.findUnique({ where: { projectId } });
      const obs = infraEnv?.observedResources as InfraObservedResourcesDto | null;
      if (
        !infraEnv ||
        infraEnv.status !== InfraEnvironmentStatus.READY ||
        obs?.bootstrapVerified !== true ||
        obs.instanceState !== 'running' ||
        obs.ssmPingStatus !== 'Online'
      ) {
        throw new ConflictException({
          code: 'AWS_INFRA_NOT_READY',
          message:
            'AWS push automation can only be enabled when the EC2 infrastructure is already READY, running, and SSM Online.',
        });
      }
    }

    const now = new Date();
    const saved = await this.prisma.projectAutomationRule.upsert({
      where: { projectId_target: { projectId, target } },
      create: {
        projectId,
        target,
        enabled: true,
        paused: false,
        repoFullName: repo.fullName,
        githubRepoId: repo.githubRepoId,
        installationId: repo.installationId,
        branch: input.branch.trim(),
        approvedConfigVersion: config.version,
        awsOperatorOptIn: target === DeployTarget.AWS ? Boolean(input.awsOperatorOptIn) : false,
        awsOperatorUserId: target === DeployTarget.AWS ? userId : null,
        consentVersion: (existing?.consentVersion ?? 0) + 1,
        consentedByUserId: userId,
        consentedAt: now,
      },
      update: {
        enabled: true,
        paused: false,
        pauseReason: null,
        pausedAt: null,
        repoFullName: repo.fullName,
        githubRepoId: repo.githubRepoId,
        installationId: repo.installationId,
        branch: input.branch.trim(),
        approvedConfigVersion: config.version,
        awsOperatorOptIn: target === DeployTarget.AWS ? Boolean(input.awsOperatorOptIn) : false,
        awsOperatorUserId: target === DeployTarget.AWS ? userId : null,
        consentVersion: { increment: 1 },
        consentedByUserId: userId,
        consentedAt: now,
        version: { increment: 1 },
      },
    });

    await this.auditService.record({
      actorUserId: userId,
      actorType: AuditActorType.USER,
      actorLabel: project.owner.email,
      projectId,
      projectName: project.name,
      target,
      action: 'AUTOMATION_ENABLED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Enabled GitHub push auto-deploy on "${saved.branch}" for ${target} (config v${saved.approvedConfigVersion}).`,
      correlationId: saved.id,
      metadata: {
        branch: saved.branch,
        approvedConfigVersion: saved.approvedConfigVersion,
        awsOperatorOptIn: saved.awsOperatorOptIn,
      },
    });

    return this.toRuleDto(saved);
  }

  async resumeAutomationRule(
    userId: string,
    projectId: string,
    input: ResumeAutomationRuleInput,
  ): Promise<ProjectAutomationRuleDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const target = input.target as DeployTarget;
    const [rule, config, repo] = await Promise.all([
      this.prisma.projectAutomationRule.findUnique({
        where: { projectId_target: { projectId, target } },
      }),
      this.prisma.applicationConfig.findUnique({
        where: { projectId_target: { projectId, target } },
      }),
      this.prisma.projectRepository.findUnique({ where: { projectId } }),
    ]);

    if (!rule || !rule.enabled) {
      throw new NotFoundException({
        code: 'AUTOMATION_NOT_ENABLED',
        message: 'Automatic push deployment is not enabled for this target.',
      });
    }
    if (input.expectedVersion !== undefined && rule.version !== input.expectedVersion) {
      throw new ConflictException({
        code: 'AUTOMATION_VERSION_CONFLICT',
        message: 'Automation settings changed elsewhere. Refresh and retry.',
      });
    }
    if (!repo || !repo.installationId || !config) {
      throw new ConflictException({
        code: 'AUTOMATION_PREREQUISITES_MISSING',
        message: 'Repository binding and application configuration must exist before resuming.',
      });
    }

    const updated = await this.prisma.projectAutomationRule.update({
      where: { id: rule.id },
      data: {
        paused: false,
        pauseReason: null,
        pausedAt: null,
        approvedConfigVersion: config.version,
        repoFullName: repo.fullName,
        githubRepoId: repo.githubRepoId,
        installationId: repo.installationId,
        consentedAt: new Date(),
        consentedByUserId: userId,
        version: { increment: 1 },
      },
    });
    await this.auditService.record({
      actorUserId: userId,
      actorType: AuditActorType.USER,
      actorLabel: 'owner',
      projectId,
      target,
      action: 'AUTOMATION_RESUMED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Resumed paused GitHub push auto-deploy on "${updated.branch}" for ${target}.`,
      correlationId: updated.id,
      metadata: { branch: updated.branch, approvedConfigVersion: config.version },
    });
    return this.toRuleDto(updated);
  }

  async ingestGitHubWebhook(params: {
    rawBody: Buffer | undefined;
    signatureHeader: string | string[] | undefined;
    eventHeader: string | string[] | undefined;
    deliveryHeader: string | string[] | undefined;
    contentTypeHeader: string | string[] | undefined;
  }): Promise<{ received: boolean; outcome: string; deliveryId?: string }> {
    const config = loadAppConfig();
    const secret = config.github.webhookSecret;
    if (!secret) {
      throw new ServiceUnavailableException({
        code: 'GITHUB_WEBHOOK_NOT_CONFIGURED',
        message: 'GitHub webhook ingestion is disabled because GITHUB_WEBHOOK_SECRET is not configured.',
      });
    }

    const ct = Array.isArray(params.contentTypeHeader)
      ? params.contentTypeHeader[0]
      : params.contentTypeHeader;
    if (!ct || !ct.toLowerCase().includes('application/json')) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_WEBHOOK_CONTENT_TYPE',
        message: 'Webhook request must use application/json.',
      });
    }

    if (!params.rawBody || params.rawBody.length === 0 || params.rawBody.length > 256 * 1024) {
      throw new BadRequestException({
        code: 'INVALID_WEBHOOK_BODY_SIZE',
        message: 'Webhook payload missing or exceeds 256 KiB limit.',
      });
    }

    if (Array.isArray(params.signatureHeader) || typeof params.signatureHeader !== 'string') {
      throw new UnauthorizedException({
        code: 'MISSING_OR_DUPLICATE_SIGNATURE',
        message: 'Missing or ambiguous X-Hub-Signature-256 header.',
      });
    }
    const providedSig = params.signatureHeader.trim();
    if (!/^sha256=[0-9a-f]{64}$/i.test(providedSig)) {
      throw new UnauthorizedException({
        code: 'MALFORMED_WEBHOOK_SIGNATURE',
        message: 'Invalid X-Hub-Signature-256 format.',
      });
    }

    const expectedHex = crypto
      .createHmac('sha256', secret)
      .update(params.rawBody)
      .digest('hex');
    const providedBuf = Buffer.from(providedSig.toLowerCase(), 'utf8');
    const expectedBuf = Buffer.from(`sha256=${expectedHex}`, 'utf8');
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new UnauthorizedException({
        code: 'INVALID_WEBHOOK_SIGNATURE',
        message: 'Webhook signature verification failed.',
      });
    }

    const eventType = Array.isArray(params.eventHeader)
      ? params.eventHeader[0]?.trim()
      : params.eventHeader?.trim();
    const deliveryGuid = Array.isArray(params.deliveryHeader)
      ? params.deliveryHeader[0]?.trim()
      : params.deliveryHeader?.trim();

    if (!eventType || !deliveryGuid || deliveryGuid.length > 128) {
      throw new BadRequestException({
        code: 'MISSING_GITHUB_DELIVERY_HEADERS',
        message: 'X-GitHub-Event and X-GitHub-Delivery headers are required.',
      });
    }

    let parsedJson: Record<string, unknown>;
    try {
      parsedJson = JSON.parse(params.rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new BadRequestException({
        code: 'INVALID_WEBHOOK_JSON',
        message: 'Malformed JSON body.',
      });
    }

    const payloadSha256 = crypto.createHash('sha256').update(params.rawBody).digest('hex');
    const existingDelivery = await this.prisma.gitHubWebhookDelivery.findUnique({
      where: { provider_deliveryGuid: { provider: 'github', deliveryGuid } },
    });
    if (existingDelivery) {
      if (existingDelivery.payloadSha256 !== payloadSha256) {
        throw new ConflictException({
          code: 'DELIVERY_FINGERPRINT_MISMATCH',
          message: 'Duplicate X-GitHub-Delivery GUID presented conflicting payload content.',
        });
      }
      return {
        received: true,
        outcome: 'duplicate',
        deliveryId: existingDelivery.id,
      };
    }

    const now = new Date();
    if (eventType === 'ping') {
      const created = await this.prisma.gitHubWebhookDelivery.create({
        data: {
          provider: 'github',
          deliveryGuid,
          eventType: 'ping',
          payloadSha256,
          outcome: WebhookDeliveryOutcome.ACCEPTED,
          reason: 'Ping signature verified.',
          processedAt: now,
        },
      });
      return { received: true, outcome: 'ping_ok', deliveryId: created.id };
    }

    if (eventType === 'installation' || eventType === 'installation_repositories') {
      const action = typeof parsedJson.action === 'string' ? parsedJson.action : null;
      const instObj = parsedJson.installation as { id?: number | string } | undefined;
      const instId = instObj?.id ? String(instObj.id) : null;
      const removedRepos = Array.isArray(parsedJson.repositories_removed)
        ? (parsedJson.repositories_removed as Array<{ id?: number | string }>)
            .map((r) => (r?.id ? String(r.id) : null))
            .filter((v): v is string => Boolean(v))
        : [];

      const created = await this.prisma.$transaction(async (tx) => {
        if (eventType === 'installation' && instId && (action === 'deleted' || action === 'suspend')) {
          await tx.projectAutomationRule.updateMany({
            where: { installationId: instId, enabled: true },
            data: {
              enabled: false,
              paused: true,
              pausedAt: now,
              pauseReason: `GitHub App installation ${action}.`,
            },
          });
        } else if (
          eventType === 'installation_repositories' &&
          action === 'removed' &&
          removedRepos.length > 0
        ) {
          await tx.projectAutomationRule.updateMany({
            where: { githubRepoId: { in: removedRepos }, enabled: true },
            data: {
              enabled: false,
              paused: true,
              pausedAt: now,
              pauseReason: 'Repository removed from GitHub App installation.',
            },
          });
        }

        return tx.gitHubWebhookDelivery.create({
          data: {
            provider: 'github',
            deliveryGuid,
            eventType,
            action,
            payloadSha256,
            installationId: instId,
            outcome: WebhookDeliveryOutcome.IGNORED,
            reason: `Processed ${eventType}.${action ?? 'event'} governance update.`,
            processedAt: now,
          },
        });
      });

      if (eventType === 'installation' && instId && (action === 'deleted' || action === 'suspend')) {
        const affectedRules = await this.prisma.projectAutomationRule.findMany({
          where: { installationId: instId, enabled: true },
          include: { project: { select: { ownerId: true, name: true } } },
        });
        for (const r of affectedRules) {
          await this.auditService.record({
            actorUserId: r.project.ownerId,
            actorType: AuditActorType.GITHUB_WEBHOOK,
            actorLabel: 'github-webhook',
            projectId: r.projectId,
            projectName: r.project.name,
            target: r.target,
            action: 'AUTOMATION_REVOKED',
            decision: AuditDecision.SYSTEM,
            outcome: AuditOutcome.BLOCKED,
            reasonCode: `INSTALLATION_${action.toUpperCase()}`,
            summary: `Disabled push automation for ${r.project.name} after GitHub App installation ${action}.`,
            correlationId: created.id,
          });
        }
      }

      return { received: true, outcome: 'governance_processed', deliveryId: created.id };
    }

    if (eventType !== 'push') {
      const created = await this.prisma.gitHubWebhookDelivery.create({
        data: {
          provider: 'github',
          deliveryGuid,
          eventType,
          action: typeof parsedJson.action === 'string' ? parsedJson.action : null,
          payloadSha256,
          outcome: WebhookDeliveryOutcome.IGNORED,
          reason: `Unsupported event type "${eventType}".`,
          processedAt: now,
        },
      });
      return { received: true, outcome: 'ignored', deliveryId: created.id };
    }

    const pushParsed = GitHubPushPayloadSchema.safeParse(parsedJson);
    if (!pushParsed.success) {
      const created = await this.prisma.gitHubWebhookDelivery.create({
        data: {
          provider: 'github',
          deliveryGuid,
          eventType: 'push',
          payloadSha256,
          outcome: WebhookDeliveryOutcome.IGNORED,
          reason: 'Push payload missing required installation/repository/after SHA.',
          processedAt: now,
        },
      });
      return { received: true, outcome: 'ignored', deliveryId: created.id };
    }

    const push = pushParsed.data;
    const githubRepoId = String(push.repository.id);
    const installationId = String(push.installation.id);
    const repoFullName = push.repository.full_name;
    const ref = push.ref;
    const afterSha = push.after.toLowerCase();

    if (push.deleted || afterSha === ZeroSha || !ref.startsWith('refs/heads/')) {
      const created = await this.prisma.gitHubWebhookDelivery.create({
        data: {
          provider: 'github',
          deliveryGuid,
          eventType: 'push',
          payloadSha256,
          installationId,
          githubRepoId,
          repoFullName,
          ref,
          afterSha,
          forced: push.forced,
          outcome: WebhookDeliveryOutcome.IGNORED,
          reason: push.deleted || afterSha === ZeroSha
            ? 'Branch deletion event ignored.'
            : 'Non-branch ref ignored (only refs/heads/* supported).',
          processedAt: now,
        },
      });
      return { received: true, outcome: 'ignored', deliveryId: created.id };
    }

    const branch = ref.slice('refs/heads/'.length);
    const auth = await this.deploymentsService.isRepositoryAuthorizedForBuild(repoFullName);
    if (!auth.authorized) {
      const created = await this.prisma.gitHubWebhookDelivery.create({
        data: {
          provider: 'github',
          deliveryGuid,
          eventType: 'push',
          payloadSha256,
          installationId,
          githubRepoId,
          repoFullName,
          ref,
          afterSha,
          forced: push.forced,
          outcome: WebhookDeliveryOutcome.BLOCKED,
          reason: 'Repository is not trusted for automated execution.',
          processedAt: now,
        },
      });
      return { received: true, outcome: 'blocked', deliveryId: created.id };
    }

    const rules = await this.prisma.projectAutomationRule.findMany({
      where: {
        githubRepoId,
        installationId,
        branch,
        enabled: true,
      },
      include: {
        project: {
          include: {
            repository: true,
            appConfigs: true,
            infraEnvironment: true,
          },
        },
      },
    });

    if (rules.length === 0) {
      const created = await this.prisma.gitHubWebhookDelivery.create({
        data: {
          provider: 'github',
          deliveryGuid,
          eventType: 'push',
          payloadSha256,
          installationId,
          githubRepoId,
          repoFullName,
          ref,
          afterSha,
          forced: push.forced,
          outcome: WebhookDeliveryOutcome.IGNORED,
          reason: `No enabled push automation rule matches branch "${branch}".`,
          processedAt: now,
        },
      });
      return { received: true, outcome: 'ignored', deliveryId: created.id };
    }

    const queuedIntentIds: string[] = [];
    const deliveryRecord = await this.prisma.$transaction(async (tx) => {
      let acceptedCount = 0;
      let firstBlockedReason: string | null = null;

      const delivery = await tx.gitHubWebhookDelivery.create({
        data: {
          provider: 'github',
          deliveryGuid,
          eventType: 'push',
          payloadSha256,
          installationId,
          githubRepoId,
          repoFullName,
          ref,
          afterSha,
          forced: push.forced,
          outcome: WebhookDeliveryOutcome.ACCEPTED,
          processedAt: now,
        },
      });

      for (const rule of rules) {
        const boundRepo = rule.project.repository;
        const appConfig = rule.project.appConfigs.find((c) => c.target === rule.target) ?? null;

        let blockReason: string | null = null;
        if (rule.paused) {
          blockReason = rule.pauseReason || 'Automation rule is currently paused.';
        } else if (push.forced) {
          blockReason = 'Force push requires manual review before deployment.';
        } else if (
          !boundRepo ||
          boundRepo.githubRepoId !== githubRepoId ||
          boundRepo.installationId !== installationId
        ) {
          blockReason = 'Project repository binding or installation changed.';
        } else if (!appConfig || !rule.approvedConfigVersion || appConfig.version !== rule.approvedConfigVersion) {
          blockReason = 'Application configuration changed since automation consent.';
        } else if (rule.target === DeployTarget.AWS) {
          const env = rule.project.infraEnvironment;
          const obs = env?.observedResources as InfraObservedResourcesDto | null;
          if (!config.infra.awsEnabled || !config.infra.awsRuntimeEnabled) {
            blockReason = 'AWS push deployment disabled on server.';
          } else if (!rule.awsOperatorOptIn) {
            blockReason = 'AWS push automation lacks explicit operator opt-in.';
          } else if (
            !env ||
            env.status !== InfraEnvironmentStatus.READY ||
            obs?.bootstrapVerified !== true ||
            obs.instanceState !== 'running' ||
            obs.ssmPingStatus !== 'Online'
          ) {
            blockReason = 'AWS host is not READY, running, and SSM Online.';
          }
        }

        if (blockReason) {
          firstBlockedReason = firstBlockedReason ?? blockReason;
          await tx.projectAutomationRule.update({
            where: { id: rule.id },
            data: {
              lastDeliveryId: delivery.id,
              lastDeliveryOutcome: 'BLOCKED',
              lastDeliveryReason: blockReason,
              lastDeliveryAt: now,
            },
          });
          continue;
        }

        const fingerprint = crypto
          .createHash('sha256')
          .update(
            `${rule.projectId}|${rule.target}|${installationId}|${githubRepoId}|${branch}|${afterSha}|${rule.approvedConfigVersion}`,
          )
          .digest('hex');

        const existingIntent = await tx.webhookDeploymentIntent.findUnique({
          where: {
            ruleId_contentFingerprint: {
              ruleId: rule.id,
              contentFingerprint: fingerprint,
            },
          },
        });
        if (existingIntent) {
          await tx.projectAutomationRule.update({
            where: { id: rule.id },
            data: {
              lastDeliveryId: delivery.id,
              lastDeliveryOutcome: 'DUPLICATE',
              lastDeliveryReason: 'Identical push content already recorded.',
              lastDeliveryAt: now,
            },
          });
          continue;
        }

        const intentId = crypto.randomUUID();
        await tx.webhookDeploymentIntent.create({
          data: {
            id: intentId,
            ruleId: rule.id,
            deliveryId: delivery.id,
            projectId: rule.projectId,
            target: rule.target,
            installationId,
            githubRepoId,
            repoFullName,
            branch,
            commitSha: afterSha,
            configVersion: rule.approvedConfigVersion!,
            contentFingerprint: fingerprint,
            status: AutomationTriggerStatus.QUEUED,
            reason: `Queued from signed GitHub push ${afterSha.slice(0, 7)}.`,
          },
        });

        const payload: GitHubPushIntentJobPayload = {
          kind: 'GITHUB_PUSH_INTENT',
          webhookIntentId: intentId,
          projectId: rule.projectId,
          ruleId: rule.id,
          target: rule.target,
        };
        await tx.deploymentOutbox.create({
          data: {
            webhookIntentId: intentId,
            jobId: `push-intent-${intentId}`,
            jobName: GITHUB_PUSH_INTENT_JOB_NAME,
            payload: payload as unknown as Prisma.InputJsonValue,
            status: DeploymentOutboxStatus.PENDING,
          },
        });
        await tx.projectAutomationRule.update({
          where: { id: rule.id },
          data: {
            lastDeliveryId: delivery.id,
            lastDeliveryOutcome: 'ACCEPTED',
            lastDeliveryReason: `Accepted push ${afterSha.slice(0, 7)} on ${branch}.`,
            lastDeliveryAt: now,
          },
        });
        queuedIntentIds.push(intentId);
        acceptedCount += 1;
      }

      if (acceptedCount === 0) {
        return tx.gitHubWebhookDelivery.update({
          where: { id: delivery.id },
          data: {
            outcome: firstBlockedReason ? WebhookDeliveryOutcome.BLOCKED : WebhookDeliveryOutcome.DUPLICATE,
            reason: firstBlockedReason ?? 'Duplicate signed push content ignored.',
          },
        });
      }

      return tx.gitHubWebhookDelivery.update({
        where: { id: delivery.id },
        data: {
          reason: `Accepted for ${acceptedCount} project binding(s).`,
        },
      });
    });

    for (const intentId of queuedIntentIds) {
      void this.outboxRelay.publishWebhookIntentNow(intentId).catch(() => undefined);
    }

    for (const rule of rules) {
      const boundRepo = rule.project.repository;
      const appConfig = rule.project.appConfigs.find((c) => c.target === rule.target) ?? null;
      const isPausedOrBlocked =
        rule.paused ||
        push.forced ||
        !boundRepo ||
        boundRepo.githubRepoId !== githubRepoId ||
        boundRepo.installationId !== installationId ||
        !appConfig ||
        !rule.approvedConfigVersion ||
        appConfig.version !== rule.approvedConfigVersion;
      if (isPausedOrBlocked) {
        await this.auditService.record({
          actorUserId: rule.project.ownerId,
          actorType: AuditActorType.GITHUB_WEBHOOK,
          actorLabel: 'github-webhook',
          projectId: rule.projectId,
          projectName: rule.project.name,
          target: rule.target,
          action: 'GITHUB_PUSH_BLOCKED',
          decision: AuditDecision.DENY,
          outcome: AuditOutcome.BLOCKED,
          reasonCode: push.forced ? 'FORCE_PUSH_REQUIRES_REVIEW' : 'AUTOMATION_GATE_BLOCKED',
          summary: `Blocked GitHub push ${afterSha.slice(0, 7)} on "${branch}": ${deliveryRecord.reason ?? 'policy check did not allow automated rollout.'}`,
          correlationId: deliveryRecord.id,
          metadata: { deliveryId: deliveryRecord.id, commitSha: afterSha.slice(0, 12), branch },
        });
        await this.notificationsService.notifyUser({
          userId: rule.project.ownerId,
          projectId: rule.projectId,
          severity: NotificationSeverity.WARNING,
          category: NotificationCategory.DEPLOYMENT_FAILED,
          title: `${rule.project.name} push deployment blocked`,
          message: `Push ${afterSha.slice(0, 7)} to "${branch}" was blocked: ${deliveryRecord.reason ?? 'check push automation policy.'}`,
          linkPath: `/projects/${rule.projectId}?tab=automation`,
          dedupeKey: `webhook-blocked:${deliveryRecord.id}:${rule.id}`,
        });
      }
    }

    return {
      received: true,
      outcome: deliveryRecord.outcome.toLowerCase(),
      deliveryId: deliveryRecord.id,
    };
  }
}
