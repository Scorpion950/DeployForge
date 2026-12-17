import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue, QueueEvents } from 'bullmq';
import Redis from 'ioredis';
import {
  AWS_RUNTIME_QUEUE_NAME,
  AWS_RUNTIME_WORKER_HEARTBEAT_KEY,
  DEPLOYMENT_QUEUE_NAME,
  DEPLOYMENT_RUN_EVENTS_CHANNEL,
  DEPLOYMENT_RUNTIME_EVENTS_CHANNEL,
  INFRA_ENVIRONMENT_EVENTS_CHANNEL,
  INFRA_QUEUE_NAME,
  USER_NOTIFICATIONS_CHANNEL,
  type BullMQOrchestrationJobPayload,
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

export interface RuntimeEventNotification {
  projectId: string;
  runtimeId: string;
  operationId?: string;
  seq?: number;
  logSeq?: number;
}

export interface InfraEventNotification {
  projectId: string;
  environmentId: string;
  operationId?: string;
  seq?: number;
}

export interface UserNotificationHint {
  userId: string;
  notificationId: string;
}

type RunEventListener = (notification: RunEventNotification) => void;
type RuntimeEventListener = (notification: RuntimeEventNotification) => void;
type InfraEventListener = (notification: InfraEventNotification) => void;
type UserNotificationListener = (notification: UserNotificationHint) => void;

@Injectable()
export class QueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private redisClient: Redis | null = null;
  private subscriberClient: Redis | null = null;
  private deploymentQueue: Queue | null = null;
  private infraQueue: Queue | null = null;
  private awsRuntimeQueue: Queue | null = null;
  private awsRuntimeQueueEvents: QueueEvents | null = null;
  private readonly listeners = new Set<RunEventListener>();
  private readonly runtimeListeners = new Set<RuntimeEventListener>();
  private readonly infraListeners = new Set<InfraEventListener>();
  private readonly userNotificationListeners = new Set<UserNotificationListener>();
  private readonly memoryRateBuckets = new Map<string, { count: number; expiresAt: number }>();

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
      void this.subscriberClient
        ?.subscribe(
          DEPLOYMENT_RUN_EVENTS_CHANNEL,
          DEPLOYMENT_RUNTIME_EVENTS_CHANNEL,
          INFRA_ENVIRONMENT_EVENTS_CHANNEL,
          USER_NOTIFICATIONS_CHANNEL,
        )
        .catch((err) => {
          const msg = err instanceof Error ? err.message : 'unknown error';
          this.logger.warn(`Failed to subscribe to deployment/runtime/infra channels: ${msg}`);
        });
    });

    this.subscriberClient.on('message', (channel: string, rawMessage: string) => {
      try {
        if (channel === DEPLOYMENT_RUN_EVENTS_CHANNEL) {
          const parsed = JSON.parse(rawMessage) as RunEventNotification;
          if (parsed && typeof parsed.runId === 'string') {
            for (const listener of this.listeners) {
              listener(parsed);
            }
          }
          return;
        }
        if (channel === DEPLOYMENT_RUNTIME_EVENTS_CHANNEL) {
          const parsed = JSON.parse(rawMessage) as RuntimeEventNotification;
          if (parsed && typeof parsed.projectId === 'string') {
            for (const listener of this.runtimeListeners) {
              listener(parsed);
            }
          }
          return;
        }
        if (channel === INFRA_ENVIRONMENT_EVENTS_CHANNEL) {
          const parsed = JSON.parse(rawMessage) as InfraEventNotification;
          if (parsed && typeof parsed.projectId === 'string') {
            for (const listener of this.infraListeners) {
              listener(parsed);
            }
          }
          return;
        }
        if (channel === USER_NOTIFICATIONS_CHANNEL) {
          const parsed = JSON.parse(rawMessage) as UserNotificationHint;
          if (parsed && typeof parsed.userId === 'string') {
            for (const listener of this.userNotificationListeners) {
              listener(parsed);
            }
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

  private async ensureInfraQueueInitialized(redisUrl: string): Promise<Queue> {
    if (!this.infraQueue) {
      this.infraQueue = new Queue(INFRA_QUEUE_NAME, {
        connection: {
          url: redisUrl,
          maxRetriesPerRequest: null,
          enableOfflineQueue: false,
        },
      });
      this.infraQueue.on('error', (error: Error) => {
        this.logger.warn(`BullMQ infra queue event: ${error.message}`);
      });
    }
    return this.infraQueue;
  }

  private async ensureAwsRuntimeQueueInitialized(redisUrl: string): Promise<Queue> {
    if (!this.awsRuntimeQueue) {
      this.awsRuntimeQueue = new Queue(AWS_RUNTIME_QUEUE_NAME, {
        connection: {
          url: redisUrl,
          maxRetriesPerRequest: null,
          enableOfflineQueue: false,
        },
      });
      this.awsRuntimeQueue.on('error', (error: Error) => {
        this.logger.warn(`BullMQ aws-runtime queue event: ${error.message}`);
      });
    }
    return this.awsRuntimeQueue;
  }

  private async ensureAwsRuntimeQueueEventsInitialized(redisUrl: string): Promise<QueueEvents> {
    if (!this.awsRuntimeQueueEvents) {
      this.awsRuntimeQueueEvents = new QueueEvents(AWS_RUNTIME_QUEUE_NAME, {
        connection: {
          url: redisUrl,
          maxRetriesPerRequest: null,
          enableOfflineQueue: false,
        },
      });
      this.awsRuntimeQueueEvents.on('error', (error: Error) => {
        this.logger.warn(`BullMQ aws-runtime events error: ${error.message}`);
      });
      await this.awsRuntimeQueueEvents.waitUntilReady();
    }
    return this.awsRuntimeQueueEvents;
  }

  async enqueueAwsRuntimeOperation(params: {
    jobId: string;
    jobName: string;
    payload: BullMQOrchestrationJobPayload;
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
    const queue = await this.ensureAwsRuntimeQueueInitialized(config.redisUrl);
    const retryDelayMs = Math.max(100, Number(process.env.WORKER_RETRY_DELAY_MS || 1500));

    await Promise.race([
      queue.add(params.jobName, params.payload, {
        jobId: params.jobId,
        attempts: 2,
        backoff: {
          type: 'fixed',
          delay: retryDelayMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('BullMQ aws-runtime enqueue timeout')), 1500),
      ),
    ]);
  }

  async runAwsRuntimeTaskAndWait<TResult>(params: {
    jobId: string;
    jobName: string;
    payload: BullMQOrchestrationJobPayload | Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<TResult> {
    if (!this.redisClient) {
      throw new Error('Redis client is not initialized.');
    }

    const config = loadAppConfig();
    const [queue, events] = await Promise.all([
      this.ensureAwsRuntimeQueueInitialized(config.redisUrl),
      this.ensureAwsRuntimeQueueEventsInitialized(config.redisUrl),
    ]);

    const job = await queue.add(params.jobName, params.payload, {
      jobId: params.jobId,
      attempts: 1,
      removeOnComplete: 50,
      removeOnFail: 50,
    });

    return (await job.waitUntilFinished(events, params.timeoutMs ?? 25_000)) as TResult;
  }

  async getAwsRuntimeWorkerStatus(): Promise<{
    workerOnline: boolean;
    heartbeatAt: string | null;
    awsRuntimeEnabled: boolean;
    runtimeProfileConfigured: boolean;
  }> {
    if (!this.redisClient) {
      return {
        workerOnline: false,
        heartbeatAt: null,
        awsRuntimeEnabled: false,
        runtimeProfileConfigured: false,
      };
    }
    try {
      const raw = await Promise.race([
        this.redisClient.get(AWS_RUNTIME_WORKER_HEARTBEAT_KEY),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 800)),
      ]);
      if (!raw) {
        return {
          workerOnline: false,
          heartbeatAt: null,
          awsRuntimeEnabled: false,
          runtimeProfileConfigured: false,
        };
      }
      try {
        const parsed = JSON.parse(raw) as {
          aliveAt?: string;
          awsRuntimeEnabled?: boolean;
          runtimeProfileConfigured?: boolean;
        };
        return {
          workerOnline: true,
          heartbeatAt: parsed.aliveAt ?? raw,
          awsRuntimeEnabled: Boolean(parsed.awsRuntimeEnabled),
          runtimeProfileConfigured: Boolean(parsed.runtimeProfileConfigured),
        };
      } catch {
        return {
          workerOnline: true,
          heartbeatAt: raw,
          awsRuntimeEnabled: true,
          runtimeProfileConfigured: true,
        };
      }
    } catch {
      return {
        workerOnline: false,
        heartbeatAt: null,
        awsRuntimeEnabled: false,
        runtimeProfileConfigured: false,
      };
    }
  }

  async enqueueInfraOperation(params: {
    jobId: string;
    jobName: string;
    payload: BullMQOrchestrationJobPayload;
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
    const queue = await this.ensureInfraQueueInitialized(config.redisUrl);
    const retryDelayMs = Math.max(100, Number(process.env.WORKER_RETRY_DELAY_MS || 1500));

    await Promise.race([
      queue.add(params.jobName, params.payload, {
        jobId: params.jobId,
        attempts: 1,
        backoff: {
          type: 'fixed',
          delay: retryDelayMs,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('BullMQ infra enqueue timeout')), 1500),
      ),
    ]);
  }

  async enqueueDeploymentValidation(params: {
    jobId: string;
    jobName: string;
    payload: BullMQOrchestrationJobPayload | DeploymentJobPayload;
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

  async publishRuntimeEventHint(notification: RuntimeEventNotification): Promise<void> {
    if (!this.redisClient || this.redisClient.status !== 'ready') {
      return;
    }
    try {
      await this.redisClient.publish(
        DEPLOYMENT_RUNTIME_EVENTS_CHANNEL,
        JSON.stringify(notification),
      );
    } catch {
      // Best-effort notification
    }
  }

  subscribeToRuntimeEvents(listener: RuntimeEventListener): () => void {
    this.runtimeListeners.add(listener);
    return () => {
      this.runtimeListeners.delete(listener);
    };
  }

  async publishInfraEventHint(notification: InfraEventNotification): Promise<void> {
    if (!this.redisClient || this.redisClient.status !== 'ready') {
      return;
    }
    try {
      await this.redisClient.publish(
        INFRA_ENVIRONMENT_EVENTS_CHANNEL,
        JSON.stringify(notification),
      );
    } catch {
      // Best-effort notification
    }
  }

  subscribeToInfraEvents(listener: InfraEventListener): () => void {
    this.infraListeners.add(listener);
    return () => {
      this.infraListeners.delete(listener);
    };
  }

  async publishUserNotificationHint(userId: string, notificationId: string): Promise<void> {
    if (!this.redisClient || this.redisClient.status !== 'ready') return;
    await this.redisClient
      .publish(USER_NOTIFICATIONS_CHANNEL, JSON.stringify({ userId, notificationId }))
      .catch(() => undefined);
  }

  subscribeToUserNotifications(listener: UserNotificationListener): () => void {
    this.userNotificationListeners.add(listener);
    return () => {
      this.userNotificationListeners.delete(listener);
    };
  }

  async incrementRateLimitCounter(
    key: string,
    ttlMs: number,
  ): Promise<{ count: number; retryAfterSec: number }> {
    const now = Date.now();
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const count = await this.redisClient.incr(key);
        let pttl = await this.redisClient.pttl(key);
        if (count === 1 || pttl <= 0) {
          await this.redisClient.pexpire(key, ttlMs);
          pttl = ttlMs;
        }
        return { count, retryAfterSec: Math.max(1, Math.ceil(pttl / 1000)) };
      } catch {
        // Fallback below
      }
    }
    const existing = this.memoryRateBuckets.get(key);
    if (!existing || existing.expiresAt <= now) {
      this.memoryRateBuckets.set(key, { count: 1, expiresAt: now + ttlMs });
      return { count: 1, retryAfterSec: Math.max(1, Math.ceil(ttlMs / 1000)) };
    }
    existing.count += 1;
    return {
      count: existing.count,
      retryAfterSec: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
    };
  }

  async acquireShortLock(key: string, ttlMs: number): Promise<boolean> {
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const res = await this.redisClient.set(key, '1', 'PX', ttlMs, 'NX');
        return res === 'OK';
      } catch {
        return false;
      }
    }
    return true;
  }

  async getRedisJson<T>(key: string): Promise<T | null> {
    if (!this.redisClient || this.redisClient.status !== 'ready') return null;
    try {
      const raw = await this.redisClient.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  async getQueuesSnapshot(): Promise<
    Array<{
      queueName: string;
      waiting: number;
      active: number;
      delayed: number;
      failed: number;
      oldestWaitingAgeSeconds: number | null;
    }>
  > {
    if (!this.redisClient || this.redisClient.status !== 'ready') {
      return [];
    }
    const config = loadAppConfig();
    const entries: Array<{ name: string; queue: Queue }> = [
      { name: DEPLOYMENT_QUEUE_NAME, queue: await this.ensureQueueInitialized(config.redisUrl) },
      { name: INFRA_QUEUE_NAME, queue: await this.ensureInfraQueueInitialized(config.redisUrl) },
      { name: AWS_RUNTIME_QUEUE_NAME, queue: await this.ensureAwsRuntimeQueueInitialized(config.redisUrl) },
    ];
    const now = Date.now();
    const out: Array<{
      queueName: string;
      waiting: number;
      active: number;
      delayed: number;
      failed: number;
      oldestWaitingAgeSeconds: number | null;
    }> = [];
    for (const entry of entries) {
      try {
        const counts = await Promise.race([
          entry.queue.getJobCounts('wait', 'active', 'delayed', 'failed'),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 1200)),
        ]);
        const waitingJobs = await Promise.race([
          entry.queue.getWaiting(0, 0),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 1000)),
        ]);
        const oldestTs = waitingJobs?.[0]?.timestamp;
        out.push({
          queueName: entry.name,
          waiting: counts.wait ?? 0,
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          failed: counts.failed ?? 0,
          oldestWaitingAgeSeconds:
            typeof oldestTs === 'number' ? Math.max(0, Math.round((now - oldestTs) / 1000)) : null,
        });
      } catch {
        out.push({
          queueName: entry.name,
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          oldestWaitingAgeSeconds: null,
        });
      }
    }
    return out;
  }

  async checkHealth(): Promise<QueueHealthStatus> {
    if (!this.redisClient) {
      return { redis: 'down', queue: 'down' };
    }

    let redisUp: boolean;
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
    this.runtimeListeners.clear();
    this.infraListeners.clear();
    this.userNotificationListeners.clear();
    if (this.deploymentQueue) {
      await this.deploymentQueue.close().catch(() => undefined);
    }
    if (this.infraQueue) {
      await this.infraQueue.close().catch(() => undefined);
    }
    if (this.awsRuntimeQueueEvents) {
      await this.awsRuntimeQueueEvents.close().catch(() => undefined);
    }
    if (this.awsRuntimeQueue) {
      await this.awsRuntimeQueue.close().catch(() => undefined);
    }
    if (this.subscriberClient) {
      await this.subscriberClient.quit().catch(() => undefined);
    }
    if (this.redisClient) {
      await this.redisClient.quit().catch(() => undefined);
    }
  }
}
