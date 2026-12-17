import * as fs from 'node:fs';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ProjectRepository } from '@deployforge/database';
import type {
  GitHubBranchDto,
  GitHubIntegrationStatusDto,
  GitHubRepositorySummaryDto,
  ProjectRepositoryDto,
  SelectRepositoryInput,
} from '@deployforge/contracts';
import { loadAppConfig } from '../config/app-config';
import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import {
  GitHubApiClient,
  GitHubRemoteError,
  type GitHubRepositoryRecord,
} from './github-api.client';

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

@Injectable()
export class GitHubService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CryptoService) private readonly cryptoService: CryptoService,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(GitHubApiClient) private readonly githubClient: GitHubApiClient,
  ) {}

  private readPrivateKeyPem(): string | null {
    const config = loadAppConfig();
    const keyPath = config.github.privateKeyPath;
    if (!keyPath) {
      return null;
    }
    try {
      const stat = fs.statSync(keyPath);
      if (!stat.isFile()) {
        return null;
      }
      const contents = fs.readFileSync(keyPath, 'utf8').trim();
      if (!contents.includes('PRIVATE KEY')) {
        return null;
      }
      return contents;
    } catch {
      return null;
    }
  }

  getConfigDiagnostics(): {
    configured: boolean;
    missing: string[];
    callbackUrl: string;
    privateKeyPem: string | null;
  } {
    const config = loadAppConfig();
    const missing: string[] = [];
    if (!config.github.appId) missing.push('GITHUB_APP_ID');
    if (!config.github.clientId) missing.push('GITHUB_CLIENT_ID');
    if (!config.github.clientSecret) missing.push('GITHUB_CLIENT_SECRET');
    if (!config.github.callbackUrl) missing.push('GITHUB_CALLBACK_URL');
    const privateKeyPem = this.readPrivateKeyPem();
    if (!privateKeyPem) missing.push('GITHUB_PRIVATE_KEY_PATH');

    return {
      configured: missing.length === 0,
      missing,
      callbackUrl: config.github.callbackUrl,
      privateKeyPem,
    };
  }

  async getStatusForUser(userId: string): Promise<GitHubIntegrationStatusDto> {
    const diagnostics = this.getConfigDiagnostics();
    const connection = await this.prisma.gitHubConnection.findUnique({
      where: { userId },
      select: {
        githubLogin: true,
        revokedAt: true,
      },
    });

    const userConnected = Boolean(connection && connection.revokedAt === null);
    return {
      configured: diagnostics.configured,
      missing: diagnostics.missing,
      callbackUrl: diagnostics.callbackUrl,
      userConnected,
      githubLogin: userConnected ? connection!.githubLogin : null,
    };
  }

  async startAuthorization(params: {
    userId: string;
    sessionId: string;
    projectId: string;
  }): Promise<{ authorizeUrl: string }> {
    await this.projectsService.findOneForOwner(params.userId, params.projectId);

    const diagnostics = this.getConfigDiagnostics();
    if (!diagnostics.configured) {
      throw new ServiceUnavailableException({
        code: 'GITHUB_NOT_CONFIGURED',
        message: `GitHub App integration is not configured yet (missing: ${diagnostics.missing.join(', ')}).`,
      });
    }

    const config = loadAppConfig();
    const rawState = this.cryptoService.generateRandomToken(32);
    const stateDigest = this.cryptoService.hmacDigest(rawState);
    const codeVerifier = this.cryptoService.generateRandomToken(32);
    const codeChallenge = this.cryptoService.computePkceChallenge(codeVerifier);
    const aad = `oauth-state:${params.userId}:${params.sessionId}:${params.projectId}`;
    const codeVerifierEncrypted = this.cryptoService.encrypt(codeVerifier, aad);

    await this.prisma.gitHubOAuthState.create({
      data: {
        stateDigest,
        codeVerifierEncrypted,
        userId: params.userId,
        sessionId: params.sessionId,
        projectId: params.projectId,
        expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
      },
    });

    const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
    authorizeUrl.searchParams.set('client_id', config.github.clientId);
    authorizeUrl.searchParams.set('redirect_uri', config.github.callbackUrl);
    authorizeUrl.searchParams.set('state', rawState);
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');

    return { authorizeUrl: authorizeUrl.toString() };
  }

  async handleCallback(params: {
    userId: string;
    sessionId: string;
    rawState?: string;
    code?: string;
    oauthError?: string;
  }): Promise<{ redirectPath: string }> {
    if (!params.rawState) {
      throw new BadRequestException({
        code: 'GITHUB_STATE_MISSING',
        message: 'Missing GitHub OAuth state parameter.',
      });
    }

    const stateDigest = this.cryptoService.hmacDigest(params.rawState);
    const oauthState = await this.prisma.$transaction(async (tx) => {
      const record = await tx.gitHubOAuthState.findUnique({
        where: { stateDigest },
      });

      if (!record) {
        return { status: 'invalid' as const };
      }
      if (record.userId !== params.userId || record.sessionId !== params.sessionId) {
        return { status: 'mismatch' as const };
      }
      if (record.usedAt !== null) {
        return { status: 'reused' as const };
      }
      if (record.expiresAt.getTime() <= Date.now()) {
        return { status: 'expired' as const };
      }

      const claimed = await tx.gitHubOAuthState.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: new Date() },
      });

      if (claimed.count !== 1) {
        return { status: 'reused' as const };
      }

      return { status: 'valid' as const, record };
    });

    if (oauthState.status === 'invalid' || oauthState.status === 'mismatch') {
      throw new ForbiddenException({
        code: 'GITHUB_STATE_INVALID',
        message: 'Invalid GitHub authorization state for this session.',
      });
    }

    if (oauthState.status === 'reused') {
      throw new ForbiddenException({
        code: 'GITHUB_STATE_REUSED',
        message: 'GitHub authorization state has already been used.',
      });
    }

    if (oauthState.status === 'expired') {
      throw new BadRequestException({
        code: 'GITHUB_STATE_EXPIRED',
        message: 'GitHub authorization state expired. Start the connection again.',
      });
    }

    const projectId = oauthState.record.projectId;
    await this.projectsService.findOneForOwner(params.userId, projectId);

    if (params.oauthError) {
      return {
        redirectPath: `/projects/${encodeURIComponent(projectId)}?github=denied`,
      };
    }

    if (!params.code) {
      throw new BadRequestException({
        code: 'GITHUB_CODE_MISSING',
        message: 'Missing GitHub authorization code.',
      });
    }

    const diagnostics = this.getConfigDiagnostics();
    if (!diagnostics.configured) {
      throw new ServiceUnavailableException({
        code: 'GITHUB_NOT_CONFIGURED',
        message: 'GitHub App integration is not configured.',
      });
    }

    const config = loadAppConfig();
    const aad = `oauth-state:${params.userId}:${params.sessionId}:${projectId}`;
    const codeVerifier = this.cryptoService.decrypt(
      oauthState.record.codeVerifierEncrypted,
      aad,
    );

    const tokens = await this.githubClient.exchangeOAuthCode({
      clientId: config.github.clientId,
      clientSecret: config.github.clientSecret,
      code: params.code,
      redirectUri: config.github.callbackUrl,
      codeVerifier,
    });

    const ghUser = await this.githubClient.getAuthenticatedUser(tokens.accessToken);
    const tokenAad = `github-connection:${params.userId}`;
    const accessTokenEncrypted = this.cryptoService.encrypt(tokens.accessToken, tokenAad);
    const refreshTokenEncrypted = tokens.refreshToken
      ? this.cryptoService.encrypt(tokens.refreshToken, tokenAad)
      : null;

    const now = Date.now();
    const tokenExpiresAt =
      tokens.expiresInSeconds !== null
        ? new Date(now + tokens.expiresInSeconds * 1000)
        : null;
    const refreshTokenExpiresAt =
      tokens.refreshTokenExpiresInSeconds !== null
        ? new Date(now + tokens.refreshTokenExpiresInSeconds * 1000)
        : null;

    await this.prisma.gitHubConnection.upsert({
      where: { userId: params.userId },
      create: {
        userId: params.userId,
        githubUserId: ghUser.id,
        githubLogin: ghUser.login,
        accessTokenEncrypted,
        refreshTokenEncrypted,
        tokenExpiresAt,
        refreshTokenExpiresAt,
        revokedAt: null,
      },
      update: {
        githubUserId: ghUser.id,
        githubLogin: ghUser.login,
        accessTokenEncrypted,
        refreshTokenEncrypted,
        tokenExpiresAt,
        refreshTokenExpiresAt,
        revokedAt: null,
      },
    });

    return {
      redirectPath: `/projects/${encodeURIComponent(projectId)}?github=connected`,
    };
  }

  private async getValidUserAccessToken(userId: string): Promise<{
    connectionId: string;
    accessToken: string;
  }> {
    const connection = await this.prisma.gitHubConnection.findUnique({
      where: { userId },
    });

    if (!connection || connection.revokedAt !== null) {
      throw new UnprocessableEntityException({
        code: 'GITHUB_NOT_CONNECTED',
        message: 'Connect your GitHub account before accessing repositories.',
      });
    }

    const tokenAad = `github-connection:${userId}`;
    const isExpiringSoon =
      connection.tokenExpiresAt !== null &&
      connection.tokenExpiresAt.getTime() <= Date.now() + 60_000;

    if (!isExpiringSoon) {
      return {
        connectionId: connection.id,
        accessToken: this.cryptoService.decrypt(connection.accessTokenEncrypted, tokenAad),
      };
    }

    if (!connection.refreshTokenEncrypted) {
      await this.prisma.gitHubConnection.update({
        where: { id: connection.id },
        data: { revokedAt: new Date() },
      });
      throw new UnprocessableEntityException({
        code: 'GITHUB_REAUTH_REQUIRED',
        message: 'GitHub authorization expired. Please reconnect GitHub.',
      });
    }

    const config = loadAppConfig();
    const refreshToken = this.cryptoService.decrypt(
      connection.refreshTokenEncrypted,
      tokenAad,
    );

    try {
      const refreshed = await this.githubClient.refreshUserToken({
        clientId: config.github.clientId,
        clientSecret: config.github.clientSecret,
        refreshToken,
      });

      const now = Date.now();
      await this.prisma.gitHubConnection.update({
        where: { id: connection.id },
        data: {
          accessTokenEncrypted: this.cryptoService.encrypt(refreshed.accessToken, tokenAad),
          refreshTokenEncrypted: refreshed.refreshToken
            ? this.cryptoService.encrypt(refreshed.refreshToken, tokenAad)
            : connection.refreshTokenEncrypted,
          tokenExpiresAt:
            refreshed.expiresInSeconds !== null
              ? new Date(now + refreshed.expiresInSeconds * 1000)
              : null,
          refreshTokenExpiresAt:
            refreshed.refreshTokenExpiresInSeconds !== null
              ? new Date(now + refreshed.refreshTokenExpiresInSeconds * 1000)
              : connection.refreshTokenExpiresAt,
        },
      });

      return {
        connectionId: connection.id,
        accessToken: refreshed.accessToken,
      };
    } catch (error) {
      await this.prisma.gitHubConnection.update({
        where: { id: connection.id },
        data: { revokedAt: new Date() },
      });
      throw this.mapGitHubError(error);
    }
  }

  async listAuthorizedRepositories(
    userId: string,
    projectId: string,
  ): Promise<GitHubRepositorySummaryDto[]> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const diagnostics = this.getConfigDiagnostics();
    if (!diagnostics.configured) {
      throw new ServiceUnavailableException({
        code: 'GITHUB_NOT_CONFIGURED',
        message: 'GitHub App integration is not configured.',
      });
    }

    const config = loadAppConfig();
    const { connectionId, accessToken } = await this.getValidUserAccessToken(userId);

    try {
      const installations = await this.githubClient.listUserInstallations(accessToken);
      const matchingInstallations = installations.filter(
        (inst) => inst.appId === config.github.appId,
      );

      const repositories: GitHubRepositorySummaryDto[] = [];
      for (const inst of matchingInstallations) {
        const repos = await this.githubClient.listInstallationRepositories(
          accessToken,
          inst.id,
        );
        for (const repo of repos) {
          repositories.push({
            installationId: inst.id,
            githubRepoId: repo.id,
            ownerLogin: repo.ownerLogin,
            repoName: repo.name,
            fullName: repo.fullName,
            htmlUrl: repo.htmlUrl,
            isPrivate: repo.isPrivate,
            defaultBranch: repo.defaultBranch,
          });
        }
      }

      repositories.sort((a, b) => a.fullName.localeCompare(b.fullName));
      return repositories;
    } catch (error) {
      if (
        error instanceof GitHubRemoteError &&
        error.code === 'GITHUB_REAUTH_REQUIRED'
      ) {
        await this.prisma.gitHubConnection.update({
          where: { id: connectionId },
          data: { revokedAt: new Date() },
        });
      }
      throw this.mapGitHubError(error);
    }
  }

  private async authorizeAndMintRepoToken(params: {
    userId: string;
    installationId: string;
    githubRepoId: string;
  }): Promise<{
    connectionId: string;
    installationToken: string;
    repository: GitHubRepositoryRecord;
  }> {
    const diagnostics = this.getConfigDiagnostics();
    if (!diagnostics.configured || !diagnostics.privateKeyPem) {
      throw new ServiceUnavailableException({
        code: 'GITHUB_NOT_CONFIGURED',
        message: 'GitHub App integration is not configured.',
      });
    }

    const config = loadAppConfig();
    const { connectionId, accessToken } = await this.getValidUserAccessToken(params.userId);

    try {
      const installations = await this.githubClient.listUserInstallations(accessToken);
      const installation = installations.find(
        (inst) =>
          inst.id === params.installationId && inst.appId === config.github.appId,
      );

      if (!installation) {
        throw new ForbiddenException({
          code: 'GITHUB_INSTALLATION_UNAUTHORIZED',
          message:
            'The selected GitHub App installation is not authorized for your account.',
        });
      }

      const repos = await this.githubClient.listInstallationRepositories(
        accessToken,
        installation.id,
      );
      const repository = repos.find((repo) => repo.id === params.githubRepoId);

      if (!repository) {
        throw new ForbiddenException({
          code: 'GITHUB_REPO_ACCESS_LOST',
          message:
            'Your GitHub authorization does not have access to this repository.',
        });
      }

      const installationToken =
        await this.githubClient.createInstallationAccessToken({
          appId: config.github.appId,
          privateKeyPem: diagnostics.privateKeyPem,
          installationId: installation.id,
          repositoryId: Number(repository.id),
        });

      return { connectionId, installationToken, repository };
    } catch (error) {
      if (
        error instanceof GitHubRemoteError &&
        error.code === 'GITHUB_REAUTH_REQUIRED'
      ) {
        await this.prisma.gitHubConnection.update({
          where: { id: connectionId },
          data: { revokedAt: new Date() },
        });
      }
      throw this.mapGitHubError(error);
    }
  }

  async selectRepositoryForProject(
    userId: string,
    projectId: string,
    input: SelectRepositoryInput,
  ): Promise<ProjectRepositoryDto> {
    await this.projectsService.findOneForOwner(userId, projectId);

    const { connectionId, installationToken, repository } =
      await this.authorizeAndMintRepoToken({
        userId,
        installationId: input.installationId,
        githubRepoId: input.githubRepoId,
      });

    try {
      const branches = await this.githubClient.listRepoBranches({
        token: installationToken,
        owner: repository.ownerLogin,
        repo: repository.name,
      });

      if (branches.length === 0) {
        throw new UnprocessableEntityException({
          code: 'GITHUB_EMPTY_REPOSITORY',
          message:
            'This repository has no commits or branches yet. Push an initial commit before connecting it.',
        });
      }

      const targetBranchName = input.branch || repository.defaultBranch;
      const matchedBranch =
        branches.find((b) => b.name === targetBranchName) ||
        branches.find((b) => b.name === repository.defaultBranch) ||
        branches[0];

      if (input.branch && !branches.some((b) => b.name === input.branch)) {
        throw new UnprocessableEntityException({
          code: 'GITHUB_BRANCH_NOT_FOUND',
          message: `Branch "${input.branch}" does not exist in ${repository.fullName}.`,
        });
      }

      const now = new Date();
      const saved = await this.prisma.projectRepository.upsert({
        where: { projectId },
        create: {
          projectId,
          connectionId,
          installationId: input.installationId,
          githubRepoId: repository.id,
          ownerLogin: repository.ownerLogin,
          repoName: repository.name,
          fullName: repository.fullName,
          htmlUrl: repository.htmlUrl,
          isPrivate: repository.isPrivate,
          defaultBranch: repository.defaultBranch,
          selectedBranch: matchedBranch.name,
          resolvedCommitSha: matchedBranch.commitSha,
          shaResolvedAt: now,
        },
        update: {
          connectionId,
          installationId: input.installationId,
          githubRepoId: repository.id,
          ownerLogin: repository.ownerLogin,
          repoName: repository.name,
          fullName: repository.fullName,
          htmlUrl: repository.htmlUrl,
          isPrivate: repository.isPrivate,
          defaultBranch: repository.defaultBranch,
          selectedBranch: matchedBranch.name,
          resolvedCommitSha: matchedBranch.commitSha,
          shaResolvedAt: now,
        },
      });

      await this.prisma.projectAutomationRule.updateMany({
        where: { projectId, enabled: true },
        data: {
          paused: true,
          pausedAt: now,
          pauseReason: 'Project repository binding changed; review and resume push automation.',
        },
      });

      return this.toProjectRepositoryDto(saved);
    } catch (error) {
      throw this.mapGitHubError(error);
    }
  }

  async getProjectRepository(
    userId: string,
    projectId: string,
  ): Promise<ProjectRepositoryDto | null> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const binding = await this.prisma.projectRepository.findUnique({
      where: { projectId },
    });
    return binding ? this.toProjectRepositoryDto(binding) : null;
  }

  async listBranchesForProject(
    userId: string,
    projectId: string,
  ): Promise<GitHubBranchDto[]> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const binding = await this.prisma.projectRepository.findUnique({
      where: { projectId },
    });

    if (!binding) {
      throw new NotFoundException({
        code: 'REPOSITORY_NOT_BOUND',
        message: 'Select a GitHub repository for this project first.',
      });
    }

    const { installationToken, repository } = await this.authorizeAndMintRepoToken({
      userId,
      installationId: binding.installationId,
      githubRepoId: binding.githubRepoId,
    });

    try {
      const branches = await this.githubClient.listRepoBranches({
        token: installationToken,
        owner: repository.ownerLogin,
        repo: repository.name,
      });

      return branches.map((branch) => ({
        name: branch.name,
        commitSha: branch.commitSha,
        protected: branch.isProtected,
      }));
    } catch (error) {
      throw this.mapGitHubError(error);
    }
  }

  async updateProjectBranch(
    userId: string,
    projectId: string,
    branchName: string,
  ): Promise<ProjectRepositoryDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const binding = await this.prisma.projectRepository.findUnique({
      where: { projectId },
    });

    if (!binding) {
      throw new NotFoundException({
        code: 'REPOSITORY_NOT_BOUND',
        message: 'Select a GitHub repository for this project first.',
      });
    }

    const { installationToken, repository } = await this.authorizeAndMintRepoToken({
      userId,
      installationId: binding.installationId,
      githubRepoId: binding.githubRepoId,
    });

    try {
      const branch = await this.githubClient.getBranch({
        token: installationToken,
        owner: repository.ownerLogin,
        repo: repository.name,
        branch: branchName,
      });

      const updated = await this.prisma.projectRepository.update({
        where: { projectId },
        data: {
          selectedBranch: branch.name,
          resolvedCommitSha: branch.commitSha,
          shaResolvedAt: new Date(),
        },
      });

      return this.toProjectRepositoryDto(updated);
    } catch (error) {
      if (
        error instanceof GitHubRemoteError &&
        error.code === 'GITHUB_RESOURCE_UNAVAILABLE'
      ) {
        throw new UnprocessableEntityException({
          code: 'GITHUB_BRANCH_NOT_FOUND',
          message: `Branch "${branchName}" was not found or was deleted on GitHub.`,
        });
      }
      throw this.mapGitHubError(error);
    }
  }

  async verifyProjectRepoAndResolveCurrentSha(
    userId: string,
    projectId: string,
  ): Promise<{
    binding: ProjectRepository;
    commitSha: string;
  }> {
    const binding = await this.prisma.projectRepository.findUnique({
      where: { projectId },
    });

    if (!binding) {
      throw new ConflictException({
        code: 'REPOSITORY_NOT_BOUND',
        message: 'Connect a GitHub repository and branch before preparing deployment.',
      });
    }

    const { installationToken, repository } = await this.authorizeAndMintRepoToken({
      userId,
      installationId: binding.installationId,
      githubRepoId: binding.githubRepoId,
    });

    try {
      const branch = await this.githubClient.getBranch({
        token: installationToken,
        owner: repository.ownerLogin,
        repo: repository.name,
        branch: binding.selectedBranch,
      });

      return {
        binding,
        commitSha: branch.commitSha,
      };
    } catch (error) {
      if (
        error instanceof GitHubRemoteError &&
        error.code === 'GITHUB_RESOURCE_UNAVAILABLE'
      ) {
        throw new UnprocessableEntityException({
          code: 'GITHUB_BRANCH_NOT_FOUND',
          message: `Selected branch "${binding.selectedBranch}" no longer exists on GitHub. Choose another branch before preparing deployment.`,
        });
      }
      throw this.mapGitHubError(error);
    }
  }

  async disconnectProjectRepository(
    userId: string,
    projectId: string,
  ): Promise<void> {
    await this.projectsService.findOneForOwner(userId, projectId);
    await this.prisma.$transaction(async (tx) => {
      await tx.projectRepository.deleteMany({
        where: { projectId },
      });
      await tx.projectAutomationRule.updateMany({
        where: { projectId, enabled: true },
        data: {
          enabled: false,
          paused: true,
          pausedAt: new Date(),
          pauseReason: 'Repository disconnected from project.',
        },
      });
    });
  }

  async disconnectUserGitHub(userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.projectAutomationRule.updateMany({
        where: { project: { ownerId: userId }, enabled: true },
        data: {
          enabled: false,
          paused: true,
          pausedAt: new Date(),
          pauseReason: 'GitHub App connection revoked.',
        },
      });
      await tx.projectRepository.deleteMany({
        where: { project: { ownerId: userId } },
      });
      await tx.gitHubOAuthState.deleteMany({
        where: { userId },
      });
      await tx.gitHubConnection.deleteMany({
        where: { userId },
      });
    });
  }

  private toProjectRepositoryDto(record: ProjectRepository): ProjectRepositoryDto {
    return {
      id: record.id,
      projectId: record.projectId,
      installationId: record.installationId,
      githubRepoId: record.githubRepoId,
      ownerLogin: record.ownerLogin,
      repoName: record.repoName,
      fullName: record.fullName,
      htmlUrl: record.htmlUrl,
      isPrivate: record.isPrivate,
      defaultBranch: record.defaultBranch,
      selectedBranch: record.selectedBranch,
      resolvedCommitSha: record.resolvedCommitSha,
      shaResolvedAt: record.shaResolvedAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  private mapGitHubError(error: unknown): unknown {
    if (error instanceof HttpException) {
      return error;
    }
    if (error instanceof GitHubRemoteError) {
      return new HttpException(
        {
          code: error.code,
          message: error.message,
        },
        error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : HttpStatus.BAD_GATEWAY,
      );
    }
    return error;
  }
}
