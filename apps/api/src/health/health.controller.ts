import {
  Controller,
  Get,
  Inject,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type {
  HealthLiveResponseDto,
  HealthReadyResponseDto,
} from '@deployforge/contracts';
import { PrismaService } from '../prisma/prisma.service';
import { QueueService } from '../queue/queue.service';

class HealthLiveDocDto {
  @ApiProperty({ type: String, example: 'ok' })
  status!: 'ok';

  @ApiProperty({ type: String, example: 'deployforge-api' })
  service!: string;

  @ApiProperty({ type: String })
  timestamp!: string;
}

class HealthChecksDocDto {
  @ApiProperty({ type: String, enum: ['up', 'down'] })
  postgres!: 'up' | 'down';

  @ApiProperty({ type: String, enum: ['up', 'down'] })
  redis!: 'up' | 'down';

  @ApiProperty({ type: String, enum: ['up', 'down'] })
  queue!: 'up' | 'down';
}

class HealthReadyDocDto {
  @ApiProperty({ type: String, enum: ['ready', 'not_ready'] })
  status!: 'ready' | 'not_ready';

  @ApiProperty({ type: String, example: 'deployforge-api' })
  service!: string;

  @ApiProperty({ type: String })
  timestamp!: string;

  @ApiProperty({ type: () => HealthChecksDocDto })
  checks!: HealthChecksDocDto;
}

@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(QueueService) private readonly queueService: QueueService,
  ) {}

  @Get('live')
  @ApiOperation({ summary: 'Process liveness probe' })
  @ApiOkResponse({ type: HealthLiveDocDto })
  getLive(): HealthLiveResponseDto {
    return {
      status: 'ok',
      service: 'deployforge-api',
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe checking PostgreSQL, Redis, and BullMQ connectivity' })
  @ApiOkResponse({ type: HealthReadyDocDto })
  @ApiServiceUnavailableResponse({ description: 'One or more required dependencies are unavailable' })
  async getReady(): Promise<HealthReadyResponseDto> {
    const [pgHealthy, queueStatus] = await Promise.all([
      this.prisma.isHealthy(),
      this.queueService.checkHealth(),
    ]);

    const checks: HealthReadyResponseDto['checks'] = {
      postgres: pgHealthy ? 'up' : 'down',
      redis: queueStatus.redis,
      queue: queueStatus.queue,
    };

    const ready =
      checks.postgres === 'up' &&
      checks.redis === 'up' &&
      checks.queue === 'up';

    const payload: HealthReadyResponseDto = {
      status: ready ? 'ready' : 'not_ready',
      service: 'deployforge-api',
      timestamp: new Date().toISOString(),
      checks,
    };

    if (!ready) {
      throw new ServiceUnavailableException({
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'Required backend dependencies are not ready.',
        ...payload,
      });
    }

    return payload;
  }
}
