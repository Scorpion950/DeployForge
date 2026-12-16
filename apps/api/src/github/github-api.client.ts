import * as crypto from 'node:crypto';
import {
  BadGatewayException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';

export interface GitHubOAuthTokenResponse {
  accessToken: string;
  refreshToken: string | null;
  expiresInSeconds: number | null;
  refreshTokenExpiresInSeconds: number | null;
}

export interface GitHubUserProfile {
  id: string;
  login: string;
}

export interface GitHubInstallationRecord {
  id: string;
  appId: string;
  accountLogin: string;
}

export interface GitHubRepositoryRecord {
  id: string;
  name: string;
  fullName: string;
  ownerLogin: string;
  htmlUrl: string;
  isPrivate: boolean;
  defaultBranch: string;
}

export interface GitHubBranchRecord {
  name: string;
  commitSha: string;
  isProtected: boolean;
}

export class GitHubRemoteError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubRemoteError';
  }
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function hasNextLink(linkHeader: string | null): boolean {
  if (!linkHeader) {
    return false;
  }
  return linkHeader.split(',').some((part) => part.includes('rel="next"'));
}

@Injectable()
export class GitHubApiClient {
  private readonly apiBaseUrl = 'https://api.github.com';
  private readonly oauthBaseUrl = 'https://github.com';

