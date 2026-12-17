import type { AppFramework } from '@deployforge/contracts';

export interface JenkinsTriggerParams {
  jobName: string;
  buildId: string;
  runId: string;
  projectId: string;
  correlationId: string;
  attemptNumber: number;
  framework: AppFramework;
  imageRepository: string;
  imageTag: string;
  buildTimeoutSec: number;
  scanTimeoutSec: number;
  maxImageBytes: number;
}

export interface JenkinsQueueItemState {
  state: 'queued' | 'cancelled' | 'started';
  buildNumber?: number;
  buildUrl?: string;
}

export interface JenkinsBuildInfo {
  building: boolean;
  result: 'SUCCESS' | 'FAILURE' | 'ABORTED' | 'UNSTABLE' | null;
  durationMs: number;
  url: string;
}

export interface JenkinsLogChunk {
  text: string;
  nextOffset: number;
  hasMore: boolean;
}

export interface BuildProvider {
  isConfigured(): boolean;
  triggerBuild(params: JenkinsTriggerParams): Promise<{ queueId: string }>;
  getQueueItem(queueId: string): Promise<JenkinsQueueItemState>;
  findBuildByCorrelationId(
    jobName: string,
    correlationId: string,
    stagedBuildId: string,
  ): Promise<{ buildNumber: number; buildUrl: string; building: boolean; result: string | null } | null>;
  getBuildInfo(jobName: string, buildNumber: number): Promise<JenkinsBuildInfo>;
  getProgressiveLog(
    jobName: string,
    buildNumber: number,
    startOffset: number,
  ): Promise<JenkinsLogChunk>;
  fetchArtifactJson<T>(
    jobName: string,
    buildNumber: number,
    artifactPath: string,
  ): Promise<T | null>;
  cancelQueueItem(queueId: string): Promise<void>;
  stopBuild(jobName: string, buildNumber: number): Promise<void>;
}

