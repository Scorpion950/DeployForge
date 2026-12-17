import type { AppFramework } from '@deployforge/contracts';

export interface StartRuntimeRequest {
  projectId: string;
  runtimeId: string;
  deploymentRunId: string;
  generation: number;
  framework: AppFramework;
  imageRepository: string;
  imageDigest: string;
  expectedLocalImageId?: string | null;
  internalPort: number;
  routeHostname: string;
  slot?: 'BLUE' | 'GREEN';
  releaseMarker?: string;
  envVars: Record<string, string>;
}

export interface StartedRuntimeInfo {
  containerId: string;
  containerName: string;
  networkName: string;
  imageId: string | null;
  imageRef: string;
}

export interface ProbeRuntimeRequest {
  projectId: string;
  generation: number;
  containerName?: string;
  internalPort: number;
  healthCheckPath: string;
  timeoutMs: number;
  consecutiveSuccesses?: number;
}

export interface ProbeRuntimeResult {
  healthy: boolean;
  httpStatus: number | null;
  running: boolean;
  exitCode: number | null;
  imageId: string | null;
  errorMessage: string | null;
}

export interface ActivateRouteRequest {
  projectId: string;
  generation: number;
  upstreamGeneration?: number;
  containerName?: string;
  slot?: 'BLUE' | 'GREEN';
  releaseMarker?: string;
  internalPort: number;
  healthCheckPath: string;
  routeHostname: string;
}

export interface ActivateRouteResult {
  activated: boolean;
  httpStatus: number;
  releaseMarker?: string;
  slot?: 'BLUE' | 'GREEN';
  routeHostname: string;
  containerName: string;
}

export interface ProbeRoutedResult {
  ok: boolean;
  httpStatus: number | null;
  observedMarker: string | null;
  managedBy: string | null;
  errorMessage: string | null;
}

export interface InspectRouteResult {
  exists: boolean;
  generation: number | null;
  slot: 'BLUE' | 'GREEN' | null;
  releaseMarker: string | null;
  routeHostname: string | null;
}

export interface InspectRuntimeResult {
  exists: boolean;
  containerId: string | null;
  containerName: string;
  running: boolean;
  status: string;
  exitCode: number | null;
  restartCount: number;
  imageId: string | null;
  startedAt: string | null;
}

export interface RuntimeStatsResult {
  exists: boolean;
  running: boolean;
  containerName: string;
  restartCount: number;
  cpuPercent: number | null;
  memoryUsedBytes: number | null;
  memoryLimitBytes: number | null;
  pids: number | null;
}

export interface RuntimeRunnerLogEntry {
  timestamp: string;
  stream: string;
  message: string;
}

export interface ManagedContainerSummary {
  id: string;
  name: string;
  state: string;
  projectId: string | null;
  runtimeId: string | null;
  generation: number;
  hostname: string | null;
}

export interface RuntimeProvider {
  checkHealth(): Promise<boolean>;
  startRuntime(req: StartRuntimeRequest): Promise<StartedRuntimeInfo>;
  probeDirect(req: ProbeRuntimeRequest): Promise<ProbeRuntimeResult>;
  stopRuntime(projectId: string, timeoutSec: number): Promise<void>;
  startExistingRuntime(
    projectId: string,
    generation: number,
    containerName?: string | null,
  ): Promise<{ containerId: string; containerName: string; imageId: string | null; running: boolean }>;
  restartRuntime(
    projectId: string,
    generation: number,
    timeoutSec: number,
    containerName?: string | null,
  ): Promise<void>;
  removeRuntime(projectId: string, options?: { keepGeneration?: number | null; keepContainerName?: string | null }): Promise<{ removedContainers: string[] }>;
  inspectRuntime(projectId: string, generation: number, containerName?: string | null): Promise<InspectRuntimeResult>;
  getStats?(projectId: string, generation: number, containerName?: string | null): Promise<RuntimeStatsResult>;
  getLogs(projectId: string, generation: number, options?: { since?: string; tail?: number; containerName?: string | null }): Promise<RuntimeRunnerLogEntry[]>;
  listManaged(): Promise<{ containers: ManagedContainerSummary[]; routeFiles: string[] }>;
}

export interface RoutingProvider {
  activateRoute(req: ActivateRouteRequest): Promise<ActivateRouteResult>;
  probeRouted?(req: {
    projectId: string;
    routeHostname: string;
    healthCheckPath: string;
    expectedReleaseMarker?: string;
  }): Promise<ProbeRoutedResult>;
  inspectRoute?(projectId: string): Promise<InspectRouteResult>;
  deactivateRoute(projectId: string): Promise<void>;
}

export class HttpLocalRuntimeClient implements RuntimeProvider, RoutingProvider {
  constructor(
    private readonly baseUrl: string,
    private readonly getToken: () => string | null,
  ) {}