  createAppJwt(appId: string, privateKeyPem: string): string {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64UrlEncode(
      JSON.stringify({
        iat: nowSeconds - 60,
        exp: nowSeconds + 540,
        iss: appId,
      }),
    );
    const unsigned = `${header}.${payload}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const signature = signer.sign(privateKeyPem).toString('base64url');
    return `${unsigned}.${signature}`;
  }

  async exchangeOAuthCode(params: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<GitHubOAuthTokenResponse> {
    const response = await fetch(`${this.oauthBaseUrl}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'DeployForge-Platform',
      },
      body: JSON.stringify({
        client_id: params.clientId,
        client_secret: params.clientSecret,
        code: params.code,
        redirect_uri: params.redirectUri,
        code_verifier: params.codeVerifier,
      }),
    });

    if (!response.ok) {
      throw new BadGatewayException({
        code: 'GITHUB_OAUTH_EXCHANGE_FAILED',
        message: 'Failed to exchange GitHub authorization code.',
      });
    }

    const body = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      refresh_token_expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!body.access_token || body.error) {
      throw new GitHubRemoteError(
        HttpStatus.BAD_REQUEST,
        'GITHUB_OAUTH_REJECTED',
        body.error_description || 'GitHub authorization code is invalid or expired.',
      );
    }

    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? null,
      expiresInSeconds: typeof body.expires_in === 'number' ? body.expires_in : null,
      refreshTokenExpiresInSeconds:
        typeof body.refresh_token_expires_in === 'number'
          ? body.refresh_token_expires_in
          : null,
    };
  }

  async refreshUserToken(params: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }): Promise<GitHubOAuthTokenResponse> {
    const response = await fetch(`${this.oauthBaseUrl}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'DeployForge-Platform',
      },
      body: JSON.stringify({
        client_id: params.clientId,
        client_secret: params.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: params.refreshToken,
      }),
    });

    if (!response.ok) {
      throw new GitHubRemoteError(
        HttpStatus.UNAUTHORIZED,
        'GITHUB_REAUTH_REQUIRED',
        'GitHub authorization expired. Please reconnect GitHub.',
      );
    }

    const body = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      refresh_token_expires_in?: number;
      error?: string;
    };

    if (!body.access_token || body.error) {
      throw new GitHubRemoteError(
        HttpStatus.UNAUTHORIZED,
        'GITHUB_REAUTH_REQUIRED',
        'GitHub authorization was revoked or expired. Please reconnect GitHub.',
      );
    }

    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? params.refreshToken,
      expiresInSeconds: typeof body.expires_in === 'number' ? body.expires_in : null,
      refreshTokenExpiresInSeconds:
        typeof body.refresh_token_expires_in === 'number'
          ? body.refresh_token_expires_in
          : null,
    };
  }

  async getAuthenticatedUser(userAccessToken: string): Promise<GitHubUserProfile> {
    const data = await this.githubJson<{ id: number; login: string }>(
      '/user',
      userAccessToken,
    );
    return {
      id: String(data.id),
      login: data.login,
    };
  }

  async listUserInstallations(
    userAccessToken: string,
  ): Promise<GitHubInstallationRecord[]> {
    const results: GitHubInstallationRecord[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const { data, linkHeader } = await this.githubJsonWithHeaders<{
        installations: Array<{
          id: number;
          app_id: number;
          account?: { login?: string } | null;
        }>;
      }>(`/user/installations?per_page=100&page=${page}`, userAccessToken);

      for (const item of data.installations) {
        results.push({
          id: String(item.id),
          appId: String(item.app_id),
          accountLogin: item.account?.login || 'unknown',
        });
      }

      if (!hasNextLink(linkHeader) || data.installations.length < 100) {
        break;
      }
    }
    return results;
  }

  async listInstallationRepositories(
    userAccessToken: string,
    installationId: string,
  ): Promise<GitHubRepositoryRecord[]> {
    const results: GitHubRepositoryRecord[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const { data, linkHeader } = await this.githubJsonWithHeaders<{
        repositories: Array<{
          id: number;
          name: string;
          full_name: string;
          owner: { login: string };
          html_url: string;
          private: boolean;
          default_branch: string;
        }>;
      }>(
        `/user/installations/${encodeURIComponent(installationId)}/repositories?per_page=100&page=${page}`,
        userAccessToken,
      );

      for (const repo of data.repositories) {
        results.push({
          id: String(repo.id),
          name: repo.name,
          fullName: repo.full_name,
          ownerLogin: repo.owner.login,
          htmlUrl: repo.html_url,
          isPrivate: Boolean(repo.private),
          defaultBranch: repo.default_branch,
        });
      }

      if (!hasNextLink(linkHeader) || data.repositories.length < 100) {
        break;
      }
    }
    return results;
  }

  async createInstallationAccessToken(params: {
    appId: string;
    privateKeyPem: string;
    installationId: string;
    repositoryId: number;
  }): Promise<string> {
    const jwt = this.createAppJwt(params.appId, params.privateKeyPem);
    const response = await fetch(
      `${this.apiBaseUrl}/app/installations/${encodeURIComponent(params.installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'DeployForge-Platform',
        },
        body: JSON.stringify({
          repository_ids: [params.repositoryId],
          permissions: {
            contents: 'read',
            metadata: 'read',
          },
        }),
      },
    );

    await this.throwIfGitHubError(response);
    const data = (await response.json()) as { token?: string };
    if (!data.token) {
      throw new GitHubRemoteError(
        HttpStatus.BAD_GATEWAY,
        'GITHUB_INSTALLATION_TOKEN_FAILED',
        'GitHub did not return an installation token.',
      );
    }
    return data.token;
  }

  async listRepoBranches(params: {
    token: string;
    owner: string;
    repo: string;
  }): Promise<GitHubBranchRecord[]> {
    const results: GitHubBranchRecord[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const { data, linkHeader } = await this.githubJsonWithHeaders<
        Array<{
          name: string;
          commit: { sha: string };
          protected?: boolean;
        }>
      >(
        `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/branches?per_page=100&page=${page}`,
        params.token,
      );

      for (const branch of data) {
        results.push({
          name: branch.name,
          commitSha: branch.commit.sha,
          isProtected: Boolean(branch.protected),
        });
      }

      if (!hasNextLink(linkHeader) || data.length < 100) {
        break;
      }
    }
    return results;
  }

  async getBranch(params: {
    token: string;
    owner: string;
    repo: string;
    branch: string;
  }): Promise<GitHubBranchRecord> {
    const encodedBranch = params.branch
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');

    const data = await this.githubJson<{
      name: string;
      commit: { sha: string };
      protected?: boolean;
    }>(
      `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/branches/${encodedBranch}`,
      params.token,
    );

    return {
      name: data.name,
      commitSha: data.commit.sha,
      isProtected: Boolean(data.protected),
    };
  }

  private async githubJson<T>(path: string, token: string): Promise<T> {
    const { data } = await this.githubJsonWithHeaders<T>(path, token);
    return data;
  }

  private async githubJsonWithHeaders<T>(
    path: string,
    token: string,
  ): Promise<{ data: T; linkHeader: string | null }> {
    const response = await fetch(`${this.apiBaseUrl}${path}`, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'DeployForge-Platform',
      },
    });

    await this.throwIfGitHubError(response);
    const data = (await response.json()) as T;
    return {
      data,
      linkHeader: response.headers.get('link'),
    };
  }

  private async throwIfGitHubError(response: Response): Promise<void> {
    if (response.ok) {
      return;
    }

    const rateRemaining = response.headers.get('x-ratelimit-remaining');
    if (
      response.status === 429 ||
      (response.status === 403 && rateRemaining === '0')
    ) {
      throw new HttpException(
        {
          code: 'GITHUB_RATE_LIMITED',
          message: 'GitHub API rate limit exceeded. Please wait briefly and try again.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (response.status === 401) {
      throw new GitHubRemoteError(
        HttpStatus.UNAUTHORIZED,
        'GITHUB_REAUTH_REQUIRED',
        'GitHub authorization expired or was revoked. Please reconnect GitHub.',
      );
    }

    if (response.status === 403 || response.status === 404) {
      throw new GitHubRemoteError(
        response.status,
        'GITHUB_RESOURCE_UNAVAILABLE',
        'The requested GitHub resource is unavailable or access was removed.',
      );
    }

    throw new BadGatewayException({
      code: 'GITHUB_API_ERROR',
      message: `GitHub API request failed with status ${response.status}.`,
    });
  }
}
