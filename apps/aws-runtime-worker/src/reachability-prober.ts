import * as http from 'node:http';
import {
  isPublicUnicastIpv4Address,
  isSafeHealthCheckPath,
} from '@deployforge/contracts';

export interface ExternalProbeParams {
  publicIp: string;
  healthCheckPath: string;
  expectedReleaseMarker: string;
  allowedIngressCidr: string | null;
  timeoutMs?: number;
}

export interface ExternalProbeResult {
  reachabilityStatus:
    | 'CLOSED_INGRESS'
    | 'VERIFIED'
    | 'UNVERIFIED_EXTERNAL'
    | 'UNREACHABLE';
  httpStatus: number | null;
  releaseMarkerMatched: boolean;
  errorMessage: string | null;
}

function httpGetIpLiteral(params: {
  ip: string;
  port: number;
  path: string;
  timeoutMs: number;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: params.ip,
        port: params.port,
        path: params.path,
        method: 'GET',
        headers: {
          Host: params.ip,
          'User-Agent': 'DeployForge-HealthProbe/1.0',
        },
        timeout: params.timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Timed out after ${params.timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function probePublicNginxEndpoint(
  params: ExternalProbeParams,
): Promise<ExternalProbeResult> {
  if (!params.allowedIngressCidr) {
    return {
      reachabilityStatus: 'CLOSED_INGRESS',
      httpStatus: null,
      releaseMarkerMatched: false,
      errorMessage:
        'Security group keeps all inbound ports closed. Configure an approved IPv4 /32 CIDR in Infrastructure to enable external browser access.',
    };
  }

  if (!isPublicUnicastIpv4Address(params.publicIp)) {
    return {
      reachabilityStatus: 'UNREACHABLE',
      httpStatus: null,
      releaseMarkerMatched: false,
      errorMessage:
        'Refused external probe because destination address is not a valid public unicast IPv4 literal.',
    };
  }

  if (!isSafeHealthCheckPath(params.healthCheckPath)) {
    return {
      reachabilityStatus: 'UNREACHABLE',
      httpStatus: null,
      releaseMarkerMatched: false,
      errorMessage: 'Refused external probe due to unsafe health-check path.',
    };
  }

  const timeoutMs = Math.max(1500, Math.min(8000, params.timeoutMs ?? 4000));
  let lastErr: string | null = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await httpGetIpLiteral({
        ip: params.publicIp,
        port: 80,
        path: params.healthCheckPath,
        timeoutMs,
      });

      // Deny redirects so probe cannot follow attacker-controlled Location headers
      if (res.statusCode >= 300 && res.statusCode < 400) {
        return {
          reachabilityStatus: 'UNREACHABLE',
          httpStatus: res.statusCode,
          releaseMarkerMatched: false,
          errorMessage: `External probe rejected HTTP redirect (${res.statusCode}) on ${params.healthCheckPath}.`,
        };
      }

      const rawMarker = res.headers['x-deployforge-release'];
      const actualMarker = Array.isArray(rawMarker) ? rawMarker[0] : rawMarker;
      const markerMatched = actualMarker === params.expectedReleaseMarker;

      if (res.statusCode >= 200 && res.statusCode < 300 && markerMatched) {
        return {
          reachabilityStatus: 'VERIFIED',
          httpStatus: res.statusCode,
          releaseMarkerMatched: true,
          errorMessage: null,
        };
      }

      if (res.statusCode >= 200 && res.statusCode < 300 && !markerMatched) {
        return {
          reachabilityStatus: 'UNREACHABLE',
          httpStatus: res.statusCode,
          releaseMarkerMatched: false,
          errorMessage: `Gateway release marker mismatch (expected ${params.expectedReleaseMarker}, got ${actualMarker || 'none'}). Address may belong to a stale/different host.`,
        };
      }

      lastErr = `External probe returned HTTP ${res.statusCode}.`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : 'External probe failed.';
    }
    await new Promise((r) => setTimeout(r, 800));
  }

  // Distinguish timeout/refusal caused by worker egress IP differing from operator's /32 SG rule
  if (lastErr && /timed out|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/i.test(lastErr)) {
    return {
      reachabilityStatus: 'UNVERIFIED_EXTERNAL',
      httpStatus: null,
      releaseMarkerMatched: false,
      errorMessage: `Host container and Nginx passed local SSM verification, and SG restricts TCP 80 to ${params.allowedIngressCidr}. Worker egress could not reach http://${params.publicIp}${params.healthCheckPath} (${lastErr}). Verify directly from the allowed client IP.`,
    };
  }

  return {
    reachabilityStatus: 'UNREACHABLE',
    httpStatus: null,
    releaseMarkerMatched: false,
    errorMessage: lastErr || 'External reachability probe failed.',
  };
}
