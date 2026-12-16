import * as crypto from 'node:crypto';
import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { loadAppConfig } from '../config/app-config';

const ENVELOPE_PREFIX = 'v1';

@Injectable()
export class CryptoService {
  private getEncryptionKey(): Buffer {
    const config = loadAppConfig();
    if (!config.encryptionKey) {
      throw new InternalServerErrorException({
        code: 'ENCRYPTION_NOT_CONFIGURED',
        message: 'Server-side encryption key is not configured.',
      });
    }
    return config.encryptionKey;
  }

  encrypt(plaintext: string, aadContext: string): string {
    const key = this.getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(aadContext, 'utf8'));
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return [
      ENVELOPE_PREFIX,
      iv.toString('base64'),
      tag.toString('base64'),
      encrypted.toString('base64'),
    ].join(':');
  }

  decrypt(payload: string, aadContext: string): string {
    const key = this.getEncryptionKey();
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
      throw new Error('Unsupported encrypted payload format.');
    }
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(aadContext, 'utf8'));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  hmacDigest(rawValue: string): string {
    const config = loadAppConfig();
    return crypto
      .createHmac('sha256', config.sessionSecret)
      .update(rawValue)
      .digest('hex');
  }

  generateRandomToken(byteLength = 32): string {
    return crypto.randomBytes(byteLength).toString('base64url');
  }

  computePkceChallenge(verifier: string): string {
    return crypto.createHash('sha256').update(verifier).digest('base64url');
  }
}
