import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  type BuildServiceStatusDto,
  type MessageResponseDto,
  type TrustedRepositoryDto,
  type TrustedRepositoryInput,
  TrustedRepositorySchema,
} from '@deployforge/contracts';
import type { RequestWithAuth } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import {
  BuildServiceStatusDocDto,
  TrustedRepositoryBodyDto,
} from './deployments.dtos';
import { DeploymentsService } from './deployments.service';

@ApiTags('Build Service & Execution Policy')
@Controller('integrations/build')
@UseGuards(SessionAuthGuard)
export class BuildIntegrationsController {
  constructor(
    @Inject(DeploymentsService)
    private readonly deploymentsService: DeploymentsService,
  ) {}

  @Get('status')
  @ApiOperation({ summary: 'Check Jenkins, BuildKit, registry availability and trusted repository allowlist' })
  @ApiOkResponse({ type: BuildServiceStatusDocDto })
  getStatus(@Req() request: RequestWithAuth): Promise<BuildServiceStatusDto> {
    return this.deploymentsService.getBuildServiceStatus(request.currentUser!.id);
  }

  @Get('trusted-repositories')
  @ApiOperation({ summary: 'List database-managed trusted repository policy entries' })
  @ApiOkResponse({ description: 'Trusted repository entries' })
  async listTrusted(): Promise<{ repositories: TrustedRepositoryDto[] }> {
    const repositories = await this.deploymentsService.listTrustedRepositories();
    return { repositories };
  }

  @Post('trusted-repositories')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add or enable a trusted repository in the execution policy (Administrator only)' })
  @ApiBody({ type: TrustedRepositoryBodyDto })
  @ApiForbiddenResponse({ description: 'Administrator role and CSRF token required' })
  addTrusted(
    @Req() request: RequestWithAuth,
    @Body(new ZodValidationPipe(TrustedRepositorySchema)) body: TrustedRepositoryInput,
  ): Promise<TrustedRepositoryDto> {
    return this.deploymentsService.addTrustedRepository(
      request.currentUser!.id,
      request.currentUser!.role,
      body,
    );
  }

  @Delete('trusted-repositories/:entryId')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a trusted repository policy entry (Administrator only)' })
  @ApiForbiddenResponse({ description: 'Administrator role and CSRF token required' })
  async removeTrusted(
    @Req() request: RequestWithAuth,
    @Param('entryId') entryId: string,
  ): Promise<MessageResponseDto> {
    await this.deploymentsService.removeTrustedRepository(
      request.currentUser!.role,
      entryId,
    );
    return { message: 'Trusted repository entry removed.' };
  }
}
