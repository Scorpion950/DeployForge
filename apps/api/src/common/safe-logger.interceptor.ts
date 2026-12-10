import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable, tap } from 'rxjs';

@Injectable()
export class SafeLoggerInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const startedAt = Date.now();
    const method = request.method;
    const path = (request.originalUrl || request.url).split('?')[0];

    // Never log request bodies, cookies, authorization headers, passwords, or tokens.
    return next.handle().pipe(
      tap({
        next: () => {
          const durationMs = Date.now() - startedAt;
          this.logger.log(`${method} ${path} ${response.statusCode} ${durationMs}ms`);
        },
        error: () => {
          const durationMs = Date.now() - startedAt;
          this.logger.warn(`${method} ${path} ERROR ${durationMs}ms`);
        },
      }),
    );
  }
}
