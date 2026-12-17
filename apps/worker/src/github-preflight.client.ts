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

  getBranchHeadSha?(params: {
    token: string;
    owner: string;
    repo: string;
    branch: string;
  }): Promise<string>;

  downloadCommitTarball(params: {
    token: string;
    owner: string;
    repo: string;
    commitSha: string;
    maxBytes: number;
  }): Promise<Buffer>;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

export function sanitizeFailureMessage(raw: string): string {
  return raw
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[redacted-token]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[redacted-token]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [redacted]')
    .replace(/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, '[redacted-key]')
    .slice(0, 400);
}

export class FetchWorkerGitHubClient implements WorkerGitHubClient {
  private readonly apiBaseUrl = 'https://api.github.com';
  private readonly requestTimeoutMs = 15_000;
  private readonly tarballTimeoutMs = 60_000;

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
      this.requestTimeoutMs,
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
    const repoRes = await this.fetchWithTimeout(
      `${this.apiBaseUrl}${repoPath}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${params.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'DeployForge-Worker',
        },
      },
      this.requestTimeoutMs,
    );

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
      this.requestTimeoutMs,
    );

    if (!commitRes.ok) {
      throw this.classifyGitHubHttpError(commitRes, 'commit');
    }

    const commitData = (await commitRes.json()) as { sha?: string };
    if (
      !commitData.sha ||
      commitData.sha.toLowerCase() !== params.commitSha.toLowerCase()
    ) {
      throw new PreflightError(
        'GITHUB_COMMIT_MISMATCH',
        'GitHub returned a different commit SHA than expected.',
        false,
      );
    }

    return { commitSha: commitData.sha };
  }

  async getBranchHeadSha(params: {
    token: string;
    owner: string;
    repo: string;
    branch: string;
  }): Promise<string> {
    const encodedBranch = params.branch
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
    const res = await this.fetchWithTimeout(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/branches/${encodedBranch}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${params.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'DeployForge-Worker',
        },
      },
      this.requestTimeoutMs,
    );
    if (!res.ok) {
      throw this.classifyGitHubHttpError(res, 'commit');
    }
    const data = (await res.json()) as { commit?: { sha?: string } };
    const sha = data.commit?.sha;
    if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
      throw new PreflightError(
        'GITHUB_BRANCH_HEAD_INVALID',
        'GitHub returned an invalid branch head SHA.',
        false,
      );
    }
    return sha.toLowerCase();
  }

  async downloadCommitTarball(params: {
    token: string;
    owner: string;
    repo: string;
    commitSha: string;
    maxBytes: number;
  }): Promise<Buffer> {
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/tarball/${encodeURIComponent(params.commitSha)}`;
    const response = await this.fetchWithTimeout(
      url,
      {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${params.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'DeployForge-Worker',
        },
      },
      this.tarballTimeoutMs,
    );

    if (!response.ok) {
      throw this.classifyGitHubHttpError(response, 'commit');
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > params.maxBytes) {
        throw new PreflightError(
          'SOURCE_SIZE_LIMIT_EXCEEDED',
          `Repository source archive exceeds maximum allowed size (${params.maxBytes} bytes).`,
          false,
        );
      }
    }

    if (!response.body) {
      throw new PreflightError(
        'GITHUB_TARBALL_EMPTY',
        'GitHub returned an empty source archive stream.',
        true,
      );
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > params.maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new PreflightError(
            'SOURCE_SIZE_LIMIT_EXCEEDED',
            `Repository source archive exceeds maximum allowed size (${params.maxBytes} bytes).`,
            false,
          );
        }
        chunks.push(Buffer.from(value));
      }
    }

    return Buffer.concat(chunks, totalBytes);
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
        'GitHub API rate limit exceeded during preflight/source retrieval.',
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
