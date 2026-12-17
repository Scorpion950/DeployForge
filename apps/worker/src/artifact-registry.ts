export interface VerifiedArtifactManifest {
  imageDigest: string;
  configDigest: string | null;
  sizeBytes: number;
  mediaType: string;
}

export interface ArtifactRegistry {
  verifyManifestAndGetSize(params: {
    imageRepository: string;
    imageDigest: string;
  }): Promise<VerifiedArtifactManifest>;

  checkHealth(): Promise<boolean>;
}

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
].join(', ');

export class LocalOciRegistryClient implements ArtifactRegistry {
  constructor(private readonly registryBaseUrl: string) {}

  async checkHealth(): Promise<boolean> {
    try {
      const res = await fetch(`${this.registryBaseUrl}/v2/`, {
        signal: AbortSignal.timeout(2500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async verifyManifestAndGetSize(params: {
    imageRepository: string;
    imageDigest: string;
  }): Promise<VerifiedArtifactManifest> {
    const manifestUrl = `${this.registryBaseUrl}/v2/${params.imageRepository}/manifests/${encodeURIComponent(params.imageDigest)}`;
    const res = await fetch(manifestUrl, {
      method: 'GET',
      headers: { Accept: MANIFEST_ACCEPT },
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      throw new Error(
        `Registry manifest verification failed for ${params.imageRepository}@${params.imageDigest} (HTTP ${res.status}).`,
      );
    }

    const headerDigest = res.headers.get('docker-content-digest');
    if (
      headerDigest &&
      headerDigest.toLowerCase() !== params.imageDigest.toLowerCase()
    ) {
      throw new Error(
        `Registry returned digest ${headerDigest} instead of expected ${params.imageDigest}.`,
      );
    }

    const bodyText = await res.text();
    const manifest = JSON.parse(bodyText) as {
      mediaType?: string;
      config?: { digest?: string; size?: number };
      layers?: Array<{ size?: number }>;
      manifests?: Array<{ digest?: string; size?: number }>;
    };

    let sizeBytes = Buffer.byteLength(bodyText, 'utf8');
    if (manifest.config && typeof manifest.config.size === 'number') {
      sizeBytes += manifest.config.size;
    }
    if (Array.isArray(manifest.layers)) {
      for (const layer of manifest.layers) {
        if (typeof layer.size === 'number') {
          sizeBytes += layer.size;
        }
      }
    }
    if (Array.isArray(manifest.manifests)) {
      for (const child of manifest.manifests) {
        if (typeof child.size === 'number') {
          sizeBytes += child.size;
        }
      }
    }

    return {
      imageDigest: headerDigest || params.imageDigest,
      configDigest:
        manifest.config && typeof manifest.config.digest === 'string'
          ? manifest.config.digest
          : null,
      sizeBytes,
      mediaType: manifest.mediaType || res.headers.get('content-type') || 'application/vnd.oci.image.manifest.v1+json',
    };
  }
}
