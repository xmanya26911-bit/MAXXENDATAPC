import crypto from 'crypto';
import fs from 'fs';

export const MXD_MAGIC = Buffer.from('MXD1', 'ascii');
export const MXD_IV_BYTES = 12;
export const MXD_TAG_BYTES = 16;
export const PBKDF2_ITERATIONS = 310_000;
export const KEY_LENGTH_BYTES = 32;
export const SALT_LENGTH_BYTES = 16;
export const DEFAULT_SALT_HEX = '4d415858454e444154415f56315f5341';
export const KEY_VERIFIER_LABEL = 'MAXXENDATA_KEY_VERIFIER_V1';

export function generateSaltHex(): string {
  return crypto.randomBytes(SALT_LENGTH_BYTES).toString('hex');
}

export function normalizeSaltHex(saltHex: string): string {
  const clean = saltHex.trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(clean)) {
    throw new Error('Invalid saltHex: expected 32 lowercase hex characters (16 bytes).');
  }
  return clean;
}

/**
 * Matches Android VaultCrypto.kt:
 * PBKDF2-HMAC-SHA256, 310,000 iterations, 256-bit (32-byte) key, 16-byte hex-encoded salt.
 */
export function deriveMasterKey(
  passphrase: string,
  saltHex: string,
  iterations: number = PBKDF2_ITERATIONS
): Buffer {
  if (!passphrase || passphrase.length < 4) {
    throw new Error('Passphrase must be at least 4 characters long.');
  }
  const normalizedHex = normalizeSaltHex(saltHex);
  const saltBytes = Buffer.from(normalizedHex, 'hex');
  return crypto.pbkdf2Sync(passphrase, saltBytes, iterations, KEY_LENGTH_BYTES, 'sha256');
}

/**
 * Matches Android VaultCrypto.kt:
 * HMAC-SHA256(masterKey, "MAXXENDATA_KEY_VERIFIER_V1") as lowercase hex.
 */
export function createKeyVerifierHex(masterKey: Buffer): string {
  return crypto
    .createHmac('sha256', masterKey)
    .update(KEY_VERIFIER_LABEL, 'utf8')
    .digest('hex');
}

export function verifyMasterKeyHex(masterKey: Buffer, expectedVerifierHex: string): boolean {
  const actual = Buffer.from(createKeyVerifierHex(masterKey), 'hex');
  const expected = Buffer.from(expectedVerifierHex.trim().toLowerCase(), 'hex');
  if (actual.length === 0 || actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * Exact MXD1 layout:
 * [4-byte ASCII "MXD1"][12-byte random IV][16-byte GCM auth tag][ciphertext]
 */
export function encryptMxdBuffer(plaintext: Buffer, masterKey: Buffer): Buffer {
  const iv = crypto.randomBytes(MXD_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([MXD_MAGIC, iv, authTag, ciphertext]);
}

/**
 * Decrypts MXD1 layout: [4-byte "MXD1"][12-byte IV][16-byte GCM auth tag][ciphertext].
 */
export function decryptMxdBuffer(encrypted: Buffer, masterKey: Buffer): Buffer {
  const minLength = MXD_MAGIC.length + MXD_IV_BYTES + MXD_TAG_BYTES;
  if (encrypted.length < minLength) {
    throw new Error('Encrypted .mxd payload is truncated or corrupted.');
  }

  const header = encrypted.subarray(0, MXD_MAGIC.length);
  if (!header.equals(MXD_MAGIC)) {
    throw new Error('Invalid .mxd magic header (expected MXD1).');
  }

  const iv = encrypted.subarray(MXD_MAGIC.length, MXD_MAGIC.length + MXD_IV_BYTES);
  const tag = encrypted.subarray(
    MXD_MAGIC.length + MXD_IV_BYTES,
    MXD_MAGIC.length + MXD_IV_BYTES + MXD_TAG_BYTES
  );
  const ciphertext = encrypted.subarray(MXD_MAGIC.length + MXD_IV_BYTES + MXD_TAG_BYTES);

  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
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
