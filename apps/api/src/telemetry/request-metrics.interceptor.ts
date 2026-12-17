import {
  CallHandler,
  ExecutionContext,
  Inject,
  Injectable,
  NestInterceptor,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable, tap } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';

interface BucketAccumulator {
  bucketStart: Date;
  routeTemplate: string;
  statusClass: string;
  requestCount: number;
  errorCount: number;
  le10ms: number;
  le25ms: number;
  le50ms: number;
  le100ms: number;
  le250ms: number;
  le500ms: number;
  le1000ms: number;
  le2500ms: number;
  gt2500ms: number;
  totalDurationMs: number;
}

function normalizeRouteTemplate(request: Request): string {
  const routePath =
    typeof (request as Request & { route?: { path?: string } }).route?.path === 'string'
      ? (request as Request & { route?: { path?: string } }).route!.path!
      : null;
  const method = request.method.toUpperCase();
  if (routePath) {
    const base = typeof request.baseUrl === 'string' ? request.baseUrl : '';
    const joined = `${base}${routePath}`.replace(/\/+/g, '/');
    return `${method} ${joined.slice(0, 120)}`;
  }
  const rawPath = (request.originalUrl || request.url || '/').split('?')[0];
  const scrubbed = rawPath.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    ':id',
  );
  return `${method} ${scrubbed.slice(0, 120)}`;
}

@Injectable()
export class RequestMetricsInterceptor
  implements NestInterceptor, OnModuleInit, OnModuleDestroy
{
  private readonly pending = new Map<string, BucketAccumulator>();
  private flushTimer: NodeJS.Timeout | null = null;
  private isFlushing = false;

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.flushTimer = setInterval(() => {
      void this.flushToDatabase().catch(() => undefined);
    }, 10_000);
    this.flushTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushToDatabase().catch(() => undefined);
  }

  private recordSample(routeTemplate: string, statusCode: number, durationMs: number): void {
    if (routeTemplate.includes('/events/stream') || routeTemplate.endsWith('/notifications/stream')) {
      return;
    }
    const nowMs = Date.now();
    const minuteMs = Math.floor(nowMs / 60_000) * 60_000;
    const bucketStart = new Date(minuteMs);
    const statusClass =
      statusCode >= 500
        ? '5xx'
        : statusCode >= 400
          ? '4xx'
          : statusCode >= 300
            ? '3xx'
            : '2xx';
    const key = `${minuteMs}|${routeTemplate}|${statusClass}`;
    let acc = this.pending.get(key);
    if (!acc) {
      acc = {
        bucketStart,
        routeTemplate,
        statusClass,
        requestCount: 0,
        errorCount: 0,
        le10ms: 0,
        le25ms: 0,
        le50ms: 0,
        le100ms: 0,
        le250ms: 0,
        le500ms: 0,
        le1000ms: 0,
        le2500ms: 0,
        gt2500ms: 0,
        totalDurationMs: 0,
      };
      this.pending.set(key, acc);
    }

    const d = Math.max(0, Math.round(durationMs));
    acc.requestCount += 1;
    if (statusCode >= 500) acc.errorCount += 1;
    acc.totalDurationMs += d;

    if (d <= 10) acc.le10ms += 1;
    else if (d <= 25) acc.le25ms += 1;
    else if (d <= 50) acc.le50ms += 1;
    else if (d <= 100) acc.le100ms += 1;
    else if (d <= 250) acc.le250ms += 1;
    else if (d <= 500) acc.le500ms += 1;
    else if (d <= 1000) acc.le1000ms += 1;
    else if (d <= 2500) acc.le2500ms += 1;
    else acc.gt2500ms += 1;
  }

  async flushToDatabase(): Promise<void> {
    if (this.isFlushing || this.pending.size === 0) return;
    this.isFlushing = true;
    const entries = Array.from(this.pending.entries());
    for (const [key] of entries) {
      this.pending.delete(key);
    }

    try {
      for (const [, acc] of entries) {
        await this.prisma.apiRequestMetricBucket
          .upsert({
            where: {
              bucketStart_routeTemplate_statusClass: {
                bucketStart: acc.bucketStart,
                routeTemplate: acc.routeTemplate,
                statusClass: acc.statusClass,
              },
            },
            create: {
              bucketStart: acc.bucketStart,
              routeTemplate: acc.routeTemplate,
              statusClass: acc.statusClass,
              requestCount: acc.requestCount,
              errorCount: acc.errorCount,
              le10ms: acc.le10ms,
              le25ms: acc.le25ms,
              le50ms: acc.le50ms,
              le100ms: acc.le100ms,
              le250ms: acc.le250ms,
              le500ms: acc.le500ms,
              le1000ms: acc.le1000ms,
              le2500ms: acc.le2500ms,
              gt2500ms: acc.gt2500ms,
              totalDurationMs: BigInt(acc.totalDurationMs),
            },
            update: {
              requestCount: { increment: acc.requestCount },
              errorCount: { increment: acc.errorCount },
              le10ms: { increment: acc.le10ms },
              le25ms: { increment: acc.le25ms },
              le50ms: { increment: acc.le50ms },
              le100ms: { increment: acc.le100ms },
              le250ms: { increment: acc.le250ms },
              le500ms: { increment: acc.le500ms },
              le1000ms: { increment: acc.le1000ms },
              le2500ms: { increment: acc.le2500ms },
              gt2500ms: { increment: acc.gt2500ms },
              totalDurationMs: { increment: BigInt(acc.totalDurationMs) },
            },
          })
          .catch(() => undefined);
      }
    } finally {
      this.isFlushing = false;
    }
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const startedAt = Date.now();
    const template = normalizeRouteTemplate(request);

    return next.handle().pipe(
      tap({
        next: () => {
          this.recordSample(template, response.statusCode || 200, Date.now() - startedAt);
        },
        error: () => {
          const code = response.statusCode >= 400 ? response.statusCode : 500;
          this.recordSample(template, code, Date.now() - startedAt);
        },
      }),
    );
  }
}
