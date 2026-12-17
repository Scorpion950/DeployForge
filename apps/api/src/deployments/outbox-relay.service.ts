import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  AwsRuntimeOperationJobPayloadSchema,
  DeploymentJobPayloadSchema,
  GitHubPushIntentJobPayloadSchema,
  InfraOperationJobPayloadSchema,
  RuntimeOperationJobPayloadSchema,
  type BullMQOrchestrationJobPayload,
} from '@deployforge/contracts';
import {
  AutomationTriggerStatus,
  DeploymentOutboxStatus,
  DeploymentRunStatus,
  DeployTarget,
  InfraOperationStatus,
  RuntimeOperationStatus,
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

  async publishOperationNow(runtimeOperationId: string): Promise<boolean> {
    if (this.destroyed) {
      return false;
    }
    const entry = await this.prisma.deploymentOutbox.findFirst({
      where: {
        runtimeOperationId,
        status: DeploymentOutboxStatus.PENDING,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!entry) {
      return true;
    }
    return this.publishEntry(entry);
  }

  async publishWebhookIntentNow(webhookIntentId: string): Promise<boolean> {
    if (this.destroyed) {
      return false;
    }
    const entry = await this.prisma.deploymentOutbox.findFirst({
      where: {
        webhookIntentId,
        status: DeploymentOutboxStatus.PENDING,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!entry) {
      return true;
    }
    return this.publishEntry(entry);
  }

  async publishInfraOperationNow(infraOperationId: string): Promise<boolean> {
    if (this.destroyed) {
      return false;
    }
    const entry = await this.prisma.deploymentOutbox.findFirst({
      where: {
        infraOperationId,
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
        runtimeOperation: {
          select: { id: true, status: true, target: true },
        },
        infraOperation: {
          select: { id: true, status: true },
        },
        webhookIntent: {
          select: { id: true, status: true },
        },
      },
    });

    if (!latest || latest.status === DeploymentOutboxStatus.PUBLISHED) {
      return true;
    }

    let payload: BullMQOrchestrationJobPayload;

    if (latest.runtimeOperationId && latest.runtimeOperation) {
      if (latest.runtimeOperation.status !== RuntimeOperationStatus.QUEUED) {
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

      if (latest.runtimeOperation.target === DeployTarget.AWS) {
        const parsedAwsOp = AwsRuntimeOperationJobPayloadSchema.safeParse(latest.payload);
        if (!parsedAwsOp.success) {
          this.logger.error(
            `Invalid AWS runtime outbox payload for operation ${latest.runtimeOperationId}`,
          );
          await this.prisma.deploymentOutbox.updateMany({
            where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
            data: {
              publishAttempts: { increment: 1 },
              lastError: 'Invalid AWS runtime outbox job payload.',
              nextAttemptAt: new Date(Date.now() + 60_000),
            },
          });
          return false;
        }
        payload = parsedAwsOp.data;
      } else {
        const parsedOp = RuntimeOperationJobPayloadSchema.safeParse(latest.payload);
        if (!parsedOp.success) {
          this.logger.error(
            `Invalid runtime outbox payload for operation ${latest.runtimeOperationId}`,
          );
          await this.prisma.deploymentOutbox.updateMany({
            where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
            data: {
              publishAttempts: { increment: 1 },
              lastError: 'Invalid runtime outbox job payload.',
              nextAttemptAt: new Date(Date.now() + 60_000),
            },
          });
          return false;
        }
        payload = parsedOp.data;
      }
    } else if (latest.infraOperationId && latest.infraOperation) {
      if (latest.infraOperation.status !== InfraOperationStatus.QUEUED) {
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

      const parsedInfraOp = InfraOperationJobPayloadSchema.safeParse(latest.payload);
      if (!parsedInfraOp.success) {
        this.logger.error(
          `Invalid infra outbox payload for operation ${latest.infraOperationId}`,
        );
        await this.prisma.deploymentOutbox.updateMany({
          where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
          data: {
            publishAttempts: { increment: 1 },
            lastError: 'Invalid infra outbox job payload.',
            nextAttemptAt: new Date(Date.now() + 60_000),
          },
        });
        return false;
      }
      payload = parsedInfraOp.data;
    } else if (latest.deploymentRunId && latest.deploymentRun) {
      // If the run was already cancelled or moved past its queued state before dispatch, retire the outbox entry.
      if (
        latest.deploymentRun.status !== DeploymentRunStatus.QUEUED &&
        latest.deploymentRun.status !== DeploymentRunStatus.BUILD_QUEUED
      ) {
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
      payload = parsedPayload.data;
    } else if (latest.webhookIntentId && latest.webhookIntent) {
      if (latest.webhookIntent.status !== AutomationTriggerStatus.QUEUED) {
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

      const parsedIntent = GitHubPushIntentJobPayloadSchema.safeParse(latest.payload);
      if (!parsedIntent.success) {
        this.logger.error(`Invalid webhook intent outbox payload ${latest.webhookIntentId}`);
        await this.prisma.deploymentOutbox.updateMany({
          where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
          data: {
            publishAttempts: { increment: 1 },
            lastError: 'Invalid webhook intent outbox job payload.',
            nextAttemptAt: new Date(Date.now() + 60_000),
          },
        });
        return false;
      }
      payload = parsedIntent.data;
    } else {
      await this.prisma.deploymentOutbox.updateMany({
        where: { id: latest.id, status: DeploymentOutboxStatus.PENDING },
        data: {
          status: DeploymentOutboxStatus.PUBLISHED,
          publishedAt: new Date(),
          lastError: 'Orphaned outbox entry retired.',
        },
      });
      return true;
    }

    try {
      if (payload && 'kind' in payload && payload.kind === 'INFRA_OPERATION') {
        await this.queueService.enqueueInfraOperation({
          jobId: latest.jobId,
          jobName: latest.jobName,
          payload,
        });
      } else if (payload && 'kind' in payload && payload.kind === 'AWS_RUNTIME_OPERATION') {
        await this.queueService.enqueueAwsRuntimeOperation({
          jobId: latest.jobId,
          jobName: latest.jobName,
          payload,
        });
      } else {
        await this.queueService.enqueueDeploymentValidation({
          jobId: latest.jobId,
          jobName: latest.jobName,
          payload,
        });
      }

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
