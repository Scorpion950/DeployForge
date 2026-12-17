import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  type ApiErrorResponseDto,
  type ApiFieldErrorDto,
  redactMetadataJson,
  redactSensitiveText,
} from '@deployforge/contracts';

interface ExceptionPayload {
  code?: string;
  message?: string | string[];
  errors?: ApiFieldErrorDto[];
  details?: Record<string, unknown>;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_ERROR';
    let message = 'An unexpected error occurred.';
    let errors: ApiFieldErrorDto[] | undefined;
    let details: Record<string, unknown> | undefined;

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const rawResponse = exception.getResponse();
      if (typeof rawResponse === 'string') {
        message = rawResponse;
        code = this.defaultCodeForStatus(statusCode);
      } else if (typeof rawResponse === 'object' && rawResponse !== null) {
        const payload = rawResponse as ExceptionPayload;
        code = payload.code || this.defaultCodeForStatus(statusCode);
        if (Array.isArray(payload.message)) {
          message = payload.message[0] || 'Invalid request input.';
        } else if (typeof payload.message === 'string') {
          message = payload.message;
        } else {
          message = exception.message;
        }
        if (Array.isArray(payload.errors)) {
          errors = payload.errors;
        }
        if (
          payload.details &&
          typeof payload.details === 'object' &&
          !Array.isArray(payload.details)
        ) {
          details = payload.details;
        }
      }
    } else {
      const errorName = exception instanceof Error ? exception.name : 'UnknownError';
      const safePath = (request.originalUrl || request.url).split('?')[0];
      this.logger.error(`Unhandled exception (${errorName}) on ${request.method} ${safePath}`);
    }

    const safePath = (request.originalUrl || request.url).split('?')[0];
    const redactedMessage = redactSensitiveText(message).slice(0, 500);
    const redactedDetails = details
      ? (redactMetadataJson(details) as Record<string, unknown>)
      : undefined;
    const body: ApiErrorResponseDto = {
      statusCode,
      code,
      message: redactedMessage,
      ...(errors ? { errors } : {}),
      ...(redactedDetails ? { details: redactedDetails } : {}),
      timestamp: new Date().toISOString(),
      path: safePath,
    };

    response.status(statusCode).json(body);
  }

  private defaultCodeForStatus(statusCode: number): string {
    switch (statusCode) {
      case HttpStatus.BAD_REQUEST:
        return 'BAD_REQUEST';
      case HttpStatus.UNAUTHORIZED:
        return 'UNAUTHORIZED';
      case HttpStatus.FORBIDDEN:
        return 'FORBIDDEN';
      case HttpStatus.NOT_FOUND:
        return 'NOT_FOUND';
      case HttpStatus.CONFLICT:
        return 'CONFLICT';
      case HttpStatus.TOO_MANY_REQUESTS:
        return 'RATE_LIMITED';
      case HttpStatus.SERVICE_UNAVAILABLE:
        return 'SERVICE_UNAVAILABLE';
      default:
        return 'HTTP_ERROR';
    }
  }
}
