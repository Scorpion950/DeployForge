import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AwsRuntimeWorkerConfig } from './config';
import type { CommandRunner } from './command-runner';
import type { VerifiedAwsRuntimeSession } from './aws-session';

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
].join(', ');

interface OciManifestPayload {
  schemaVersion?: number;
  mediaType?: string;
  config?: { digest?: string; size?: number };
  layers?: Array<{ digest?: string; size?: number }>;
  manifests?: Array<{
    digest?: string;
    size?: number;
    mediaType?: string;
    platform?: { architecture?: string; os?: string };
  }>;
}

interface OciImageConfig {
  architecture?: string;
  os?: string;
}

export interface InspectedSourceArtifact {
  rootDigest: string;
  platformDigest: string;
  configDigest: string;
  layerDigests: string[];
  architecture: string;
  os: string;
  mediaType: string;
  sizeBytes: number;
}

export interface PublishedEcrResult {
  ecrRegistry: string;
  ecrRepositoryName: string;
  ecrRepositoryUrl: string;
  destinationTag: string;
  destinationDigest: string;
  destinationImageRef: string;
  sourcePlatformDigest: string;
  configDigest: string;
  architecture: string;
  os: string;
  mediaType: string;
  sizeBytes: number;
  reusedExisting: boolean;
}

export class EcrPublishError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EcrPublishError';
  }
}

