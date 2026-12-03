import crypto from 'crypto';
import fs from 'fs';

export const MXD_MAGIC = Buffer.from('MXD1', 'ascii');
export const MXD_IV_BYTES = 12;
export const MXD_TAG_BYTES = 16;
export const KDF_ITERATIONS = 600_000;
export const KEY_LENGTH_BYTES = 32;
export const SALT_LENGTH_BYTES = 16;

export function generateSaltBase64(): string {
  return crypto.randomBytes(SALT_LENGTH_BYTES).toString('base64');
}

export function deriveMasterKey(
  passphrase: string,
  saltBase64: string,
  iterations: number = KDF_ITERATIONS
): Buffer {
  if (!passphrase || passphrase.length < 4) {
    throw new Error('Passphrase must be at least 4 characters long.');
  }
  const salt = Buffer.from(saltBase64, 'base64');
  if (salt.length < 8) {
    throw new Error('Invalid KDF salt.');
  }
  return crypto.pbkdf2Sync(passphrase, salt, iterations, KEY_LENGTH_BYTES, 'sha256');
}

export function createKeyVerifier(masterKey: Buffer): string {
  return crypto
    .createHmac('sha256', masterKey)
    .update('MAXXENDATA-KEY-VERIFIER-V1')
    .digest('base64');
}

export function verifyMasterKey(masterKey: Buffer, expectedVerifierBase64: string): boolean {
  const actual = Buffer.from(createKeyVerifier(masterKey), 'base64');
  const expected = Buffer.from(expectedVerifierBase64, 'base64');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * Encrypts plaintext into:
 * [4-byte "MXD1"][12-byte IV][16-byte auth tag][ciphertext]
 */
export function encryptMxdBuffer(plaintext: Buffer, masterKey: Buffer): Buffer {
  const iv = crypto.randomBytes(MXD_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([MXD_MAGIC, iv, authTag, ciphertext]);
}

export type MxdLayout = 'primary' | 'android-tag-end';

/**
 * Decrypts .mxd buffers supporting BOTH:
 * 1. Primary layout: [4-byte "MXD1"][12-byte IV][16-byte tag][ciphertext]
 * 2. Java/Kotlin AES/GCM/NoPadding layout: [4-byte "MXD1"][12-byte IV][ciphertext][16-byte tag]
 */
export function decryptMxdBuffer(
  encrypted: Buffer,
  masterKey: Buffer
): { plaintext: Buffer; layout: MxdLayout } {
  const minLength = MXD_MAGIC.length + MXD_IV_BYTES + MXD_TAG_BYTES;
  if (encrypted.length < minLength) {
    throw new Error('Encrypted .mxd payload is truncated or corrupted.');
  }

  const header = encrypted.subarray(0, MXD_MAGIC.length);
  if (!header.equals(MXD_MAGIC)) {
    throw new Error('Invalid .mxd file magic header (expected MXD1).');
  }

  const iv = encrypted.subarray(MXD_MAGIC.length, MXD_MAGIC.length + MXD_IV_BYTES);
  const body = encrypted.subarray(MXD_MAGIC.length + MXD_IV_BYTES);

  // Attempt 1: Primary layout [IV][tag][ciphertext]
  try {
    const tag = body.subarray(0, MXD_TAG_BYTES);
    const ciphertext = body.subarray(MXD_TAG_BYTES);
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { plaintext, layout: 'primary' };
  } catch {
    // Fall through to alternate Java/Kotlin tag-at-end layout
  }

  // Attempt 2: Java/Kotlin AES/GCM/NoPadding [IV][ciphertext][tag]
  try {
    const ciphertext = body.subarray(0, body.length - MXD_TAG_BYTES);
    const tag = body.subarray(body.length - MXD_TAG_BYTES);
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { plaintext, layout: 'android-tag-end' };
  } catch {
    throw new Error('AES-256-GCM authentication failed for both MXD1 layouts.');
  }
}

export function computeDedupIdBuffer(masterKey: Buffer, plaintext: Buffer): string {
  return crypto.createHmac('sha256', masterKey).update(plaintext).digest('hex');
}

export async function computeDedupIdStream(
  masterKey: Buffer,
  filePath: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const hmac = crypto.createHmac('sha256', masterKey);
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    stream.on('data', (chunk) => hmac.update(chunk));
    stream.on('end', () => resolve(hmac.digest('hex')));
    stream.on('error', reject);
  });
}

export function computeSha256Buffer(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export async function computeSha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}
