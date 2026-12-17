import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { NotificationListResponseDto, UserNotificationDto } from '@deployforge/contracts';
import type { RequestWithAuth } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { RateLimitPolicy, SharedRateLimitGuard } from '../common/rate-limit.guard';
import { loadAppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';
import { QueueService } from '../queue/queue.service';
import { NotificationsService } from './notifications.service';

@ApiTags('Notifications')
@Controller('notifications')
@UseGuards(SessionAuthGuard)
export class NotificationsController {
  private readonly activeStreamsPerUser = new Map<string, number>();

  constructor(
    @Inject(NotificationsService) private readonly notificationsService: NotificationsService,
    @Inject(QueueService) private readonly queueService: QueueService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  @Get()
  @UseGuards(SharedRateLimitGuard)
  @RateLimitPolicy('read')
  @ApiOperation({ summary: 'List persistent in-app notifications for the current authenticated user' })
  @ApiOkResponse({ description: 'User notifications and unread count' })
  list(
    @Req() request: RequestWithAuth,
    @Query('unreadOnly') unreadOnly?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<NotificationListResponseDto> {
    return this.notificationsService.listForUser(request.currentUser!.id, {
      unreadOnly: unreadOnly === 'true',
      cursor: cursor?.trim() || undefined,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
    });
  }

  @Post(':id/read')
  @UseGuards(SharedRateLimitGuard, CsrfGuard)
  @RateLimitPolicy('mutation')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark one owned notification as read' })
  @ApiOkResponse({ description: 'Updated notification' })
  markRead(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<UserNotificationDto> {
    return this.notificationsService.markRead(request.currentUser!.id, id);
  }

  @Post('read-all')
  @UseGuards(SharedRateLimitGuard, CsrfGuard)
  @RateLimitPolicy('mutation')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark all unread notifications read for the current user' })
  @ApiOkResponse({ description: 'Unread notifications marked read' })
  markAllRead(@Req() request: RequestWithAuth): Promise<{ updatedCount: number }> {
    return this.notificationsService.markAllRead(request.currentUser!.id);
  }

  @Get('stream')
  @ApiProduces('text/event-stream')
  @ApiOperation({ summary: 'Authenticated SSE stream for current user notification updates' })
  async streamNotifications(
    @Req() request: RequestWithAuth,
    @Res() response: Response,
  ): Promise<void> {
    const userId = request.currentUser!.id;
    const sessionId = request.currentSession!.id;
    const maxStreams = loadAppConfig().rateLimit.maxConcurrentStreamsPerUser;
    const currentCount = this.activeStreamsPerUser.get(userId) ?? 0;

    if (currentCount >= maxStreams) {
      response.status(HttpStatus.TOO_MANY_REQUESTS).json({
        code: 'STREAM_LIMIT_REACHED',
        message: 'Too many concurrent notification streams open for this account.',
      });
      return;
    }

    this.activeStreamsPerUser.set(userId, currentCount + 1);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders?.();

    const writeEvent = (event: string, data: unknown, id?: string) => {
      if (id) response.write(`id: ${id}\n`);
      response.write(`event: ${event}\n`);
      response.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const initial = await this.notificationsService
      .listForUser(userId, { limit: 10 })
      .catch(() => ({ unreadCount: 0, items: [], nextCursor: null }));
    writeEvent('snapshot', initial);

    let flushing = false;
    const pushSnapshot = async (hintId?: string) => {
      if (flushing || response.writableEnded) return;
      flushing = true;
      try {
        const snapshot = await this.notificationsService.listForUser(userId, { limit: 15 });
        writeEvent('notification', snapshot, hintId);
      } finally {
        flushing = false;
      }
    };

    const unsubscribe = this.queueService.subscribeToUserNotifications((hint) => {
      if (hint.userId === userId) {
        void pushSnapshot(hint.notificationId);
      }
    });

    const keepaliveTimer = setInterval(() => {
      if (response.writableEnded) return;
      void this.prisma.session
        .findUnique({ where: { id: sessionId }, select: { revokedAt: true, expiresAt: true } })
        .then((sess) => {
          if (!sess || sess.revokedAt !== null || sess.expiresAt.getTime() <= Date.now()) {
            cleanup();
            if (!response.writableEnded) response.end();
            return;
          }
          if (!response.writableEnded) response.write(': keepalive\n\n');
        })
        .catch(() => undefined);
    }, 15_000);
    keepaliveTimer.unref();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepaliveTimer);
      unsubscribe();
      const next = Math.max(0, (this.activeStreamsPerUser.get(userId) ?? 1) - 1);
      if (next === 0) this.activeStreamsPerUser.delete(userId);
      else this.activeStreamsPerUser.set(userId, next);
    };

    request.on('close', cleanup);
    response.on('close', cleanup);
  }
}
