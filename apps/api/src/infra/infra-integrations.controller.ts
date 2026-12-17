import {
  Controller,
  Get,
  Inject,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type {
  AwsRuntimeCapabilityDto,
  InfraCapabilityDto,
} from '@deployforge/contracts';
import type { RequestWithAuth } from '../auth/auth.types';
import { SessionAuthGuard } from '../auth/session.guard';
import { RuntimeService } from '../deployments/runtime.service';
import { InfraService } from './infra.service';

@ApiTags('AWS Infrastructure Readiness & Policy')
@Controller('integrations/infra')
@UseGuards(SessionAuthGuard)
export class InfraIntegrationsController {
  constructor(
    @Inject(InfraService) private readonly infraService: InfraService,
    @Inject(RuntimeService) private readonly runtimeService: RuntimeService,
  ) {}

  @Get('status')
  @ApiOperation({
    summary:
      'Inspect AWS opt-in status, state backend readiness, environment cap, and operator approval rights',
  })
  @ApiOkResponse({ description: 'Sanitized AWS infrastructure capability summary' })
  getCapability(@Req() request: RequestWithAuth): Promise<InfraCapabilityDto> {
    return this.infraService.getCapability(request.currentUser!.id);
  }

  @Get('aws-runtime-status')
  @ApiOperation({
    summary:
      'Inspect isolated aws-runtime-worker availability, profile readiness, and opt-in AWS deployment controls',
  })
  @ApiOkResponse({ description: 'Sanitized AWS runtime capability summary' })
  getAwsRuntimeCapability(): Promise<AwsRuntimeCapabilityDto> {
    return this.runtimeService.getAwsRuntimeCapability();
  }
}
