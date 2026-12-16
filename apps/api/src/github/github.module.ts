import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { GitHubApiClient } from './github-api.client';
import { GitHubController } from './github.controller';
import { GitHubService } from './github.service';

@Module({
  imports: [ProjectsModule],
  controllers: [GitHubController],
  providers: [GitHubApiClient, GitHubService],
  exports: [GitHubApiClient, GitHubService],
})
export class GitHubModule {}
