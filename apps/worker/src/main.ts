import * as fs from 'node:fs';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import {
  AWS_RUNTIME_QUEUE_NAME,
  DEPLOYMENT_QUEUE_NAME,
  DEPLOYMENT_RUN_EVENTS_CHANNEL,
  DEPLOYMENT_RUNTIME_EVENTS_CHANNEL,
  DeploymentJobPayloadSchema,
  GitHubPushIntentJobPayloadSchema,
  RuntimeOperationJobPayloadSchema,
  USER_NOTIFICATIONS_CHANNEL,
  WORKER_HEARTBEAT_KEY,
} from '@deployforge/contracts';
import { PrismaClient } from '@deployforge/database';
import { LocalOciRegistryClient } from './artifact-registry';
import {
  loadWorkerConfig,
  readJenkinsServicePassword,
  readRuntimeRunnerToken,
} from './config';
import { FetchWorkerGitHubClient } from './github-preflight.client';
import { JenkinsBuildProvider } from './jenkins-build.provider';
import { DeploymentValidationProcessor } from './processor';
import { RuntimeOrchestrator } from './runtime-orchestrator';
import { HttpLocalRuntimeClient } from './runtime-provider';
import { HttpSmokeRunner } from './smoke-runner';
import { WorkerTelemetryCollector } from './telemetry-collector';

