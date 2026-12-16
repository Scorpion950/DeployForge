import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import {
  DEPLOYMENT_QUEUE_NAME,
  DEPLOYMENT_RUN_EVENTS_CHANNEL,
  type DeploymentJobPayload,
} from '@deployforge/contracts';
import { loadAppConfig } from '../config/app-config';

export { DEPLOYMENT_QUEUE_NAME };

export interface QueueHealthStatus {
  redis: 'up' | 'down';
  queue: 'up' | 'down';
}

export interface RunEventNotification {
  runId: string;
  seq?: number;
}

type RunEventListener = (notification: RunEventNotification) => void;

@Injectable()
export class QueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private redisClient: Redis | null = null;
  private subscriberClient: Redis | null = null;
  private deploymentQueue: Queue | null = null;
  private readonly listeners = new Set<RunEventListener>();

  async onModuleInit(): Promise<void> {
    const config = loadAppConfig();
    this.redisClient = new Redis(config.redisUrl, {
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
      enableOfflineQueue: false,
      lazyConnect: true,
      retryStrategy: (times) => Math.min(times * 200, 2000),
    });

    this.redisClient.on('error', (error: Error) => {
      this.logger.warn(`Redis connection event: ${error.message}`);
    });

    this.subscriberClient = new Redis(config.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      lazyConnect: true,
      retryStrategy: (times) => Math.min(times * 200, 2000),
    });

    this.subscriberClient.on('error', (error: Error) => {
      this.logger.warn(`Redis subscriber event: ${error.message}`);
    });

    this.subscriberClient.on('ready', () => {
      void this.subscriberClient?.subscribe(DEPLOYMENT_RUN_EVENTS_CHANNEL).catch((err) => {
        const msg = err instanceof Error ? err.message : 'unknown error';
        this.logger.warn(`Failed to subscribe to run events channel: ${msg}`);
      });
    });

    this.subscriberClient.on('message', (channel: string, rawMessage: string) => {
      if (channel !== DEPLOYMENT_RUN_EVENTS_CHANNEL) {
        return;
      }
      try {
        const parsed = JSON.parse(rawMessage) as RunEventNotification;
        if (parsed && typeof parsed.runId === 'string') {
          for (const listener of this.listeners) {
            listener(parsed);
          }
        }
      } catch {
        // Ignore malformed pub/sub notifications
      }
    });

    try {
      await this.redisClient.connect();
      await this.ensureQueueInitialized(config.redisUrl);
      this.logger.log(`BullMQ queue "${DEPLOYMENT_QUEUE_NAME}" initialized.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      this.logger.warn(`Queue initialization deferred: ${message}`);
    }

    void this.subscriberClient.connect().catch(() => undefined);
  }

  private async ensureQueueInitialized(redisUrl: string): Promise<Queue> {
    if (!this.deploymentQueue) {
      this.deploymentQueue = new Queue(DEPLOYMENT_QUEUE_NAME, {
        connection: {
          url: redisUrl,
          maxRetriesPerRequest: null,
          enableOfflineQueue: false,
        },
      });
      this.deploymentQueue.on('error', (error: Error) => {
        this.logger.warn(`BullMQ queue event: ${error.message}`);
      });
    }
    return this.deploymentQueue;
  }

  async enqueueDeploymentValidation(params: {
    jobId: string;
    jobName: string;
    payload: DeploymentJobPayload;
  }): Promise<void> {
    if (!this.redisClient) {
      throw new Error('Redis client is not initialized.');
    }

    const pingResult = await Promise.race([
      this.redisClient.ping(),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('Redis ping timeout')), 800),
      ),
    ]);

    if (pingResult !== 'PONG') {
      throw new Error('Redis ping failed.');
    }

    const config = loadAppConfig();
    const queue = await this.ensureQueueInitialized(config.redisUrl);
    const retryDelayMs = Math.max(100, Number(process.env.WORKER_RETRY_DELAY_MS || 1500));

    await Promise.race([
      queue.add(params.jobName, params.payload, {
        jobId: params.jobId,
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: retryDelayMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('BullMQ enqueue timeout')), 1500),
      ),
    ]);
  }

  async publishRunEventHint(runId: string, seq?: number): Promise<void> {
    if (!this.redisClient || this.redisClient.status !== 'ready') {
      return;
    }
    try {
      await this.redisClient.publish(
        DEPLOYMENT_RUN_EVENTS_CHANNEL,
        JSON.stringify({ runId, seq }),
      );
    } catch {
      // Best-effort notification; SSE falls back to PostgreSQL polling
    }
  }

  subscribeToRunEvents(listener: RunEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async checkHealth(): Promise<QueueHealthStatus> {
    if (!this.redisClient) {
      return { redis: 'down', queue: 'down' };
    }

    let redisUp = false;
    try {
      const pong = await Promise.race([
        this.redisClient.ping(),
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('Redis ping timeout')), 1500),
        ),
      ]);
      redisUp = pong === 'PONG';
    } catch {
      redisUp = false;
    }

    if (!redisUp) {
      return { redis: 'down', queue: 'down' };
    }

    try {
      const config = loadAppConfig();
      const queue = await this.ensureQueueInitialized(config.redisUrl);
      await Promise.race([
        queue.getJobCounts('wait'),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('BullMQ timeout')), 1500),
        ),
      ]);
      return { redis: 'up', queue: 'up' };
    } catch {
      return { redis: 'up', queue: 'down' };
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.listeners.clear();
    if (this.deploymentQueue) {
      await this.deploymentQueue.close().catch(() => undefined);
    }
    if (this.subscriberClient) {
      await this.subscriberClient.quit().catch(() => undefined);
    }
    if (this.redisClient) {
      await this.redisClient.quit().catch(() => undefined);
    }
  }
}
