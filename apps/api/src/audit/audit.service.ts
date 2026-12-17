import { Inject, Injectable } from '@nestjs/common';
import {
  type AuditLogDto,
  type AuditLogListResponseDto,
  redactMetadataJson,
  redactSensitiveText,
} from '@deployforge/contracts';
import {
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  DeployTarget,
  Prisma,
  type AuditLog,
} from '@deployforge/database';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import { QueueService } from '../queue/queue.service';

export interface RecordAuditParams {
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
  dedupeDenyWindowMs?: number;
}

@Injectable()
export class AuditService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(QueueService) private readonly queueService: QueueService,
  ) {}

  toDto(row: AuditLog, sanitizeOperatorDetails = false): AuditLogDto {
    const rawMeta =
      row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : null;
    const redactedMeta = rawMeta ? (redactMetadataJson(rawMeta) as Record<string, unknown>) : null;
    if (sanitizeOperatorDetails && redactedMeta) {
      delete redactedMeta.internalIp;
      delete redactedMeta.fencingToken;
      delete redactedMeta.planSha256;
    }

    return {
      id: row.id,
      seq: row.seq,
      occurredAt: row.occurredAt.toISOString(),
      actorUserId: row.actorUserId,
      actorType: row.actorType,
      actorLabel: redactSensitiveText(row.actorLabel),
      projectId: row.projectId,
      projectName: row.projectName ? redactSensitiveText(row.projectName) : null,
      target: row.target,
      environmentId: row.environmentId,
      action: row.action,
      decision: row.decision,
      outcome: row.outcome,
      reasonCode: row.reasonCode,
      summary: redactSensitiveText(row.summary),
      correlationId: row.correlationId,
      metadata: redactedMeta,
    };
  }

  async record(params: RecordAuditParams): Promise<void> {
    try {
      if (params.decision === AuditDecision.DENY && params.dedupeDenyWindowMs !== 0) {
        const lockKey = `df:audit-deny:${params.actorUserId ?? params.actorLabel}:${params.projectId ?? 'global'}:${params.action}`;
        const ok = await this.queueService.acquireShortLock(
          lockKey,
          params.dedupeDenyWindowMs ?? 15_000,
        );
        if (!ok) {
          return;
        }
      }

      await this.prisma.auditLog.create({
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
          summary: redactSensitiveText(params.summary, params.extraSecrets).slice(0, 500),
          correlationId: params.correlationId.slice(0, 128),
          metadata: params.metadata
            ? (redactMetadataJson(params.metadata, params.extraSecrets) as Prisma.InputJsonValue)
            : Prisma.JsonNull,
        },
      });
    } catch {
      // Never abort user flow if secondary audit insert encounters transient load
    }
  }

  async listProjectActivity(params: {
    ownerId: string;
    projectId: string;
    action?: string;
    outcome?: AuditOutcome;
    from?: Date;
    to?: Date;
    cursor?: string;
    limit?: number;
  }): Promise<AuditLogListResponseDto> {
    await this.projectsService.findOneForOwner(params.ownerId, params.projectId);
    const take = Math.min(50, Math.max(1, params.limit ?? 20));
    const cursorSeq = params.cursor ? Number.parseInt(params.cursor, 10) : null;

    const where: Prisma.AuditLogWhereInput = {
      projectId: params.projectId,
      ...(params.action ? { action: params.action.trim() } : {}),
      ...(params.outcome ? { outcome: params.outcome } : {}),
      ...(params.from || params.to
        ? {
            occurredAt: {
              ...(params.from ? { gte: params.from } : {}),
              ...(params.to ? { lte: params.to } : {}),
            },
          }
        : {}),
      ...(cursorSeq && Number.isFinite(cursorSeq) ? { seq: { lt: cursorSeq } } : {}),
    };

    const baseWhere: Prisma.AuditLogWhereInput = {
      projectId: params.projectId,
      ...(params.action ? { action: params.action.trim() } : {}),
      ...(params.outcome ? { outcome: params.outcome } : {}),
      ...(params.from || params.to
        ? {
            occurredAt: {
              ...(params.from ? { gte: params.from } : {}),
              ...(params.to ? { lte: params.to } : {}),
            },
          }
        : {}),
    };

    const [rows, totalCount] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { seq: 'desc' },
        take: take + 1,
      }),
      this.prisma.auditLog.count({ where: baseWhere }),
    ]);

    const hasMore = rows.length > take;
    const sliced = rows.slice(0, take);
    const nextCursor = hasMore && sliced.length > 0 ? String(sliced[sliced.length - 1].seq) : null;

    return {
      items: sliced.map((r) => this.toDto(r, true)),
      nextCursor,
      totalCount,
    };
  }

  async listPlatformAudit(params: {
    projectId?: string;
    action?: string;
    outcome?: AuditOutcome;
    target?: DeployTarget;
    from?: Date;
    to?: Date;
    cursor?: string;
    limit?: number;
  }): Promise<AuditLogListResponseDto> {
    const take = Math.min(100, Math.max(1, params.limit ?? 30));
    const cursorSeq = params.cursor ? Number.parseInt(params.cursor, 10) : null;

    const baseWhere: Prisma.AuditLogWhereInput = {
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(params.action ? { action: params.action.trim() } : {}),
      ...(params.outcome ? { outcome: params.outcome } : {}),
      ...(params.target ? { target: params.target } : {}),
      ...(params.from || params.to
        ? {
            occurredAt: {
              ...(params.from ? { gte: params.from } : {}),
              ...(params.to ? { lte: params.to } : {}),
            },
          }
        : {}),
    };

    const where: Prisma.AuditLogWhereInput = {
      ...baseWhere,
      ...(cursorSeq && Number.isFinite(cursorSeq) ? { seq: { lt: cursorSeq } } : {}),
    };

    const [rows, totalCount] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { seq: 'desc' },
        take: take + 1,
      }),
      this.prisma.auditLog.count({ where: baseWhere }),
    ]);

    const hasMore = rows.length > take;
    const sliced = rows.slice(0, take);
    const nextCursor = hasMore && sliced.length > 0 ? String(sliced[sliced.length - 1].seq) : null;

    return {
      items: sliced.map((r) => this.toDto(r, false)),
      nextCursor,
      totalCount,
    };
  }
}
