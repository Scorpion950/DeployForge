import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { loadAppConfig } from '../config/app-config';

export const DEPLOYMENT_QUEUE_NAME = 'deployforge-deployments';

export interface QueueHealthStatus {
  redis: 'up' | 'down';
  queue: 'up' | 'down';
}

@Injectable()
export class QueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private redisClient: Redis | null = null;
  private deploymentQueue: Queue | null = null;

  async onModuleInit(): Promise<void> {
    const config = loadAppConfig();
    this.redisClient = new Redis(config.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      lazyConnect: true,
      retryStrategy: (times) => Math.min(times * 200, 2000),
    });

    this.redisClient.on('error', (error: Error) => {
      this.logger.warn(`Redis connection event: ${error.message}`);
    });

    try {
      await this.redisClient.connect();
      this.deploymentQueue = new Queue(DEPLOYMENT_QUEUE_NAME, {
        connection: {
          url: config.redisUrl,
          maxRetriesPerRequest: null,
        },
      });
      this.deploymentQueue.on('error', (error: Error) => {
        this.logger.warn(`BullMQ queue event: ${error.message}`);
      });
      await this.deploymentQueue.waitUntilReady();
      this.logger.log(`BullMQ queue "${DEPLOYMENT_QUEUE_NAME}" initialized.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      this.logger.warn(`Queue initialization deferred: ${message}`);
    }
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

    if (!this.deploymentQueue) {
      try {
        const config = loadAppConfig();
        this.deploymentQueue = new Queue(DEPLOYMENT_QUEUE_NAME, {
          connection: {
            url: config.redisUrl,
            maxRetriesPerRequest: null,
          },
        });
        this.deploymentQueue.on('error', (error: Error) => {
          this.logger.warn(`BullMQ queue event: ${error.message}`);
        });
      } catch {
        return { redis: 'up', queue: 'down' };
      }
    }

    try {
      await Promise.race([
        this.deploymentQueue.getJobCounts('wait'),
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
    if (this.deploymentQueue) {
      await this.deploymentQueue.close().catch(() => undefined);
    }
    if (this.redisClient) {
      await this.redisClient.quit().catch(() => undefined);
    }
  }
}
