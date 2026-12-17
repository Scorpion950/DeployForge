import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  UseGuards,
  type RawBodyRequest,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { RateLimitPolicy, SharedRateLimitGuard } from '../common/rate-limit.guard';
import { GitHubWebhookService } from './github-webhook.service';

@ApiTags('GitHub Webhooks')
@Controller('webhooks/github')
export class GitHubWebhookController {
  constructor(
    @Inject(GitHubWebhookService) private readonly webhookService: GitHubWebhookService,
  ) {}

  @Post()
  @UseGuards(SharedRateLimitGuard)
  @RateLimitPolicy('webhook')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Receive HMAC-SHA256 authenticated GitHub App push webhooks and enqueue eligible automated deployments',
  })
  receiveWebhook(
    @Req() request: RawBodyRequest<Request>,
    @Headers('x-hub-signature-256') signatureHeader: string | string[] | undefined,
    @Headers('x-github-event') eventHeader: string | string[] | undefined,
    @Headers('x-github-delivery') deliveryHeader: string | string[] | undefined,
    @Headers('content-type') contentTypeHeader: string | string[] | undefined,
  ): Promise<{ received: boolean; outcome: string; deliveryId?: string }> {
    return this.webhookService.ingestGitHubWebhook({
      rawBody: request.rawBody,
      signatureHeader,
      eventHeader,
      deliveryHeader,
      contentTypeHeader,
    });
  }
}
