import { Worker } from 'bullmq';
import Redis from 'ioredis';
import { z } from 'zod';
import {
  AWS_RUNTIME_QUEUE_NAME,
  AWS_RUNTIME_WORKER_HEARTBEAT_KEY,
  AwsRuntimeOperationJobPayloadSchema,
  DEPLOYMENT_RUN_EVENTS_CHANNEL,
  DEPLOYMENT_RUNTIME_EVENTS_CHANNEL,
  USER_NOTIFICATIONS_CHANNEL,
} from '@deployforge/contracts';
import { PrismaClient } from '@deployforge/database';
import { AwsRuntimeProcessor } from './aws-runtime-processor';
import { AwsCloudWatchCollector } from './cloudwatch-client';
import { ProcessCommandRunner } from './command-runner';
import { loadAwsRuntimeWorkerConfig } from './config';
import { deleteReviewedEcrImages, listEcrImageInventory } from './ecr-inventory';

const EcrInventoryJobSchema = z
  .object({
    kind: z.literal('ECR_INVENTORY'),
    projectId: z.string().uuid(),
    infraEnvironmentId: z.string().uuid(),
  })
  .strict();

const EcrDeleteJobSchema = z
  .object({
    kind: z.literal('ECR_DELETE_IMAGES'),
    projectId: z.string().uuid(),
    infraEnvironmentId: z.string().uuid(),
    imageDigests: z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/)).min(1),
    confirmRepositoryName: z.string().min(1),
  })
  .strict();

async function bootstrap(): Promise<void> {
  const config = loadAwsRuntimeWorkerConfig();
  const prisma = new PrismaClient();
  const pubClient = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    enableOfflineQueue: false,
    lazyConnect: true,
  });

  await prisma.$connect();
  await prisma.$queryRaw`SELECT 1 FROM "application_runtimes" LIMIT 0`;
  await pubClient.connect();

  const runner = new ProcessCommandRunner();
  const processor = new AwsRuntimeProcessor({
    prisma,
    runner,
    config,
    notifyRunEvent: async (runId, seq) => {
      if (pubClient.status === 'ready') {
        await pubClient.publish(
          DEPLOYMENT_RUN_EVENTS_CHANNEL,
          JSON.stringify({ runId, seq }),
        );
      }
    },
    notifyRuntimeEvent: async (payload) => {
      if (pubClient.status === 'ready') {
        await pubClient.publish(
          DEPLOYMENT_RUNTIME_EVENTS_CHANNEL,
          JSON.stringify(payload),
        );
      }
    },
    notifyUserNotification: async (userId, notificationId) => {
      if (pubClient.status === 'ready') {
        await pubClient.publish(
          USER_NOTIFICATIONS_CHANNEL,
          JSON.stringify({ userId, notificationId }),
        );
      }
    },
  });

  await processor.recoverAbandonedOperations();

  const publishHeartbeat = async () => {
    if (pubClient.status !== 'ready') return;
    await pubClient
      .set(
        AWS_RUNTIME_WORKER_HEARTBEAT_KEY,
        JSON.stringify({
          aliveAt: new Date().toISOString(),
          awsInfraEnabled: config.awsInfraEnabled,
          awsRuntimeEnabled: config.awsRuntimeEnabled,
          runtimeProfileConfigured: Boolean(config.runtimeProfile),
        }),
        'EX',
        35,
      )
      .catch(() => undefined);
  };
  await publishHeartbeat();

  const bullWorker = new Worker(
    AWS_RUNTIME_QUEUE_NAME,
    async (job) => {
      const parsedOp = AwsRuntimeOperationJobPayloadSchema.safeParse(job.data);
      if (parsedOp.success) {
        return processor.processRuntimeOperationJob(parsedOp.data);
      }

      const parsedInv = EcrInventoryJobSchema.safeParse(job.data);
      if (parsedInv.success) {
        return listEcrImageInventory({
          prisma,
          config,
          runner,
          projectId: parsedInv.data.projectId,
          infraEnvironmentId: parsedInv.data.infraEnvironmentId,
        });
      }

      const parsedDel = EcrDeleteJobSchema.safeParse(job.data);
      if (parsedDel.success) {
        return deleteReviewedEcrImages({
          prisma,
          config,
          runner,
          projectId: parsedDel.data.projectId,
          infraEnvironmentId: parsedDel.data.infraEnvironmentId,
          imageDigests: parsedDel.data.imageDigests,
          confirmRepositoryName: parsedDel.data.confirmRepositoryName,
        });
      }

      return { outcome: 'ignored_malformed' };
    },
    {
      connection: {
        url: config.redisUrl,
        maxRetriesPerRequest: null,
      },
      concurrency: config.concurrency,
      lockDuration: config.lockDurationMs,
    },
  );

  const heartbeatTimer = setInterval(() => void publishHeartbeat(), 10_000);
  heartbeatTimer.unref();

  const sweepTimer = setInterval(() => {
    void processor.recoverAbandonedOperations().catch(() => undefined);
  }, 15_000);
  sweepTimer.unref();

  const reconcileTimer = setInterval(() => {
    void processor.reconcileAndCollectLogsTick().catch(() => undefined);
  }, config.reconcileIntervalMs);
  reconcileTimer.unref();

  const cloudWatchCollector = new AwsCloudWatchCollector(prisma, pubClient, runner, config);
  const cloudWatchTimer = setInterval(() => {
    void cloudWatchCollector.collectTick().catch(() => undefined);
  }, config.cloudwatchCollectionIntervalMs ?? 60_000);
  cloudWatchTimer.unref();

  console.log(
    `[DeployForge AWS Runtime Worker] Listening on "${AWS_RUNTIME_QUEUE_NAME}" (awsInfraEnabled=${config.awsInfraEnabled}, awsRuntimeEnabled=${config.awsRuntimeEnabled}, cwMetrics=${config.cloudwatchMetricsEnabled}, cwLogs=${config.cloudwatchLogsEnabled}).`,
  );

  const shutdown = async () => {
    clearInterval(heartbeatTimer);
    clearInterval(sweepTimer);
    clearInterval(reconcileTimer);
    clearInterval(cloudWatchTimer);
    await pubClient.del(AWS_RUNTIME_WORKER_HEARTBEAT_KEY).catch(() => undefined);
    await bullWorker.close().catch(() => undefined);
    await pubClient.quit().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('[DeployForge AWS Runtime Worker] Fatal startup error:', err);
  process.exit(1);
});
