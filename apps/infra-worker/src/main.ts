import { Worker } from 'bullmq';
import Redis from 'ioredis';
import {
  INFRA_ENVIRONMENT_EVENTS_CHANNEL,
  INFRA_QUEUE_NAME,
  INFRA_WORKER_HEARTBEAT_KEY,
  InfraOperationJobPayloadSchema,
} from '@deployforge/contracts';
import { PrismaClient } from '@deployforge/database';
import { ProcessCommandRunner } from './command-runner';
import { loadInfraWorkerConfig } from './config';
import { InfraValidationProcessor } from './infra-processor';

async function bootstrap(): Promise<void> {
  const config = loadInfraWorkerConfig();
  const prisma = new PrismaClient();
  const pubClient = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    enableOfflineQueue: false,
    lazyConnect: true,
  });

  await prisma.$connect();
  await prisma.$queryRaw`SELECT 1 FROM "infra_environments" LIMIT 0`;
  await pubClient.connect();

  const processor = new InfraValidationProcessor(
    prisma,
    new ProcessCommandRunner(),
    config,
    async (payload) => {
      if (pubClient.status === 'ready') {
        await pubClient.publish(INFRA_ENVIRONMENT_EVENTS_CHANNEL, JSON.stringify(payload));
      }
    },
  );

  await processor.recoverAbandonedLeases();

  let currentJobId: string | null = null;
  let currentJobName: string | null = null;
  const startedAt = new Date().toISOString();

  const publishHeartbeat = async () => {
    if (pubClient.status !== 'ready') return;
    await pubClient
      .set(
        INFRA_WORKER_HEARTBEAT_KEY,
        JSON.stringify({
          worker: 'infra-worker',
          pid: process.pid,
          startedAt,
          lastBeatAt: new Date().toISOString(),
          status: currentJobId ? 'busy' : 'idle',
          currentJobId,
          currentJobName,
        }),
        'EX',
        60,
      )
      .catch(() => undefined);
  };

  await publishHeartbeat();

  const bullWorker = new Worker(
    INFRA_QUEUE_NAME,
    async (job) => {
      const parsed = InfraOperationJobPayloadSchema.safeParse(job.data);
      if (!parsed.success) {
        return;
      }
      currentJobId = String(job.id ?? parsed.data.infraOperationId);
      currentJobName = parsed.data.type;
      await publishHeartbeat();
      try {
        await processor.processOperation(parsed.data);
      } finally {
        currentJobId = null;
        currentJobName = null;
        await publishHeartbeat();
      }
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

  const sweepTimer = setInterval(() => {
    void publishHeartbeat();
    void processor.recoverAbandonedLeases().catch(() => undefined);
  }, 15_000);
  sweepTimer.unref();

  console.log(
    `[DeployForge Infra Worker] Listening on "${INFRA_QUEUE_NAME}" (awsEnabled=${config.awsEnabled}).`,
  );

  const shutdown = async () => {
    clearInterval(sweepTimer);
    await bullWorker.close().catch(() => undefined);
    await pubClient.quit().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('[DeployForge Infra Worker] Fatal startup error:', err);
  process.exit(1);
});
