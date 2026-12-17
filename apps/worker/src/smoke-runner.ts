export interface SmokeTestRequest {
  imageRepository: string;
  imageDigest: string;
  containerPort: number;
  healthCheckPath: string;
  timeoutMs?: number;
}

export interface SmokeTestOutcome {
  passed: boolean;
  httpStatus: number | null;
  localImageId: string | null;
  checkedAt: string;
  durationMs: number;
  summary: string;
  errorMessage?: string;
}

export interface SmokeRunner {
  checkHealth(): Promise<boolean>;
  runSmokeTest(req: SmokeTestRequest): Promise<SmokeTestOutcome>;
}

export class HttpSmokeRunner implements SmokeRunner {
  constructor(private readonly baseUrl: string) {}

  async checkHealth(): Promise<boolean> {
    if (!this.baseUrl) {
      return false;
    }
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(2500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async runSmokeTest(req: SmokeTestRequest): Promise<SmokeTestOutcome> {
    const res = await fetch(`${this.baseUrl}/smoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(Math.max(45_000, (req.timeoutMs ?? 20_000) + 45_000)),
    });

    const data = (await res.json().catch(() => ({}))) as Partial<SmokeTestOutcome>;
    return {
      passed: Boolean(data.passed) && res.ok,
      httpStatus: typeof data.httpStatus === 'number' ? data.httpStatus : null,
      localImageId: typeof data.localImageId === 'string' ? data.localImageId : null,
      checkedAt: typeof data.checkedAt === 'string' ? data.checkedAt : new Date().toISOString(),
      durationMs: typeof data.durationMs === 'number' ? data.durationMs : 0,
      summary:
        typeof data.summary === 'string'
          ? data.summary
          : `Smoke runner returned HTTP ${res.status}.`,
      errorMessage: typeof data.errorMessage === 'string' ? data.errorMessage : undefined,
    };
  }
}
