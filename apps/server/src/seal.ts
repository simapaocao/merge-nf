import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function safeEqualSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Loads an existing 32-byte sealing key (strictly checking regular file / 0600 on Unix)
 * or creates a new one atomically with mode 0600. `:memory:` generates an ephemeral key for tests.
 */
export function loadOrCreateSealKey(keyPath: string): Buffer {
  if (keyPath === ':memory:') return randomBytes(32);
  if (existsSync(keyPath)) {
    return readSealKeyReadonly(keyPath);
  }
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const fd = openSync(keyPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, key);
  } finally {
    closeSync(fd);
  }
  if (process.platform !== 'win32') {
    try { chmodSync(keyPath, 0o600); } catch { /* ignore */ }
  }
  return key;
}

export function readSealKeyReadonly(keyPath: string): Buffer {
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
  const fd = openSync(keyPath, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('seal.key must be a regular file');
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new Error('seal.key permissions must be 0600 on Unix');
    }
    const buf = readFileSync(fd);
    if (buf.length !== 32) throw new Error('seal.key must be exactly 32 bytes');
    return Buffer.from(buf);
  } finally {
    closeSync(fd);
  }
}

export function liveCredentialAad(instanceId: string, browserOrigin: string): string {
  return `nf-live-v1:${instanceId}:${browserOrigin.toLowerCase()}`;
}

export function fileRecoveryAad(recoveryId: string, instanceId: string, canonicalPath: string): string {
  return `nf-recovery-v1:${recoveryId}:${instanceId}:${canonicalPath}`;
}

export function sealSecret(key: Buffer, aad: string, plaintext: string): string {
  if (key.length !== 32) throw new Error('Seal key must be 32 bytes');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'v1.' + Buffer.concat([iv, tag, ct]).toString('base64url');
}

export function unsealSecret(key: Buffer, aad: string, sealed: string): string | null {
  if (key.length !== 32 || !sealed.startsWith('v1.')) return null;
  try {
    const buf = Buffer.from(sealed.slice(3), 'base64url');
    if (buf.length < 29) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Compatible reader for legacy dot-mcp AES-256-GCM records (AAD = `nf-binding:<key>`). */
export function unsealLegacyDotBinding(oldKey: Buffer, instanceKey: string, sealed: string): string | null {
  return unsealSecret(oldKey, `nf-binding:${instanceKey.trim().toLowerCase()}`, sealed);
}

export function deriveSubkey(sealKey: Buffer, purpose: string): Buffer {
  return createHmac('sha256', sealKey).update(purpose, 'utf8').digest();
}

export interface ConfirmTokenPayload {
  kind: 'file_delete';
  instanceId: string;
  narratorId: string;
  canonicalPath: string;
  sha256: string;
  sizeBytes: number;
  isDir: boolean;
  recoverable: boolean;
  exp: number;
}

export function signConfirmToken(sealKey: Buffer, payload: ConfirmTokenPayload): string {
  const key = deriveSubkey(sealKey, 'nf-mcp-confirm-token-v1');
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', key).update(encoded, 'utf8').digest('base64url');
  return `ct1.${encoded}.${sig}`;
}

export function verifyConfirmToken(
  sealKey: Buffer,
  token: string,
  expected: { instanceId: string; narratorId: string; canonicalPath: string; kind: 'file_delete' },
  now = Date.now(),
): { ok: true; payload: ConfirmTokenPayload } | { ok: false; reason: 'invalid' | 'expired' | 'mismatch' } {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'ct1' || !parts[1] || !parts[2]) return { ok: false, reason: 'invalid' };
  const key = deriveSubkey(sealKey, 'nf-mcp-confirm-token-v1');
  const expectedSig = createHmac('sha256', key).update(parts[1], 'utf8').digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(parts[2], 'base64url');
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    return { ok: false, reason: 'invalid' };
  }
  let parsed: ConfirmTokenPayload;
  try {
    parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as ConfirmTokenPayload;
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!parsed || typeof parsed.exp !== 'number' || now > parsed.exp) return { ok: false, reason: 'expired' };
  if (
    parsed.kind !== expected.kind ||
    parsed.instanceId !== expected.instanceId ||
    parsed.narratorId !== expected.narratorId ||
    parsed.canonicalPath !== expected.canonicalPath
  ) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true, payload: parsed };
}