export class JenkinsBuildProvider implements BuildProvider {
  private cachedCrumb: { field: string; value: string; cookie: string } | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly serviceUser: string,
    private readonly getPassword: () => string | null,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.serviceUser && this.getPassword());
  }

  private getAuthHeader(): string {
    const password = this.getPassword();
    if (!this.serviceUser || !password) {
      throw new Error('Jenkins service credentials are not configured.');
    }
    return `Basic ${Buffer.from(`${this.serviceUser}:${password}`, 'utf8').toString('base64')}`;
  }

  private async getCrumbHeaders(): Promise<Record<string, string>> {
    const auth = this.getAuthHeader();
    if (this.cachedCrumb) {
      return {
        Authorization: auth,
        [this.cachedCrumb.field]: this.cachedCrumb.value,
        ...(this.cachedCrumb.cookie ? { Cookie: this.cachedCrumb.cookie } : {}),
      };
    }

    const res = await fetch(`${this.baseUrl}/crumbIssuer/api/json`, {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(5000),
    });

    if (res.ok) {
      const data = (await res.json()) as {
        crumbRequestField?: string;
        crumb?: string;
      };
      const setCookie = res.headers.get('set-cookie');
      const cookie = setCookie ? setCookie.split(';')[0] : '';
      if (data.crumbRequestField && data.crumb) {
        this.cachedCrumb = {
          field: data.crumbRequestField,
          value: data.crumb,
          cookie,
        };
        return {
          Authorization: auth,
          [this.cachedCrumb.field]: this.cachedCrumb.value,
          ...(cookie ? { Cookie: cookie } : {}),
        };
      }
    }

    return { Authorization: auth };
  }

  private async postWithCrumb(
    url: string,
    body?: URLSearchParams,
  ): Promise<Response> {
    let headers = await this.getCrumbHeaders();
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    let res = await fetch(url, {
      method: 'POST',
      headers,
      body: body?.toString(),
      signal: AbortSignal.timeout(10_000),
    });

    if (res.status === 403) {
      this.cachedCrumb = null;
      headers = await this.getCrumbHeaders();
      if (body) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: body?.toString(),
        signal: AbortSignal.timeout(10_000),
      });
    }

    return res;
  }

  async triggerBuild(params: JenkinsTriggerParams): Promise<{ queueId: string }> {
    const form = new URLSearchParams({
      DF_BUILD_ID: params.buildId,
      DF_RUN_ID: params.runId,
      DF_PROJECT_ID: params.projectId,
      DF_CORRELATION_ID: params.correlationId,
      DF_ATTEMPT: String(params.attemptNumber),
      DF_FRAMEWORK: params.framework,
      DF_IMAGE_REPO: params.imageRepository,
      DF_IMAGE_TAG: params.imageTag,
      DF_BUILD_TIMEOUT_SEC: String(params.buildTimeoutSec),
      DF_SCAN_TIMEOUT_SEC: String(params.scanTimeoutSec),
      DF_MAX_IMAGE_BYTES: String(params.maxImageBytes),
    });

    const url = `${this.baseUrl}/job/${encodeURIComponent(params.jobName)}/buildWithParameters`;
    const res = await this.postWithCrumb(url, form);
    if (!res.ok && res.status !== 201) {
      throw new Error(`Jenkins buildWithParameters failed with HTTP ${res.status}.`);
    }

    const location = res.headers.get('location') || '';
    const match = location.match(/\/queue\/item\/(\d+)/);
    if (!match) {
      throw new Error('Jenkins did not return a queue item location header.');
    }
    return { queueId: match[1] };
  }

  async getQueueItem(queueId: string): Promise<JenkinsQueueItemState> {
    const res = await fetch(
      `${this.baseUrl}/queue/item/${encodeURIComponent(queueId)}/api/json`,
      {
        headers: { Authorization: this.getAuthHeader() },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (res.status === 404) {
      return { state: 'cancelled' };
    }
    if (!res.ok) {
      throw new Error(`Jenkins queue item lookup failed with HTTP ${res.status}.`);
    }

    const data = (await res.json()) as {
      cancelled?: boolean;
      executable?: { number?: number; url?: string } | null;
    };

    if (data.cancelled) {
      return { state: 'cancelled' };
    }
    if (data.executable && typeof data.executable.number === 'number') {
      return {
        state: 'started',
        buildNumber: data.executable.number,
        buildUrl: data.executable.url || undefined,
      };
    }
    return { state: 'queued' };
  }

  async findBuildByCorrelationId(
    jobName: string,
    correlationId: string,
    stagedBuildId: string,
  ): Promise<{
    buildNumber: number;
    buildUrl: string;
    building: boolean;
    result: string | null;
  } | null> {
    const tree = encodeURIComponent(
      'builds[number,url,result,building,actions[parameters[name,value]]]{0,20}',
    );
    const res = await fetch(
      `${this.baseUrl}/job/${encodeURIComponent(jobName)}/api/json?tree=${tree}`,
      {
        headers: { Authorization: this.getAuthHeader() },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      return null;
    }

    const data = (await res.json()) as {
      builds?: Array<{
        number?: number;
        url?: string;
        result?: string | null;
        building?: boolean;
        actions?: Array<{
          parameters?: Array<{ name?: string; value?: string }>;
        }>;
      }>;
    };

    for (const build of data.builds ?? []) {
      const params = (build.actions ?? []).flatMap((a) => a.parameters ?? []);
      const matchedBuildId = params.find((p) => p.name === 'DF_BUILD_ID')?.value;
      const matchedCorrelation = params.find(
        (p) => p.name === 'DF_CORRELATION_ID',
      )?.value;
      if (
        matchedBuildId === stagedBuildId ||
        (correlationId && matchedCorrelation === correlationId)
      ) {
        if (typeof build.number === 'number') {
          return {
            buildNumber: build.number,
            buildUrl:
              build.url ||
              `${this.baseUrl}/job/${encodeURIComponent(jobName)}/${build.number}/`,
            building: Boolean(build.building),
            result: build.result ?? null,
          };
        }
      }
    }

    return null;
  }

  async getBuildInfo(jobName: string, buildNumber: number): Promise<JenkinsBuildInfo> {
    const res = await fetch(
      `${this.baseUrl}/job/${encodeURIComponent(jobName)}/${buildNumber}/api/json`,
      {
        headers: { Authorization: this.getAuthHeader() },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      throw new Error(`Jenkins build status lookup failed with HTTP ${res.status}.`);
    }
    const data = (await res.json()) as {
      building?: boolean;
      result?: JenkinsBuildInfo['result'];
      duration?: number;
      url?: string;
    };
    return {
      building: Boolean(data.building),
      result: data.result ?? null,
      durationMs: typeof data.duration === 'number' ? data.duration : 0,
      url:
        data.url ||
        `${this.baseUrl}/job/${encodeURIComponent(jobName)}/${buildNumber}/`,
    };
  }

  async getProgressiveLog(
    jobName: string,
    buildNumber: number,
    startOffset: number,
  ): Promise<JenkinsLogChunk> {
    const res = await fetch(
      `${this.baseUrl}/job/${encodeURIComponent(jobName)}/${buildNumber}/logText/progressiveText?start=${startOffset}`,
      {
        headers: { Authorization: this.getAuthHeader() },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      throw new Error(`Jenkins progressive log fetch failed with HTTP ${res.status}.`);
    }
    const text = await res.text();
    const nextSizeHeader = res.headers.get('x-text-size');
    const nextOffset = nextSizeHeader
      ? Number.parseInt(nextSizeHeader, 10)
      : startOffset + Buffer.byteLength(text, 'utf8');
    const hasMore = res.headers.get('x-more-data') === 'true';
    return {
      text,
      nextOffset: Number.isFinite(nextOffset) ? nextOffset : startOffset,
      hasMore,
    };
  }

  async fetchArtifactJson<T>(
    jobName: string,
    buildNumber: number,
    artifactPath: string,
  ): Promise<T | null> {
    const cleanPath = artifactPath.replace(/^\/+/, '');
    const res = await fetch(
      `${this.baseUrl}/job/${encodeURIComponent(jobName)}/${buildNumber}/artifact/${cleanPath}`,
      {
        headers: { Authorization: this.getAuthHeader() },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(`Jenkins artifact fetch failed (${cleanPath}, HTTP ${res.status}).`);
    }
    return (await res.json()) as T;
  }

  async cancelQueueItem(queueId: string): Promise<void> {
    await this.postWithCrumb(
      `${this.baseUrl}/queue/cancelItem?id=${encodeURIComponent(queueId)}`,
    ).catch(() => undefined);
  }

  async stopBuild(jobName: string, buildNumber: number): Promise<void> {
    await this.postWithCrumb(
      `${this.baseUrl}/job/${encodeURIComponent(jobName)}/${buildNumber}/stop`,
    ).catch(() => undefined);
  }
}
