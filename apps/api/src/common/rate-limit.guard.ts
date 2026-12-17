import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import type { RequestWithAuth } from '../auth/auth.types';
import { loadAppConfig } from '../config/app-config';
import { QueueService } from '../queue/queue.service';

export type RateLimitProfile = 'mutation' | 'read' | 'webhook';

export const RATE_LIMIT_PROFILE_KEY = 'df_rate_limit_profile';
export const RateLimitPolicy = (profile: RateLimitProfile) =>
  SetMetadata(RATE_LIMIT_PROFILE_KEY, profile);

@Injectable()
export class SharedRateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(QueueService) private readonly queueService: QueueService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const profile =
      this.reflector.getAllAndOverride<RateLimitProfile>(RATE_LIMIT_PROFILE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? 'mutation';

    const http = context.switchToHttp();
    const request = http.getRequest<RequestWithAuth>();
    const response = http.getResponse<Response>();
    const cfg = loadAppConfig().rateLimit;

    let ttlMs = cfg.mutationTtlMs;
    let limit = cfg.mutationMax;
    if (profile === 'read') {
      ttlMs = cfg.readTtlMs;
      limit = cfg.readMax;
    } else if (profile === 'webhook') {
      ttlMs = cfg.webhookTtlMs;
      limit = cfg.webhookMax;
    }

    // Scope by verified session user when authenticated; fallback strictly to socket remote/verified proxy address
    const principal = request.currentUser?.id
      ? `user:${request.currentUser.id}`
      : `ip:${request.ip || request.socket?.remoteAddress || 'unknown'}`;
    const projectScope =
      typeof request.params?.id === 'string' && request.params.id.length <= 64
        ? `:${request.params.id}`
        : '';
    const counterKey = `df:rl:${profile}:${principal}${projectScope}`;

    const { count, retryAfterSec } = await this.queueService.incrementRateLimitCounter(
      counterKey,
      ttlMs,
    );

    response.setHeader('X-RateLimit-Limit', String(limit));
    response.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - count)));

    if (count > limit) {
      response.setHeader('Retry-After', String(retryAfterSec));
      throw new HttpException(
        {
          code: 'RATE_LIMITED',
          message: `Too many requests in this window. Retry in ${retryAfterSec}s.`,
          details: { retryAfterSeconds: retryAfterSec, policy: profile },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }
}
