import { Module } from '@nestjs/common';
import { GitHubModule } from '../github/github.module';
import { ProjectsModule } from '../projects/projects.module';
import { BuildIntegrationsController } from './build-integrations.controller';
import { DeploymentsController } from './deployments.controller';
import { DeploymentsService } from './deployments.service';
import { GitHubWebhookController } from './github-webhook.controller';
import { GitHubWebhookService } from './github-webhook.service';
import { OutboxRelayService } from './outbox-relay.service';
import { RuntimeController } from './runtime.controller';
import { RuntimeService } from './runtime.service';

@Module({
  imports: [ProjectsModule, GitHubModule],
  controllers: [
    DeploymentsController,
    BuildIntegrationsController,
    RuntimeController,
    GitHubWebhookController,
  ],
  providers: [DeploymentsService, OutboxRelayService, RuntimeService, GitHubWebhookService],
  exports: [DeploymentsService, OutboxRelayService, RuntimeService, GitHubWebhookService],
})
export class DeploymentsModule {}
