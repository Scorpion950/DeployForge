import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  DeploymentJobPayloadSchema,
  type DeploymentJobPayload,
} from '@deployforge/contracts';
import {
  DeploymentOutboxStatus,
  DeploymentRunStatus,
  type DeploymentOutbox,
} from '@deployforge/database';
import { PrismaService } from '../prisma/prisma.service';
import { QueueService } from '../queue/queue.service';

function sanitizeOutboxError(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'Queue dispatch failed';
  return raw.slice(0, 300);
}

@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private pollTimer: NodeJS.Timeout | null = null;
  private isRelaying = false;
  private destroyed = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(QueueService) private readonly queueService: QueueService,
  ) {}

  onModuleInit(): void {
    const intervalMs = Math.max(
      200,
      Number(process.env.OUTBOX_RELAY_INTERVAL_MS || 1000),
    );
    this.pollTimer = setInterval(() => {
      void this.relayPendingBatch().catch((err) => {
        this.logger.warn(`Outbox relay poll error: ${sanitizeOutboxError(err)}`);
      });
    }, intervalMs);
    this.pollTimer.unref();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async publishRunNow(deploymentRunId: string): Promise<boolean> {
    if (this.destroyed) {
      return false;
    }
    const entry = await this.prisma.deploymentOutbox.findFirst({
      where: {
        deploymentRunId,
        status: DeploymentOutboxStatus.PENDING,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!entry) {
      return true;
    }
    return this.publishEntry(entry);
  }

  async relayPendingBatch(limit = 20): Promise<number> {
    if (this.destroyed || this.isRelaying) {
      return 0;
    }

    this.isRelaying = true;
    let publishedCount = 0;
    try {
      const entries = await this.prisma.deploymentOutbox.findMany({
        where: {
          status: DeploymentOutboxStatus.PENDING,
          nextAttemptAt: { lte: new Date() },
        },
        orderBy: { createdAt: 'asc' },
        take: limit,
      });

      for (const entry of entries) {
        const ok = await this.publishEntry(entry);
        if (ok) {
          publishedCount += 1;
        }
      }
      return publishedCount;
    } finally {
      this.isRelaying = false;
    }
  }

  private async publishEntry(entry: DeploymentOutbox): Promise<boolean> {
    const latest = await this.prisma.deploymentOutbox.findUnique({
      where: { id: entry.id },
      include: {
        deploymentRun: {
          select: { id: true, status: true },
        },
      },
    });

    if (!latest || latest.status === DeploymentOutboxStatus.PUBLISHED) {
      return true;
    }

    // If the run was already cancelled or finished before dispatch, retire the outbox entry.
    if (latest.deploymentRun.status !== DeploymentRunStatus.QUEUED) {
      await this.prisma.deploymentOutbox.updateMany({
        where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
        data: {
          status: DeploymentOutboxStatus.PUBLISHED,
          publishedAt: new Date(),
          lastError: null,
        },
      });
      return true;
    }

    const parsedPayload = DeploymentJobPayloadSchema.safeParse(latest.payload);
    if (!parsedPayload.success) {
      this.logger.error(`Invalid outbox payload for run ${latest.deploymentRunId}`);
      await this.prisma.deploymentOutbox.updateMany({
        where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
        data: {
          publishAttempts: { increment: 1 },
          lastError: 'Invalid outbox job payload.',
          nextAttemptAt: new Date(Date.now() + 60_000),
        },
      });
      return false;
    }

    const payload: DeploymentJobPayload = parsedPayload.data;

    try {
      await this.queueService.enqueueDeploymentValidation({
        jobId: latest.jobId,
        jobName: latest.jobName,
        payload,
      });

      await this.prisma.deploymentOutbox.updateMany({
        where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
        data: {
          status: DeploymentOutboxStatus.PUBLISHED,
          publishedAt: new Date(),
          publishAttempts: { increment: 1 },
          lastError: null,
        },
      });
      return true;
    } catch (error) {
      const nextAttemptCount = latest.publishAttempts + 1;
      const baseDelayMs = process.env.NODE_ENV === 'test' ? 200 : 1000;
      const delayMs = Math.min(baseDelayMs * Math.pow(2, Math.min(nextAttemptCount - 1, 4)), 15_000);
      const safeError = sanitizeOutboxError(error);

      await this.prisma.deploymentOutbox.updateMany({
        where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
        data: {
          publishAttempts: { increment: 1 },
          lastError: safeError,
          nextAttemptAt: new Date(Date.now() + delayMs),
        },
      });
      this.logger.warn(
        `Outbox dispatch deferred for run ${latest.deploymentRunId} (attempt ${nextAttemptCount}): ${safeError}`,
      );
      return false;
    }
  }
}
