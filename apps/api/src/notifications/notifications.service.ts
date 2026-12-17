import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  type NotificationListResponseDto,
  type UserNotificationDto,
  redactSensitiveText,
} from '@deployforge/contracts';
import {
  NotificationCategory,
  NotificationSeverity,
  Prisma,
  Role,
  type UserNotification,
} from '@deployforge/database';
import { z } from 'zod';
import { loadAppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';
import { QueueService } from '../queue/queue.service';

const UuidSchema = z.string().uuid();

export interface NotifyUserParams {
  userId: string;
  projectId?: string | null;
  deploymentRunId?: string | null;
  runtimeOperationId?: string | null;
  infraOperationId?: string | null;
  severity: NotificationSeverity;
  category: NotificationCategory;
  title: string;
  message: string;
  linkPath?: string | null;
  dedupeKey: string;
  extraSecrets?: readonly string[];
}

@Injectable()
export class NotificationsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(QueueService) private readonly queueService: QueueService,
  ) {}

  toDto(row: UserNotification): UserNotificationDto {
    return {
      id: row.id,
      userId: row.userId,
      projectId: row.projectId,
      deploymentRunId: row.deploymentRunId,
      runtimeOperationId: row.runtimeOperationId,
      infraOperationId: row.infraOperationId,
      severity: row.severity,
      category: row.category,
      title: redactSensitiveText(row.title),
      message: redactSensitiveText(row.message),
      linkPath: row.linkPath && row.linkPath.startsWith('/') ? row.linkPath : null,
      readAt: row.readAt?.toISOString() ?? null,
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async notifyUser(params: NotifyUserParams): Promise<UserNotificationDto | null> {
    const safeTitle = redactSensitiveText(params.title, params.extraSecrets).slice(0, 160);
    const safeMessage = redactSensitiveText(params.message, params.extraSecrets).slice(0, 600);
    const safeLink =
      params.linkPath && params.linkPath.startsWith('/') ? params.linkPath.slice(0, 240) : null;
    const dedupeKey = params.dedupeKey.slice(0, 180);

    try {
      const existing = await this.prisma.userNotification.findUnique({
        where: { userId_dedupeKey: { userId: params.userId, dedupeKey } },
      });
      if (existing) {
        return this.toDto(existing);
      }

      const created = await this.prisma.userNotification.create({
        data: {
          userId: params.userId,
          projectId: params.projectId ?? null,
          deploymentRunId: params.deploymentRunId ?? null,
          runtimeOperationId: params.runtimeOperationId ?? null,
          infraOperationId: params.infraOperationId ?? null,
          severity: params.severity,
          category: params.category,
          title: safeTitle,
          message: safeMessage,
          linkPath: safeLink,
          dedupeKey,
        },
      });
      await this.queueService.publishUserNotificationHint(params.userId, created.id);
      return this.toDto(created);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return null;
      }
      return null;
    }
  }

  async notifyOperators(
    params: Omit<NotifyUserParams, 'userId'>,
  ): Promise<void> {
    const cfg = loadAppConfig();
    const operators = await this.prisma.user.findMany({
      where: {
        OR: [
          { role: Role.ADMINISTRATOR },
          ...(cfg.infra.operatorEmails.length > 0
            ? [{ email: { in: cfg.infra.operatorEmails } }]
            : []),
        ],
      },
      select: { id: true },
      take: 25,
    });
    for (const op of operators) {
      await this.notifyUser({ ...params, userId: op.id });
    }
  }

  async listForUser(
    userId: string,
    options?: { unreadOnly?: boolean; cursor?: string; limit?: number },
  ): Promise<NotificationListResponseDto> {
    const take = Math.min(50, Math.max(1, options?.limit ?? 20));
    const cursorDate =
      options?.cursor && !Number.isNaN(new Date(options.cursor).getTime())
        ? new Date(options.cursor)
        : null;

    const where: Prisma.UserNotificationWhereInput = {
      userId,
      ...(options?.unreadOnly ? { readAt: null } : {}),
      ...(cursorDate ? { createdAt: { lt: cursorDate } } : {}),
    };

    const [rows, unreadCount] = await Promise.all([
      this.prisma.userNotification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: take + 1,
      }),
      this.prisma.userNotification.count({
        where: { userId, readAt: null },
      }),
    ]);

    const hasMore = rows.length > take;
    const sliced = rows.slice(0, take);
    const nextCursor =
      hasMore && sliced.length > 0 ? sliced[sliced.length - 1].createdAt.toISOString() : null;

    return {
      unreadCount,
      items: sliced.map((r) => this.toDto(r)),
      nextCursor,
    };
  }

  async markRead(userId: string, notificationId: string): Promise<UserNotificationDto> {
    if (!UuidSchema.safeParse(notificationId).success) {
      throw new NotFoundException({
        code: 'NOTIFICATION_NOT_FOUND',
        message: 'Notification not found.',
      });
    }
    const existing = await this.prisma.userNotification.findFirst({
      where: { id: notificationId, userId },
    });
    if (!existing) {
      throw new NotFoundException({
        code: 'NOTIFICATION_NOT_FOUND',
        message: 'Notification not found.',
      });
    }
    if (existing.readAt) {
      return this.toDto(existing);
    }
    const updated = await this.prisma.userNotification.update({
      where: { id: existing.id },
      data: { readAt: new Date() },
    });
    await this.queueService.publishUserNotificationHint(userId, updated.id);
    return this.toDto(updated);
  }

  async markAllRead(userId: string): Promise<{ updatedCount: number }> {
    const res = await this.prisma.userNotification.updateMany({
      where: { userId, readAt: null },
      data: { readAt: new Date() },
    });
    if (res.count > 0) {
      await this.queueService.publishUserNotificationHint(userId, 'read-all');
    }
    return { updatedCount: res.count };
  }
}
