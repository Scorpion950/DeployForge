import * as crypto from 'node:crypto';

export class PreflightError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'PreflightError';
  }
}

export interface WorkerGitHubClient {
  createInstallationAccessToken(params: {
    appId: string;
    privateKeyPem: string;
    installationId: string;
    repositoryId: number;
  }): Promise<string>;

  verifyRepositoryAndCommit(params: {
    token: string;
    owner: string;
    repo: string;
    expectedRepoId: string;
    commitSha: string;
  }): Promise<{ commitSha: string }>;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

export function sanitizeFailureMessage(raw: string): string {
  // Never expose Bearer/GitHub tokens or PEM headers in stored error messages.
  return raw
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[redacted-token]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, '[redacted-key]')
    .slice(0, 400);
}

export class FetchWorkerGitHubClient implements WorkerGitHubClient {
  private readonly apiBaseUrl = 'https://api.github.com';
  private readonly requestTimeoutMs = 10_000;

  private createAppJwt(appId: string, privateKeyPem: string): string {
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

  async createInstallationAccessToken(params: {
    appId: string;
    privateKeyPem: string;
    installationId: string;
    repositoryId: number;
  }): Promise<string> {
    const jwt = this.createAppJwt(params.appId, params.privateKeyPem);
    const response = await this.fetchWithTimeout(
      `${this.apiBaseUrl}/app/installations/${encodeURIComponent(params.installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'DeployForge-Worker',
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

    if (!response.ok) {
      throw this.classifyGitHubHttpError(response, 'installation');
    }

    const data = (await response.json()) as { token?: string };
    if (!data.token) {
      throw new PreflightError(
        'GITHUB_INSTALLATION_TOKEN_FAILED',
        'GitHub did not return an installation access token.',
        true,
      );
    }

    return data.token;
  }

  async verifyRepositoryAndCommit(params: {
    token: string;
    owner: string;
    repo: string;
    expectedRepoId: string;
    commitSha: string;
  }): Promise<{ commitSha: string }> {
    const repoPath = `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`;
    const repoRes = await this.fetchWithTimeout(`${this.apiBaseUrl}${repoPath}`, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${params.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'DeployForge-Worker',
      },
    });

    if (!repoRes.ok) {
      throw this.classifyGitHubHttpError(repoRes, 'repository');
    }

    const repoData = (await repoRes.json()) as { id?: number };
    if (String(repoData.id) !== params.expectedRepoId) {
      throw new PreflightError(
        'GITHUB_REPO_MISMATCH',
        'Recorded GitHub repository ID no longer matches the target repository.',
        false,
      );
    }

    const commitRes = await this.fetchWithTimeout(
      `${this.apiBaseUrl}${repoPath}/commits/${encodeURIComponent(params.commitSha)}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${params.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'DeployForge-Worker',
        },
      },
    );

    if (!commitRes.ok) {
      throw this.classifyGitHubHttpError(commitRes, 'commit');
    }

    const commitData = (await commitRes.json()) as { sha?: string };
    if (!commitData.sha || commitData.sha.toLowerCase() !== params.commitSha.toLowerCase()) {
      throw new PreflightError(
        'GITHUB_COMMIT_MISMATCH',
        'GitHub returned a different commit SHA than expected.',
        false,
      );
    }

    return { commitSha: commitData.sha };
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      return await fetch(url, {
        ...init,
        signal: controller.signal,
      });
    } catch (error) {
      const msg =
        error instanceof Error && error.name === 'AbortError'
          ? 'GitHub API request timed out.'
          : 'Network error while reaching GitHub API.';
      throw new PreflightError('GITHUB_NETWORK_ERROR', msg, true);
    } finally {
      clearTimeout(timer);
    }
  }

  private classifyGitHubHttpError(
    response: Response,
    phase: 'installation' | 'repository' | 'commit',
  ): PreflightError {
    const rateRemaining = response.headers.get('x-ratelimit-remaining');
    if (
      response.status === 429 ||
      (response.status === 403 && rateRemaining === '0')
    ) {
      return new PreflightError(
        'GITHUB_RATE_LIMITED',
        'GitHub API rate limit exceeded during preflight validation.',
        true,
      );
    }

    if (response.status >= 500) {
      return new PreflightError(
        'GITHUB_UPSTREAM_UNAVAILABLE',
        `GitHub API returned temporary upstream error (${response.status}).`,
        true,
      );
    }

    if (phase === 'installation') {
      return new PreflightError(
        'GITHUB_INSTALLATION_ACCESS_REVOKED',
        'GitHub App installation no longer has access to the recorded repository.',
        false,
      );
    }

    if (phase === 'repository') {
      return new PreflightError(
        'GITHUB_REPO_ACCESS_LOST',
        'Recorded GitHub repository is inaccessible or no longer authorized.',
        false,
      );
    }

    return new PreflightError(
      'GITHUB_COMMIT_NOT_FOUND',
      'Recorded commit SHA could not be found in the GitHub repository.',
      false,
    );
  }
}
