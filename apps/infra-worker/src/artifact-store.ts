import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export class PlanArtifactError extends Error {
  constructor(
    readonly code: 'PLAN_ARTIFACT_MISSING' | 'PLAN_ARTIFACT_TAMPERED' | 'ENCRYPTION_KEY_MISSING',
    message: string,
  ) {
    super(message);
    this.name = 'PlanArtifactError';
  }
}

export interface StoredPlanArtifactMeta {
  relativePath: string;
  planSha256: string;
  artifactHmacSha256: string;
  sizeBytes: number;
}

export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Non-POSIX filesystems (e.g. Windows dev tests) may ignore chmod
  }
}

export function saveEncryptedPlanArtifact(params: {
  artifactsRoot: string;
  encryptionKey: Buffer | null;
  environmentId: string;
  planId: string;
  rawPlanBytes: Buffer;
}): StoredPlanArtifactMeta {
  if (!params.encryptionKey || params.encryptionKey.length !== 32) {
    throw new PlanArtifactError(
      'ENCRYPTION_KEY_MISSING',
      'A 32-byte APP_ENCRYPTION_KEY is required to encrypt Terraform plan artifacts.',
    );
  }

  ensurePrivateDir(params.artifactsRoot);
  const envDir = path.join(params.artifactsRoot, params.environmentId);
  ensurePrivateDir(envDir);

  const relativePath = path.posix.join(params.environmentId, `${params.planId}.tfplan.enc`);
  const fullPath = path.join(params.artifactsRoot, relativePath);
  const planSha256 = crypto.createHash('sha256').update(params.rawPlanBytes).digest('hex');

  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(
    `${params.environmentId}:${params.planId}:${planSha256}`,
    'utf8',
  );
  const cipher = crypto.createCipheriv('aes-256-gcm', params.encryptionKey, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(params.rawPlanBytes), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Envelope: [12-byte IV][16-byte GCM tag][ciphertext]
  const envelope = Buffer.concat([iv, authTag, ciphertext]);
  const hmacKey = crypto.createHmac('sha256', params.encryptionKey).update('infra-plan-hmac').digest();
  const artifactHmacSha256 = crypto.createHmac('sha256', hmacKey).update(envelope).digest('hex');

  fs.writeFileSync(fullPath, envelope, { mode: 0o600 });
  try {
    fs.chmodSync(fullPath, 0o600);
  } catch {
    // Ignore on Windows host tests
  }

  return {
    relativePath,
    planSha256,
    artifactHmacSha256,
    sizeBytes: params.rawPlanBytes.length,
  };
}

export function loadVerifiedPlanArtifact(params: {
  artifactsRoot: string;
  encryptionKey: Buffer | null;
  environmentId: string;
  planId: string;
  relativePath: string;
  expectedPlanSha256: string;
  expectedHmacSha256: string;
}): Buffer {
  if (!params.encryptionKey || params.encryptionKey.length !== 32) {
    throw new PlanArtifactError(
      'ENCRYPTION_KEY_MISSING',
      'A 32-byte APP_ENCRYPTION_KEY is required to decrypt Terraform plan artifacts.',
    );
  }

  const normalizedRel = params.relativePath.replace(/\\/g, '/');
  const fullPath = path.resolve(params.artifactsRoot, normalizedRel);
  const rootResolved = path.resolve(params.artifactsRoot);
  if (!fullPath.startsWith(rootResolved + path.sep)) {
    throw new PlanArtifactError(
      'PLAN_ARTIFACT_TAMPERED',
      'Artifact path escapes the private artifact root.',
    );
  }

  if (!fs.existsSync(fullPath)) {
    throw new PlanArtifactError(
      'PLAN_ARTIFACT_MISSING',
      'Encrypted Terraform plan artifact could not be found. Generate and approve a fresh plan.',
    );
  }

  const envelope = fs.readFileSync(fullPath);
  if (envelope.length < 29) {
    throw new PlanArtifactError('PLAN_ARTIFACT_TAMPERED', 'Encrypted plan artifact is truncated.');
  }

  const hmacKey = crypto.createHmac('sha256', params.encryptionKey).update('infra-plan-hmac').digest();
  const actualHmac = crypto.createHmac('sha256', hmacKey).update(envelope).digest('hex');
  if (
    actualHmac.length !== params.expectedHmacSha256.length ||
    !crypto.timingSafeEqual(Buffer.from(actualHmac, 'hex'), Buffer.from(params.expectedHmacSha256, 'hex'))
  ) {
    throw new PlanArtifactError(
      'PLAN_ARTIFACT_TAMPERED',
      'Encrypted plan artifact integrity check (HMAC) failed.',
    );
  }

  const iv = envelope.subarray(0, 12);
  const authTag = envelope.subarray(12, 28);
  const ciphertext = envelope.subarray(28);
  const aad = Buffer.from(
    `${params.environmentId}:${params.planId}:${params.expectedPlanSha256}`,
    'utf8',
  );

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', params.encryptionKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const actualSha = crypto.createHash('sha256').update(plaintext).digest('hex');
    if (actualSha !== params.expectedPlanSha256) {
      throw new PlanArtifactError(
        'PLAN_ARTIFACT_TAMPERED',
        'Decrypted Terraform plan SHA-256 mismatch.',
      );
    }
    return plaintext;
  } catch (err) {
    if (err instanceof PlanArtifactError) throw err;
    throw new PlanArtifactError(
      'PLAN_ARTIFACT_TAMPERED',
      'Plan artifact decryption/authentication failed.',
    );
  }
}