async function verifyDependencies(
  prisma: PrismaClient,
  redis: Redis,
): Promise<void> {
  try {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
    await prisma.$queryRaw`SELECT 1 FROM "deployment_runs" LIMIT 0`;
    await prisma.$queryRaw`SELECT 1 FROM "build_attempts" LIMIT 0`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown database error';
    throw new Error(
      `PostgreSQL is unavailable or migrations have not completed (${reason}). Verify DATABASE_URL and run migrations before starting worker.`,
      { cause: error },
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
      { cause: error },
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
  const buildProvider = new JenkinsBuildProvider(
    config.jenkinsUrl,
    config.jenkinsServiceUser,
    () => readJenkinsServicePassword(config.jenkinsServicePasswordFile),
  );
  const artifactRegistry = new LocalOciRegistryClient(config.registryUrl);
  const smokeRunner = config.smokeRunnerUrl
    ? new HttpSmokeRunner(config.smokeRunnerUrl)
    : undefined;

  const runtimeProvider = config.runtimeRunnerUrl
    ? new HttpLocalRuntimeClient(config.runtimeRunnerUrl, () =>
        readRuntimeRunnerToken(config.runtimeRunnerTokenFile),
      )
    : undefined;

  const runtimeOrchestrator = runtimeProvider
    ? new RuntimeOrchestrator({
        prisma,
        runtimeProvider,
        routingProvider: runtimeProvider,
        artifactRegistry,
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
      })
    : undefined;

  const awsRuntimeQueue = new Queue(AWS_RUNTIME_QUEUE_NAME, {
    connection: {
      url: config.redisUrl,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    },
  });
  awsRuntimeQueue.on('error', (error: Error) => {
    console.warn(`[DeployForge Worker] AWS runtime queue event: ${error.message}`);
  });

  const deploymentQueue = new Queue(DEPLOYMENT_QUEUE_NAME, {
    connection: {
      url: config.redisUrl,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    },
  });
  deploymentQueue.on('error', (error: Error) => {
    console.warn(`[DeployForge Worker] Deployment queue event: ${error.message}`);
  });

  const processor = new DeploymentValidationProcessor({
    prisma,
    githubClient,
    buildProvider,
    artifactRegistry,
    smokeRunner,
    runtimeOrchestrator,
    config,
    enqueueAwsRuntimeOperation: async (params) => {
      await awsRuntimeQueue.add(params.jobName, params.payload, {
        jobId: params.jobId,
        attempts: 2,
        backoff: { type: 'fixed', delay: 1500 },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
    },
    enqueueDeploymentValidation: async (params) => {
      await deploymentQueue.add(params.jobName, params.payload, {
        jobId: params.jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
    },
    notifyEvent: async (runId, seq) => {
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

  let activeWorkerJobId: string | null = null;
  let activeWorkerJobName: string | null = null;
  const workerStartedAt = new Date().toISOString();

  const publishWorkerHeartbeat = async () => {
    if (pubClient.status !== 'ready') return;
    await pubClient
      .set(
        WORKER_HEARTBEAT_KEY,
        JSON.stringify({
          worker: 'worker',
          pid: process.pid,
          startedAt: workerStartedAt,
          lastBeatAt: new Date().toISOString(),
          status: activeWorkerJobId ? 'busy' : 'idle',
          currentJobId: activeWorkerJobId,
          currentJobName: activeWorkerJobName,
        }),
        'EX',
        45,
      )
      .catch(() => undefined);
  };

  const worker = new Worker(
    DEPLOYMENT_QUEUE_NAME,
    async (job) => {
      activeWorkerJobId = String(job.id ?? 'unknown');
      activeWorkerJobName = job.name || 'job';
      await publishWorkerHeartbeat();
      try {
        const parsedPush = GitHubPushIntentJobPayloadSchema.safeParse(job.data);
        if (parsedPush.success) {
          return await processor.processGitHubPushIntent(parsedPush.data);
        }

        const parsedOp = RuntimeOperationJobPayloadSchema.safeParse(job.data);
        if (parsedOp.success) {
          if (!runtimeOrchestrator) {
            throw new Error('Runtime orchestrator is not configured in worker.');
          }
          return await runtimeOrchestrator.processRuntimeOperationJob(parsedOp.data);
        }

        const parsed = DeploymentJobPayloadSchema.safeParse(job.data);
        if (!parsed.success) {
          console.error(
            `[DeployForge Worker] Dropping malformed job ${job.id ?? 'unknown'}`,
          );
          return { outcome: 'ignored', reason: 'malformed_payload' };
        }
        return await processor.processRunJob(parsed.data);
      } finally {
        activeWorkerJobId = null;
        activeWorkerJobName = null;
        await publishWorkerHeartbeat();
      }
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
      `[DeployForge Worker] Listening on BullMQ queue "${DEPLOYMENT_QUEUE_NAME}" (concurrency=${config.concurrency}, jenkins=${config.jenkinsUrl}).`,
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

  const touchHeartbeat = () => {
    try {
      fs.writeFileSync('/tmp/worker-healthy', String(Date.now()));
    } catch {
      // Ignore on non-container platforms without /tmp
    }
    void publishWorkerHeartbeat();
  };
  touchHeartbeat();
  const heartbeatInterval = setInterval(touchHeartbeat, 10_000);
  heartbeatInterval.unref();

  const telemetryCollector = new WorkerTelemetryCollector(
    prisma,
    pubClient,
    runtimeProvider,
    {
      intervalMs: config.telemetryIntervalMs ?? 30_000,
      retentionHours: config.telemetryRetentionHours ?? 48,
      auditRetentionDays: config.auditRetentionDays ?? 30,
    },
  );
  const telemetryInterval = setInterval(() => {
    void telemetryCollector.collectTick().catch(() => undefined);
  }, config.telemetryIntervalMs ?? 30_000);
  telemetryInterval.unref();

  const logCollectorInterval = runtimeOrchestrator
    ? setInterval(() => {
        void runtimeOrchestrator.collectRuntimeLogsTick().catch(() => undefined);
      }, 2_500)
    : null;
  logCollectorInterval?.unref();

  const runtimeReconcileInterval = runtimeOrchestrator
    ? setInterval(() => {
        void runtimeOrchestrator.reconcileRuntimesTick().catch(() => undefined);
      }, 12_000)
    : null;
  runtimeReconcileInterval?.unref();
  if (runtimeOrchestrator) {
    setTimeout(() => {
      void runtimeOrchestrator.reconcileRuntimesTick().catch(() => undefined);
    }, 3_000).unref();
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    clearInterval(heartbeatInterval);
    clearInterval(telemetryInterval);
    if (logCollectorInterval) clearInterval(logCollectorInterval);
    if (runtimeReconcileInterval) clearInterval(runtimeReconcileInterval);
    await pubClient.del(WORKER_HEARTBEAT_KEY).catch(() => undefined);
    try {
      fs.rmSync('/tmp/worker-healthy', { force: true });
    } catch {
      // Ignore
    }
    console.log(`[DeployForge Worker] Received ${signal}; shutting down gracefully...`);
    await worker.close().catch(() => undefined);
    await awsRuntimeQueue.close().catch(() => undefined);
    await pubClient.quit().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void bootstrap();
