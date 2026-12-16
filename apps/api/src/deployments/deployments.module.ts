import { Module } from '@nestjs/common';
import { GitHubModule } from '../github/github.module';
import { ProjectsModule } from '../projects/projects.module';
import { DeploymentsController } from './deployments.controller';
import { DeploymentsService } from './deployments.service';
import { OutboxRelayService } from './outbox-relay.service';

@Module({
  imports: [ProjectsModule, GitHubModule],
  controllers: [DeploymentsController],
  providers: [DeploymentsService, OutboxRelayService],
  exports: [DeploymentsService, OutboxRelayService],
})
export class DeploymentsModule {}
