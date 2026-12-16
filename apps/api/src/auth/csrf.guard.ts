import * as crypto from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { CSRF_HEADER_NAME } from '@deployforge/contracts';
import { loadAppConfig } from '../config/app-config';
import type { RequestWithAuth } from './auth.types';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

@Injectable()
export class CsrfGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithAuth>();
    if (!STATE_CHANGING_METHODS.has(request.method.toUpperCase())) {
      return true;
    }

    const config = loadAppConfig();
    const originHeader = request.headers.origin;
    if (typeof originHeader === 'string' && originHeader.length > 0) {
      let normalizedOrigin: string;
      try {
        normalizedOrigin = new URL(originHeader).origin;
      } catch {
        throw new ForbiddenException({
          code: 'CSRF_ORIGIN_INVALID',
          message: 'Cross-origin state-changing request rejected.',
        });
      }
      if (!config.appOrigins.includes(normalizedOrigin)) {
        throw new ForbiddenException({
          code: 'CSRF_ORIGIN_INVALID',
          message: 'Cross-origin state-changing request rejected.',
        });
      }
    } else if (typeof request.headers.referer === 'string' && request.headers.referer.length > 0) {
      try {
        const refererOrigin = new URL(request.headers.referer).origin;
        if (!config.appOrigins.includes(refererOrigin)) {
          throw new ForbiddenException({
            code: 'CSRF_ORIGIN_INVALID',
            message: 'Cross-origin referer rejected.',
          });
        }
      } catch (error) {
        if (error instanceof ForbiddenException) {
          throw error;
        }
        throw new ForbiddenException({
          code: 'CSRF_ORIGIN_INVALID',
          message: 'Invalid request referer.',
        });
      }
    }

    const headerToken = request.headers[CSRF_HEADER_NAME];
    const cookieToken = request.cookies?.[config.csrfCookieName] as string | undefined;

    if (
      typeof headerToken !== 'string' ||
      headerToken.length === 0 ||
      typeof cookieToken !== 'string' ||
      cookieToken.length === 0 ||
      !safeEqual(headerToken, cookieToken)
    ) {
      throw new ForbiddenException({
        code: 'CSRF_TOKEN_INVALID',
        message: 'Invalid or missing CSRF token.',
      });
    }

    if (request.currentSession && !safeEqual(headerToken, request.currentSession.csrfToken)) {
      throw new ForbiddenException({
        code: 'CSRF_TOKEN_INVALID',
        message: 'CSRF token does not match the active session.',
      });
    }

    return true;
  }
}
