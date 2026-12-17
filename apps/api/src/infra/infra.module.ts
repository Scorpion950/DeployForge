import { Module } from '@nestjs/common';
import { DeploymentsModule } from '../deployments/deployments.module';
import { ProjectsModule } from '../projects/projects.module';
import { InfraIntegrationsController } from './infra-integrations.controller';
import { InfraController } from './infra.controller';
import { InfraService } from './infra.service';

@Module({
  imports: [ProjectsModule, DeploymentsModule],
  controllers: [InfraController, InfraIntegrationsController],
  providers: [InfraService],
  exports: [InfraService],
})
export class InfraModule {}
