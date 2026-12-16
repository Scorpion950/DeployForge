import { Worker } from 'bullmq';
import Redis from 'ioredis';
import {
  DEPLOYMENT_QUEUE_NAME,
  DEPLOYMENT_RUN_EVENTS_CHANNEL,
  DeploymentJobPayloadSchema,
} from '@deployforge/contracts';
import { PrismaClient } from '@deployforge/database';
import { loadWorkerConfig } from './config';
import { FetchWorkerGitHubClient } from './github-preflight.client';
import { DeploymentValidationProcessor } from './processor';

async function verifyDependencies(
  prisma: PrismaClient,
  redis: Redis,
): Promise<void> {
  try {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
    await prisma.$queryRaw`SELECT 1 FROM "deployment_runs" LIMIT 0`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown database error';
    throw new Error(
      `PostgreSQL is unavailable or migrations have not completed (${reason}). Verify DATABASE_URL and run migrations before starting worker.`,
    );
  }

  try {
    await redis.connect();
    const pong = await Promise.race([
      redis.ping(),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('Redis ping timed out after 3000ms')), 3000),
      ),
    ]);
    if (pong !== 'PONG') {
      throw new Error(`Unexpected Redis PING response: ${pong}`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown Redis error';
    throw new Error(
      `Redis is unavailable (${reason}). Verify REDIS_URL and ensure Redis is healthy.`,
    );
  }
}

async function bootstrap(): Promise<void> {
  const config = loadWorkerConfig();
  const prisma = new PrismaClient();
  const pubClient = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    enableOfflineQueue: false,
    lazyConnect: true,
  });

  pubClient.on('error', (error: Error) => {
    console.warn(`[DeployForge Worker] Redis publisher event: ${error.message}`);
  });

  try {
    await verifyDependencies(prisma, pubClient);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Dependency check failed.';
    console.error(`[DeployForge Worker] Startup failed: ${msg}`);
    await pubClient.quit().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  }

  const githubClient = new FetchWorkerGitHubClient();
  const processor = new DeploymentValidationProcessor({
    prisma,
    githubClient,
    config,
    notifyEvent: async (runId, seq) => {
      if (pubClient.status === 'ready') {
        await pubClient.publish(
          DEPLOYMENT_RUN_EVENTS_CHANNEL,
          JSON.stringify({ runId, seq }),
        );
      }
    },
  });

  const worker = new Worker(
    DEPLOYMENT_QUEUE_NAME,
    async (job) => {
      const parsed = DeploymentJobPayloadSchema.safeParse(job.data);
      if (!parsed.success) {
        console.error(
          `[DeployForge Worker] Dropping malformed job ${job.id ?? 'unknown'}`,
        );
        return { outcome: 'ignored', reason: 'malformed_payload' };
      }
      return processor.processRunJob(parsed.data);
    },
    {
      connection: {
        url: config.redisUrl,
        maxRetriesPerRequest: null,
      },
      concurrency: config.concurrency,
      lockDuration: config.lockDurationMs,
      stalledInterval: config.stalledIntervalMs,
    },
  );

  worker.on('ready', () => {
    console.log(
      `[DeployForge Worker] Listening on BullMQ queue "${DEPLOYMENT_QUEUE_NAME}" (concurrency=${config.concurrency}).`,
    );
  });

  worker.on('completed', (job, result) => {
    console.log(
      `[DeployForge Worker] Job ${job.id ?? 'unknown'} finished: ${JSON.stringify(result)}`,
    );
  });

  worker.on('failed', (job, error) => {
    console.warn(
      `[DeployForge Worker] Job ${job?.id ?? 'unknown'} failed attempt: ${error.message}`,
    );
  });

  worker.on('error', (error) => {
    console.warn(`[DeployForge Worker] Worker error: ${error.message}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[DeployForge Worker] Received ${signal}; shutting down gracefully...`);
    await worker.close().catch(() => undefined);
    await pubClient.quit().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void bootstrap();
