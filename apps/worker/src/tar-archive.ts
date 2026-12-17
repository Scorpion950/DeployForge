import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { PreflightError } from './github-preflight.client';

export interface SanitizedArchiveEntry {
  path: string;
  type: 'file' | 'dir';
  mode: number;
  content: Buffer;
}

function readTarString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nullIdx = slice.indexOf(0);
  return slice.subarray(0, nullIdx === -1 ? len : nullIdx).toString('utf8');
}

function readTarOctal(buf: Buffer, start: number, len: number): number {
  const raw = readTarString(buf, start, len).trim();
  if (!raw) {
    return 0;
  }
  return Number.parseInt(raw, 8);
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  const text = data.toString('utf8');
  while (offset < text.length) {
    const spaceIdx = text.indexOf(' ', offset);
    if (spaceIdx === -1) break;
    const len = Number.parseInt(text.slice(offset, spaceIdx), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(spaceIdx + 1, offset + len);
    const eqIdx = record.indexOf('=');
    if (eqIdx !== -1) {
      const key = record.slice(0, eqIdx);
      const val = record.slice(eqIdx + 1).replace(/\n$/, '');
      result[key] = val;
    }
    offset += len;
  }
  return result;
}

function isExcludedSensitivePath(relPath: string): boolean {
  const segments = relPath.split('/');
  if (segments.some((s) => s === '.git' || s === 'node_modules')) {
    return true;
  }
  const base = segments[segments.length - 1] || '';
  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) {
    return true;
  }
  if (base.endsWith('.pem') || base.endsWith('.key') || base === 'id_rsa' || base === 'id_ed25519') {
    return true;
  }
  return false;
}

function validateSafeArchivePath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new PreflightError(
      'ARCHIVE_PATH_UNSAFE',
      'Source archive contains an unsafe file path.',
      false,
    );
  }
  const trimmed = rawPath.replace(/^\.\//, '').replace(/\/+$/, '');
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
    throw new PreflightError(
      'ARCHIVE_PATH_ABSOLUTE',
      'Source archive contains an absolute path entry.',
      false,
    );
  }
  const segments = trimmed.split('/').filter((s) => s.length > 0);
  if (segments.some((s) => s === '.' || s === '..')) {
    throw new PreflightError(
      'ARCHIVE_PATH_TRAVERSAL',
      'Source archive contains a path traversal entry ("..").',
      false,
    );
  }
  return segments.join('/');
}

function validateSafeSymlinkTarget(entryPath: string, linkTarget: string): void {
  if (!linkTarget || linkTarget.includes('\0') || linkTarget.startsWith('/') || /^[A-Za-z]:/.test(linkTarget)) {
    throw new PreflightError(
      'ARCHIVE_SYMLINK_ESCAPE',
      `Source archive symlink "${entryPath}" points to an unsafe absolute target.`,
      false,
    );
  }
  const parentDir = path.posix.dirname(entryPath);
  const resolved = path.posix.normalize(
    parentDir === '.' ? linkTarget : `${parentDir}/${linkTarget}`,
  );
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
    throw new PreflightError(
      'ARCHIVE_SYMLINK_ESCAPE',
      `Source archive symlink "${entryPath}" escapes repository root.`,
      false,
    );
  }
}

