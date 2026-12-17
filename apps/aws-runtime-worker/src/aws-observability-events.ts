import {
  redactMetadataJson,
  redactSensitiveText,
} from '@deployforge/contracts';
import {
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  type DeployTarget,
  NotificationCategory,
  NotificationSeverity,
  Prisma,
  type PrismaClient,
} from '@deployforge/database';
import { redactAwsRuntimeOutput } from './config';

export async function recordAwsAudit(
  prisma: PrismaClient,
  params: {
    actorUserId?: string | null;
    actorType: AuditActorType;
    actorLabel: string;
    projectId?: string | null;
    projectName?: string | null;
    target?: DeployTarget | null;
    environmentId?: string | null;
    action: string;
    decision: AuditDecision;
    outcome: AuditOutcome;
    reasonCode?: string | null;
    summary: string;
    correlationId: string;
    metadata?: Record<string, unknown> | null;
    extraSecrets?: readonly string[];
  },
): Promise<void> {
  try {
    const cleanSummary = redactSensitiveText(
      redactAwsRuntimeOutput(params.summary, params.extraSecrets),
      params.extraSecrets,
    ).slice(0, 500);
    await prisma.auditLog.create({
      data: {
        actorUserId: params.actorUserId ?? null,
        actorType: params.actorType,
        actorLabel: redactSensitiveText(params.actorLabel, params.extraSecrets).slice(0, 120),
        projectId: params.projectId ?? null,
        projectName: params.projectName
          ? redactSensitiveText(params.projectName, params.extraSecrets).slice(0, 120)
          : null,
        target: params.target ?? null,
        environmentId: params.environmentId ?? null,
        action: params.action.slice(0, 64),
        decision: params.decision,
        outcome: params.outcome,
        reasonCode: params.reasonCode ? params.reasonCode.slice(0, 64) : null,
        summary: cleanSummary,
        correlationId: params.correlationId.slice(0, 128),
        metadata: params.metadata
          ? (redactMetadataJson(params.metadata, params.extraSecrets) as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      },
    });
  } catch {
    // Non-fatal so audit DB issues do not block AWS runtime processing
  }
}

export async function upsertAwsNotification(
  prisma: PrismaClient,
  params: {
    userId: string;
    projectId?: string | null;
    deploymentRunId?: string | null;
    runtimeOperationId?: string | null;
    infraOperationId?: string | null;
    severity: NotificationSeverity;
    category: NotificationCategory;
    title: string;
    message: string;
    linkPath?: string | null;
    dedupeKey: string;
    extraSecrets?: readonly string[];
  },
  publishUserHint?: (userId: string, notificationId: string) => Promise<void>,
): Promise<{ created: boolean; id: string } | null> {
  const safeTitle = redactSensitiveText(
    redactAwsRuntimeOutput(params.title, params.extraSecrets),
    params.extraSecrets,
  ).slice(0, 160);
  const safeMessage = redactSensitiveText(
    redactAwsRuntimeOutput(params.message, params.extraSecrets),
    params.extraSecrets,
  ).slice(0, 600);
  const safeLink =
    params.linkPath && params.linkPath.startsWith('/') ? params.linkPath.slice(0, 240) : null;

  try {
    const existing = await prisma.userNotification.findUnique({
      where: {
        userId_dedupeKey: {
          userId: params.userId,
          dedupeKey: params.dedupeKey.slice(0, 180),
        },
      },
      select: { id: true },
    });
    if (existing) {
      return { created: false, id: existing.id };
    }

    const row = await prisma.userNotification.create({
      data: {
        userId: params.userId,
        projectId: params.projectId ?? null,
        deploymentRunId: params.deploymentRunId ?? null,
        runtimeOperationId: params.runtimeOperationId ?? null,
        infraOperationId: params.infraOperationId ?? null,
        severity: params.severity,
        category: params.category,
        title: safeTitle,
        message: safeMessage,
        linkPath: safeLink,
        dedupeKey: params.dedupeKey.slice(0, 180),
      },
    });
    if (publishUserHint) {
      await publishUserHint(params.userId, row.id).catch(() => undefined);
    }
    return { created: true, id: row.id };
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return null;
    }
    return null;
  }
}