  private async postJson<T>(
    endpoint: string,
    body: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (!this.baseUrl) {
      throw new Error('RUNTIME_RUNNER_URL is not configured.');
    }
    const token = this.getToken();
    if (!token) {
      throw new Error('Runtime runner authentication token is unavailable.');
    }

    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DeployForge-Runner-Token': token,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
    if (!res.ok) {
      throw new Error(data.error || `Runtime runner responded with HTTP ${res.status}.`);
    }
    return data;
  }

  async checkHealth(): Promise<boolean> {
    if (!this.baseUrl) return false;
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(2500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  startRuntime(req: StartRuntimeRequest): Promise<StartedRuntimeInfo> {
    return this.postJson<StartedRuntimeInfo>('/runtimes/start', req, 120_000);
  }

  probeDirect(req: ProbeRuntimeRequest): Promise<ProbeRuntimeResult> {
    return this.postJson<ProbeRuntimeResult>(
      '/runtimes/probe',
      req,
      Math.max(15_000, req.timeoutMs + 10_000),
    );
  }

  async stopRuntime(projectId: string, timeoutSec: number): Promise<void> {
    await this.postJson('/runtimes/stop', { projectId, timeoutSec }, (timeoutSec + 20) * 1000);
  }

  startExistingRuntime(
    projectId: string,
    generation: number,
    containerName?: string | null,
  ): Promise<{ containerId: string; containerName: string; imageId: string | null; running: boolean }> {
    return this.postJson(
      '/runtimes/start-existing',
      { projectId, generation, ...(containerName ? { containerName } : {}) },
      30_000,
    );
  }

  async restartRuntime(
    projectId: string,
    generation: number,
    timeoutSec: number,
    containerName?: string | null,
  ): Promise<void> {
    await this.postJson(
      '/runtimes/restart',
      { projectId, generation, timeoutSec, ...(containerName ? { containerName } : {}) },
      (timeoutSec + 30) * 1000,
    );
  }

  removeRuntime(
    projectId: string,
    options?: { keepGeneration?: number | null; keepContainerName?: string | null },
  ): Promise<{ removedContainers: string[] }> {
    return this.postJson(
      '/runtimes/remove',
      {
        projectId,
        ...(options?.keepGeneration !== undefined ? { keepGeneration: options.keepGeneration } : {}),
        ...(options?.keepContainerName ? { keepContainerName: options.keepContainerName } : {}),
      },
      30_000,
    );
  }

  inspectRuntime(
    projectId: string,
    generation: number,
    containerName?: string | null,
  ): Promise<InspectRuntimeResult> {
    return this.postJson<InspectRuntimeResult>(
      '/runtimes/inspect',
      { projectId, generation, ...(containerName ? { containerName } : {}) },
      12_000,
    );
  }

  getStats(
    projectId: string,
    generation: number,
    containerName?: string | null,
  ): Promise<RuntimeStatsResult> {
    return this.postJson<RuntimeStatsResult>(
      '/runtimes/stats',
      { projectId, generation, ...(containerName ? { containerName } : {}) },
      12_000,
    );
  }

  async getLogs(
    projectId: string,
    generation: number,
    options?: { since?: string; tail?: number; containerName?: string | null },
  ): Promise<RuntimeRunnerLogEntry[]> {
    const res = await this.postJson<{ entries: RuntimeRunnerLogEntry[] }>(
      '/runtimes/logs',
      {
        projectId,
        generation,
        ...(options?.containerName ? { containerName: options.containerName } : {}),
        ...(options?.since ? { since: options.since } : {}),
        ...(options?.tail ? { tail: options.tail } : {}),
      },
      15_000,
    );
    return res.entries || [];
  }

  listManaged(): Promise<{ containers: ManagedContainerSummary[]; routeFiles: string[] }> {
    return this.postJson('/runtimes/list-managed', {}, 15_000);
  }

  activateRoute(req: ActivateRouteRequest): Promise<ActivateRouteResult> {
    return this.postJson<ActivateRouteResult>('/routes/activate', req, 25_000);
  }

  probeRouted(req: {
    projectId: string;
    routeHostname: string;
    healthCheckPath: string;
    expectedReleaseMarker?: string;
  }): Promise<ProbeRoutedResult> {
    return this.postJson<ProbeRoutedResult>('/routes/probe', req, 10_000);
  }

  inspectRoute(projectId: string): Promise<InspectRouteResult> {
    return this.postJson<InspectRouteResult>('/routes/inspect', { projectId }, 8_000);
  }

  async deactivateRoute(projectId: string): Promise<void> {
    await this.postJson('/routes/deactivate', { projectId }, 20_000);
  }
}