export function sanitizeTarballBuffer(
  tarGzBuffer: Buffer,
  options: { maxExtractedBytes: number; stripTopLevelDir?: boolean },
): SanitizedArchiveEntry[] {
  let tarBuffer: Buffer;
  try {
    tarBuffer = zlib.gunzipSync(tarGzBuffer, {
      maxOutputLength: options.maxExtractedBytes,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'invalid gzip';
    if (msg.toLowerCase().includes('buffer length')) {
      throw new PreflightError(
        'SOURCE_SIZE_LIMIT_EXCEEDED',
        `Uncompressed repository source exceeds maximum allowed size (${options.maxExtractedBytes} bytes).`,
        false,
      );
    }
    throw new PreflightError(
      'SOURCE_ARCHIVE_CORRUPT',
      'Retrieved GitHub source archive could not be decompressed.',
      false,
    );
  }

  const stripTopLevel = options.stripTopLevelDir ?? true;
  const entries: SanitizedArchiveEntry[] = [];
  let offset = 0;
  let paxNext: Record<string, string> = {};
  let gnuLongName: string | null = null;
  let gnuLongLink: string | null = null;
  let topDirPrefix: string | null = null;
  let totalFileBytes = 0;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;

    // Two zero blocks denote EOF
    if (header.every((b) => b === 0)) {
      break;
    }

    const namePart = readTarString(header, 0, 100);
    const prefixPart = readTarString(header, 345, 155);
    const typeFlag = readTarString(header, 156, 1) || '0';
    const mode = readTarOctal(header, 100, 8) || 0o644;
    const rawSize = readTarOctal(header, 124, 12);
    const rawLink = readTarString(header, 157, 100);

    const size = paxNext.size ? Number.parseInt(paxNext.size, 10) : rawSize;
    const dataBlocks = Math.ceil(size / 512) * 512;
    if (offset + dataBlocks > tarBuffer.length) {
      throw new PreflightError(
        'SOURCE_ARCHIVE_CORRUPT',
        'Source archive is truncated.',
        false,
      );
    }
    const body = tarBuffer.subarray(offset, offset + size);
    offset += dataBlocks;

    if (typeFlag === 'x') {
      paxNext = { ...paxNext, ...parsePaxRecords(body) };
      continue;
    }
    if (typeFlag === 'g') {
      // Global PAX header (e.g. GitHub's pax_global_header commit comment)
      continue;
    }
    if (typeFlag === 'L') {
      gnuLongName = body.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeFlag === 'K') {
      gnuLongLink = body.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const fullName =
      paxNext.path ??
      gnuLongName ??
      (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    const linkName = paxNext.linkpath ?? gnuLongLink ?? rawLink;

    paxNext = {};
    gnuLongName = null;
    gnuLongLink = null;

    if (!fullName || fullName === '.' || fullName === './') {
      continue;
    }

    const safeFull = validateSafeArchivePath(fullName);
    if (!safeFull) {
      continue;
    }

    let relativePath = safeFull;
    if (stripTopLevel) {
      const firstSlash = safeFull.indexOf('/');
      if (firstSlash === -1) {
        if (topDirPrefix === null) {
          topDirPrefix = safeFull;
        }
        continue;
      }
      const prefix = safeFull.slice(0, firstSlash);
      if (topDirPrefix === null) {
        topDirPrefix = prefix;
      }
      if (prefix !== topDirPrefix) {
        throw new PreflightError(
          'SOURCE_ARCHIVE_INVALID_LAYOUT',
          'Source archive contains entries outside the single revision root directory.',
          false,
        );
      }
      relativePath = safeFull.slice(firstSlash + 1);
    }

    if (!relativePath) {
      continue;
    }

    if (isExcludedSensitivePath(relativePath)) {
      continue;
    }

    if (typeFlag === '2' || typeFlag === '1') {
      // Validate symlinks/hardlinks strictly; never allow escaping repository root.
      validateSafeSymlinkTarget(relativePath, linkName);
      // Skip symlinks in sanitized build context for defense-in-depth unless needed
      throw new PreflightError(
        'ARCHIVE_SYMLINK_DISALLOWED',
        `Source archive contains a link entry ("${relativePath}") which is disallowed in isolated build contexts.`,
        false,
      );
    }

    if (typeFlag === '5') {
      entries.push({
        path: relativePath,
        type: 'dir',
        mode: mode || 0o755,
        content: Buffer.alloc(0),
      });
      continue;
    }

    if (typeFlag === '0' || typeFlag === '\0') {
      totalFileBytes += body.length;
      if (totalFileBytes > options.maxExtractedBytes) {
        throw new PreflightError(
          'SOURCE_SIZE_LIMIT_EXCEEDED',
          `Sanitized build context exceeds maximum allowed size (${options.maxExtractedBytes} bytes).`,
          false,
        );
      }
      entries.push({
        path: relativePath,
        type: 'file',
        mode: mode & 0o777 ? mode & 0o777 : 0o644,
        content: Buffer.from(body),
      });
      continue;
    }

    throw new PreflightError(
      'ARCHIVE_UNSUPPORTED_ENTRY',
      `Source archive contains unsupported special entry "${relativePath}" (type=${typeFlag}).`,
      false,
    );
  }

  return entries;
}

function writeTarOctal(buf: Buffer, start: number, len: number, value: number): void {
  const str = value.toString(8).padStart(len - 1, '0') + '\0';
  buf.write(str.slice(0, len), start, 'ascii');
}

function buildPaxHeaderBlock(entryPath: string): Buffer[] {
  const pathUtf8 = Buffer.from(entryPath, 'utf8');
  // Record format: "<len> path=<path>\n"
  let recordLen = 0;
  let candidate = '';
  for (let pass = 0; pass < 3; pass += 1) {
    const approxLen = recordLen || pathUtf8.length + 10;
    candidate = `${approxLen} path=${entryPath}\n`;
    const byteLen = Buffer.byteLength(candidate, 'utf8');
    if (byteLen === recordLen) break;
    recordLen = byteLen;
    candidate = `${recordLen} path=${entryPath}\n`;
    recordLen = Buffer.byteLength(candidate, 'utf8');
  }
  const paxData = Buffer.from(candidate, 'utf8');
  const header = Buffer.alloc(512, 0);
  header.write('PaxHeader/entry', 0, 'utf8');
  writeTarOctal(header, 100, 8, 0o644);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, paxData.length);
  writeTarOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header.write('x', 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  writeTarOctal(header, 148, 8, sum);

  const paddedSize = Math.ceil(paxData.length / 512) * 512;
  const paxPayload = Buffer.alloc(paddedSize, 0);
  paxData.copy(paxPayload, 0);
  return [header, paxPayload];
}

export function createTarGzBuffer(
  entries: Array<{ path: string; mode?: number; content: Buffer }>,
): Buffer {
  const blocks: Buffer[] = [];
  const nowSec = Math.floor(Date.now() / 1000);

  for (const entry of entries) {
    const entryPath = entry.path.replace(/^\/+/, '');
    const pathBytes = Buffer.byteLength(entryPath, 'utf8');
    if (pathBytes > 100) {
      blocks.push(...buildPaxHeaderBlock(entryPath));
    }

    const header = Buffer.alloc(512, 0);
    header.write(entryPath.slice(0, 100), 0, 'utf8');
    writeTarOctal(header, 100, 8, entry.mode ?? 0o644);
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, entry.content.length);
    writeTarOctal(header, 136, 12, nowSec);
    header.fill(0x20, 148, 156);
    header.write('0', 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    writeTarOctal(header, 148, 8, sum);
    blocks.push(header);

    if (entry.content.length > 0) {
      const paddedSize = Math.ceil(entry.content.length / 512) * 512;
      const dataBlock = Buffer.alloc(paddedSize, 0);
      entry.content.copy(dataBlock, 0);
      blocks.push(dataBlock);
    }
  }

  // Two 512-byte zero blocks for EOF
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}
