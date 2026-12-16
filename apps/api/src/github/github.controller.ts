import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  type GitHubAuthorizeResponseDto,
  type GitHubBranchListResponseDto,
  type GitHubIntegrationStatusDto,
  type GitHubRepositoryListResponseDto,
  type MessageResponseDto,
  type ProjectRepositoryDto,
  type SelectRepositoryInput,
  SelectRepositorySchema,
  type UpdateBranchInput,
  UpdateBranchSchema,
} from '@deployforge/contracts';
import type { RequestWithAuth } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import {
  GitHubAuthorizeDocDto,
  GitHubBranchListDocDto,
  GitHubIntegrationStatusDocDto,
  GitHubRepositoryListDocDto,
  ProjectRepositoryDocDto,
  SelectRepositoryBodyDto,
  UpdateBranchBodyDto,
} from './github.dtos';
import { GitHubService } from './github.service';

@ApiTags('GitHub Integration')
@Controller()
@UseGuards(SessionAuthGuard)
export class GitHubController {
  constructor(@Inject(GitHubService) private readonly githubService: GitHubService) {}

  @Get('integrations/github/status')
  @ApiOperation({ summary: 'Check GitHub App configuration and current user connection status' })
  @ApiOkResponse({ type: GitHubIntegrationStatusDocDto })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  getStatus(@Req() request: RequestWithAuth): Promise<GitHubIntegrationStatusDto> {
    return this.githubService.getStatusForUser(request.currentUser!.id);
  }

  @Get('integrations/github/callback')
  @ApiOperation({ summary: 'Handle GitHub App OAuth callback with single-use PKCE state' })
  @ApiBadRequestResponse({ description: 'Missing or expired OAuth parameters' })
  @ApiForbiddenResponse({ description: 'Invalid or already used OAuth state' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  async callback(
    @Req() request: RequestWithAuth,
    @Res() response: Response,
    @Query('state') state?: string,
    @Query('code') code?: string,
    @Query('error') oauthError?: string,
  ): Promise<void> {
    const result = await this.githubService.handleCallback({
      userId: request.currentUser!.id,
      sessionId: request.currentSession!.id,
      rawState: state,
      code,
      oauthError,
    });
    response.redirect(HttpStatus.FOUND, result.redirectPath);
  }

  @Delete('integrations/github/connection')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disconnect the signed-in user GitHub authorization without deleting projects' })
  @ApiOkResponse({ description: 'GitHub disconnected' })
  async disconnectUser(@Req() request: RequestWithAuth): Promise<MessageResponseDto> {
    await this.githubService.disconnectUserGitHub(request.currentUser!.id);
    return { message: 'GitHub authorization disconnected.' };
  }

  @Post('projects/:id/github/authorize')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start GitHub App OAuth authorization bound to user, session, and project' })
  @ApiOkResponse({ type: GitHubAuthorizeDocDto })
  @ApiServiceUnavailableResponse({ description: 'GitHub App is not configured' })
  @ApiNotFoundResponse({ description: 'Project not found' })
  startAuthorize(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<GitHubAuthorizeResponseDto> {
    return this.githubService.startAuthorization({
      userId: request.currentUser!.id,
      sessionId: request.currentSession!.id,
      projectId: id,
    });
  }

  @Get('projects/:id/github/repositories')
  @ApiOperation({ summary: 'List GitHub App repositories accessible to the signed-in user' })
  @ApiOkResponse({ type: GitHubRepositoryListDocDto })
  @ApiTooManyRequestsResponse({ description: 'GitHub API rate limit exceeded' })
  async listRepositories(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<GitHubRepositoryListResponseDto> {
    const repositories = await this.githubService.listAuthorizedRepositories(
      request.currentUser!.id,
      id,
    );
    return { repositories };
  }

  @Get('projects/:id/repository')
  @ApiOperation({ summary: 'Get the currently connected repository and resolved commit SHA for a project' })
  @ApiOkResponse({ type: ProjectRepositoryDocDto })
  getProjectRepository(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<ProjectRepositoryDto | null> {
    return this.githubService.getProjectRepository(request.currentUser!.id, id);
  }

  @Put('projects/:id/repository')
  @UseGuards(CsrfGuard)
  @ApiOperation({ summary: 'Verify access and bind an authorized GitHub repository to a project' })
  @ApiBody({ type: SelectRepositoryBodyDto })
  @ApiOkResponse({ type: ProjectRepositoryDocDto })
  @ApiForbiddenResponse({ description: 'Repository or installation is not authorized' })
  selectRepository(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(SelectRepositorySchema)) body: SelectRepositoryInput,
  ): Promise<ProjectRepositoryDto> {
    return this.githubService.selectRepositoryForProject(
      request.currentUser!.id,
      id,
      body,
    );
  }

  @Get('projects/:id/github/branches')
  @ApiOperation({ summary: 'Browse branches and commit SHAs for the connected project repository' })
  @ApiOkResponse({ type: GitHubBranchListDocDto })
  async listBranches(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<GitHubBranchListResponseDto> {
    const branches = await this.githubService.listBranchesForProject(
      request.currentUser!.id,
      id,
    );
    return { branches };
  }

  @Patch('projects/:id/repository/branch')
  @UseGuards(CsrfGuard)
  @ApiOperation({ summary: 'Select a branch and resolve its latest commit SHA' })
  @ApiBody({ type: UpdateBranchBodyDto })
  @ApiOkResponse({ type: ProjectRepositoryDocDto })
  updateBranch(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateBranchSchema)) body: UpdateBranchInput,
  ): Promise<ProjectRepositoryDto> {
    return this.githubService.updateProjectBranch(
      request.currentUser!.id,
      id,
      body.branch,
    );
  }

  @Delete('projects/:id/repository')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disconnect the repository binding from a project without deleting saved configs or history' })
  @ApiOkResponse({ description: 'Repository disconnected' })
  async disconnectProjectRepository(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<MessageResponseDto> {
    await this.githubService.disconnectProjectRepository(request.currentUser!.id, id);
    return { message: 'Repository disconnected from project.' };
  }
}
