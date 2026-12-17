import * as crypto from 'node:crypto';

const ENVELOPE_PREFIX = 'v1';

export function decryptSecretEnvelope(
  payload: string,
  aadContext: string,
  encryptionKey: Buffer,
): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
    throw new Error('Unsupported encrypted payload format.');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
  decipher.setAAD(Buffer.from(aadContext, 'utf8'));
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function verifyEncryptedSecretEnvelope(
  payload: string,
  aadContext: string,
  encryptionKey: Buffer,
): void {
  decryptSecretEnvelope(payload, aadContext, encryptionKey);
}