async function fetchRegistryManifestAndVerifyPlatform(params: {
  registryBaseUrl: string;
  repository: string;
  digestOrTag: string;
  authHeader?: string;
}): Promise<InspectedSourceArtifact> {
  const headers: Record<string, string> = { Accept: MANIFEST_ACCEPT };
  if (params.authHeader) {
    headers.Authorization = params.authHeader;
  }

  const rootUrl = `${params.registryBaseUrl}/v2/${params.repository}/manifests/${encodeURIComponent(params.digestOrTag)}`;
  const rootRes = await fetch(rootUrl, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!rootRes.ok) {
    throw new EcrPublishError(
      'REGISTRY_MANIFEST_NOT_FOUND',
      `Failed to fetch manifest ${params.repository}@${params.digestOrTag} (HTTP ${rootRes.status}).`,
    );
  }

  const rootDigest =
    rootRes.headers.get('docker-content-digest') ||
    (params.digestOrTag.startsWith('sha256:') ? params.digestOrTag : '');
  const rootText = await rootRes.text();
  const rootJson = JSON.parse(rootText) as OciManifestPayload;

  let targetManifest = rootJson;
  let platformDigest = rootDigest;
  let mediaType =
    rootJson.mediaType ||
    rootRes.headers.get('content-type') ||
    'application/vnd.oci.image.manifest.v1+json';

  if (Array.isArray(rootJson.manifests) && rootJson.manifests.length > 0) {
    const amd64Entry = rootJson.manifests.find(
      (m) =>
        m.platform?.os === 'linux' &&
        m.platform?.architecture === 'amd64' &&
        typeof m.digest === 'string',
    );
    if (!amd64Entry || !amd64Entry.digest) {
      throw new EcrPublishError(
        'INCOMPATIBLE_IMAGE_ARCHITECTURE',
        'Image index does not contain a linux/amd64 platform manifest compatible with EC2 x86_64.',
      );
    }

    const childUrl = `${params.registryBaseUrl}/v2/${params.repository}/manifests/${encodeURIComponent(amd64Entry.digest)}`;
    const childRes = await fetch(childUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!childRes.ok) {
      throw new EcrPublishError(
        'REGISTRY_CHILD_MANIFEST_MISSING',
        `Child linux/amd64 manifest ${amd64Entry.digest} could not be fetched (HTTP ${childRes.status}).`,
      );
    }
    const childHeaderDigest = childRes.headers.get('docker-content-digest');
    if (
      childHeaderDigest &&
      childHeaderDigest.toLowerCase() !== amd64Entry.digest.toLowerCase()
    ) {
      throw new EcrPublishError(
        'ARTIFACT_DIGEST_MISMATCH',
        `Child manifest digest mismatch (${childHeaderDigest} vs ${amd64Entry.digest}).`,
      );
    }
    platformDigest = childHeaderDigest || amd64Entry.digest;
    targetManifest = JSON.parse(await childRes.text()) as OciManifestPayload;
    mediaType =
      targetManifest.mediaType ||
      childRes.headers.get('content-type') ||
      mediaType;
  }

  const configDigest = targetManifest.config?.digest;
  if (!configDigest || !/^sha256:[0-9a-f]{64}$/.test(configDigest)) {
    throw new EcrPublishError(
      'INVALID_IMAGE_MANIFEST',
      'Image manifest is missing a valid config digest.',
    );
  }

  const cfgUrl = `${params.registryBaseUrl}/v2/${params.repository}/blobs/${encodeURIComponent(configDigest)}`;
  const cfgRes = await fetch(cfgUrl, {
    method: 'GET',
    headers: params.authHeader ? { Authorization: params.authHeader } : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (!cfgRes.ok) {
    throw new EcrPublishError(
      'IMAGE_CONFIG_BLOB_MISSING',
      `Failed to fetch image config blob ${configDigest} (HTTP ${cfgRes.status}).`,
    );
  }
  const cfg = (await cfgRes.json()) as OciImageConfig;
  if (cfg.os !== 'linux' || cfg.architecture !== 'amd64') {
    throw new EcrPublishError(
      'INCOMPATIBLE_IMAGE_ARCHITECTURE',
      `Built image target ${cfg.os || 'unknown'}/${cfg.architecture || 'unknown'} is incompatible with linux/amd64 EC2 hosts.`,
    );
  }

  const layerDigests = (targetManifest.layers ?? [])
    .map((l) => l.digest)
    .filter((d): d is string => typeof d === 'string' && d.length > 0);
  const sizeBytes =
    (targetManifest.config?.size ?? 0) +
    (targetManifest.layers ?? []).reduce((sum, l) => sum + (l.size ?? 0), 0);

  return {
    rootDigest,
    platformDigest,
    configDigest,
    layerDigests,
    architecture: cfg.architecture,
    os: cfg.os,
    mediaType,
    sizeBytes,
  };
}

export async function publishVerifiedArtifactToEcr(params: {
  config: AwsRuntimeWorkerConfig;
  runner: CommandRunner;
  session: VerifiedAwsRuntimeSession;
  sourceRepository: string;
  sourceDigest: string;
  commitSha: string;
  artifactId: string;
  ecrRepositoryName: string;
  ecrRepositoryUrl: string;
  secretsToRedact: string[];
}): Promise<PublishedEcrResult> {
  const { config, runner, session } = params;
  const destinationTag = `df-${params.commitSha.slice(0, 12).toLowerCase()}-${params.artifactId.slice(0, 8).toLowerCase()}`;
  const ecrRegistry = params.ecrRepositoryUrl.split('/')[0];

  // 1. Inspect source manifest & verify linux/amd64 before touching AWS ECR
  const sourceInfo = await fetchRegistryManifestAndVerifyPlatform({
    registryBaseUrl: config.registryUrl,
    repository: params.sourceRepository,
    digestOrTag: params.sourceDigest,
  });

  // 2. Acquire short-lived ECR authorization token
  const authRes = await runner.exec(
    config.awsBin,
    ['ecr', 'get-authorization-token', '--region', session.region, '--output', 'json'],
    { env: session.scopedAwsEnv, timeoutMs: 20_000 },
  );
  if (authRes.exitCode !== 0) {
    throw new EcrPublishError(
      'ECR_AUTH_FAILED',
      'Failed to obtain short-lived AWS ECR authorization token.',
    );
  }
  const authJson = JSON.parse(authRes.stdout) as {
    authorizationData?: Array<{ authorizationToken?: string; proxyEndpoint?: string }>;
  };
  const authToken = authJson.authorizationData?.[0]?.authorizationToken;
  if (!authToken) {
    throw new EcrPublishError(
      'ECR_AUTH_FAILED',
      'ECR authorization response did not include an authorizationToken.',
    );
  }
  params.secretsToRedact.push(authToken);
  const ecrAuthHeader = `Basic ${authToken}`;
  const ecrHttpsBase = `https://${ecrRegistry}`;

  // 3. Check if destination tag already exists in ECR (idempotent reuse vs tag conflict)
  const existingTagCheck = await runner.exec(
    config.awsBin,
    [
      'ecr',
      'describe-images',
      '--region',
      session.region,
      '--repository-name',
      params.ecrRepositoryName,
      '--image-ids',
      `imageTag=${destinationTag}`,
      '--output',
      'json',
    ],
    { env: session.scopedAwsEnv, timeoutMs: 15_000 },
  );

  let reusedExisting = false;
  if (existingTagCheck.exitCode === 0) {
    const desc = JSON.parse(existingTagCheck.stdout) as {
      imageDetails?: Array<{ imageDigest?: string }>;
    };
    const existingDigest = desc.imageDetails?.[0]?.imageDigest;
    if (existingDigest) {
      if (
        existingDigest.toLowerCase() !== sourceInfo.rootDigest.toLowerCase() &&
        existingDigest.toLowerCase() !== sourceInfo.platformDigest.toLowerCase()
      ) {
        throw new EcrPublishError(
          'ECR_TAG_CONFLICT',
          `ECR tag ${destinationTag} already exists with different digest (${existingDigest}) than expected (${sourceInfo.rootDigest}).`,
        );
      }
      reusedExisting = true;
    }
  }

  // 4. Copy image registry-to-registry using isolated temporary auth file (zero host docker.sock)
  if (!reusedExisting) {
    fs.mkdirSync(config.workDir, { recursive: true, mode: 0o700 });
    const authDir = fs.mkdtempSync(path.join(config.workDir, 'ecr-auth-'));
    const authFile = path.join(authDir, 'auth.json');
    try {
      fs.writeFileSync(
        authFile,
        JSON.stringify({ auths: { [ecrRegistry]: { auth: authToken } } }),
        { mode: 0o600 },
      );

      const srcHost = config.registryUrl.replace(/^https?:\/\//i, '');
      const copyRes = await runner.exec(
        config.skopeoBin,
        [
          'copy',
          '--all',
          '--preserve-digests',
          '--src-tls-verify=false',
          '--authfile',
          authFile,
          `docker://${srcHost}/${params.sourceRepository}@${params.sourceDigest}`,
          `docker://${params.ecrRepositoryUrl}:${destinationTag}`,
        ],
        {
          env: { XDG_RUNTIME_DIR: authDir },
          timeoutMs: 180_000,
        },
      );

      if (copyRes.exitCode !== 0) {
        throw new EcrPublishError(
          'ECR_COPY_FAILED',
          `Registry-to-registry image copy to ECR failed (${copyRes.stderr.slice(0, 300) || copyRes.stdout.slice(0, 300)}).`,
        );
      }
    } finally {
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  }

  // 5. Independently verify destination manifest, platform, config & layer digests in ECR
  const destInfo = await fetchRegistryManifestAndVerifyPlatform({
    registryBaseUrl: ecrHttpsBase,
    repository: params.ecrRepositoryName,
    digestOrTag: destinationTag,
    authHeader: ecrAuthHeader,
  });

  if (
    destInfo.configDigest !== sourceInfo.configDigest ||
    destInfo.layerDigests.length !== sourceInfo.layerDigests.length ||
    destInfo.layerDigests.some((d, i) => d !== sourceInfo.layerDigests[i])
  ) {
    throw new EcrPublishError(
      'ARTIFACT_DIGEST_MISMATCH',
      'Published ECR image config or layer digests do not match the scanned source artifact.',
    );
  }

  if (
    destInfo.rootDigest.toLowerCase() !== sourceInfo.rootDigest.toLowerCase() &&
    destInfo.platformDigest.toLowerCase() !== sourceInfo.platformDigest.toLowerCase()
  ) {
    throw new EcrPublishError(
      'ARTIFACT_DIGEST_MISMATCH',
      `Published ECR manifest digest (${destInfo.rootDigest}) does not match scanned artifact (${sourceInfo.rootDigest}).`,
    );
  }

  return {
    ecrRegistry,
    ecrRepositoryName: params.ecrRepositoryName,
    ecrRepositoryUrl: params.ecrRepositoryUrl,
    destinationTag,
    destinationDigest: destInfo.rootDigest,
    destinationImageRef: `${params.ecrRepositoryUrl}@${destInfo.rootDigest}`,
    sourcePlatformDigest: sourceInfo.platformDigest,
    configDigest: destInfo.configDigest,
    architecture: destInfo.architecture,
    os: destInfo.os,
    mediaType: destInfo.mediaType,
    sizeBytes: Math.max(sourceInfo.sizeBytes, destInfo.sizeBytes),
    reusedExisting,
  };
}
