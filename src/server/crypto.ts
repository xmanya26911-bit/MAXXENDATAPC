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

export interface SniffedMediaInfo {
  mimeType: string;
  ext: string;
  isVideo: boolean;
}

/**
 * Identifies photo/video container format from decrypted magic bytes so blobs
 * discovered in Hugging Face Storage Buckets without a manifest get valid types.
 */
export function sniffMediaHeader(headerBytes: Buffer): SniffedMediaInfo {
  if (headerBytes.length >= 3 && headerBytes[0] === 0xff && headerBytes[1] === 0xd8 && headerBytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg', isVideo: false };
  }
  if (
    headerBytes.length >= 8 &&
    headerBytes[0] === 0x89 &&
    headerBytes[1] === 0x50 &&
    headerBytes[2] === 0x4e &&
    headerBytes[3] === 0x47
  ) {
    return { mimeType: 'image/png', ext: 'png', isVideo: false };
  }
  if (
    headerBytes.length >= 6 &&
    (headerBytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      headerBytes.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return { mimeType: 'image/gif', ext: 'gif', isVideo: false };
  }
  if (
    headerBytes.length >= 12 &&
    headerBytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    headerBytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp', isVideo: false };
  }
  if (headerBytes.length >= 12 && headerBytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brandWindow = headerBytes.subarray(8, Math.min(headerBytes.length, 32)).toString('ascii');
    if (/(heic|heix|hevc|hevx|mif1|msf1)/i.test(brandWindow)) {
      return { mimeType: 'image/heic', ext: 'heic', isVideo: false };
    }
    if (/avif/i.test(brandWindow)) {
      return { mimeType: 'image/avif', ext: 'avif', isVideo: false };
    }
    if (/qt\s\s/i.test(brandWindow)) {
      return { mimeType: 'video/quicktime', ext: 'mov', isVideo: true };
    }
    return { mimeType: 'video/mp4', ext: 'mp4', isVideo: true };
  }
  if (
    headerBytes.length >= 4 &&
    headerBytes[0] === 0x1a &&
    headerBytes[1] === 0x45 &&
    headerBytes[2] === 0xdf &&
    headerBytes[3] === 0xa3
  ) {
    return { mimeType: 'video/webm', ext: 'webm', isVideo: true };
  }
  return { mimeType: 'application/octet-stream', ext: 'bin', isVideo: false };
}

/**
 * Streams an MXD1 file through AES-256-GCM verification in constant memory (~64 KB),
 * returning plaintext byte size and sniffed media info without buffering large videos.
 */
export async function inspectMxdFileStream(
  mxdPath: string,
  masterKey: Buffer
): Promise<SniffedMediaInfo & { originalSizeBytes: number }> {
  const minLength = MXD_MAGIC.length + MXD_IV_BYTES + MXD_TAG_BYTES;
  const stat = fs.statSync(mxdPath);
  if (stat.size < minLength) {
    throw new Error('Encrypted .mxd payload is truncated or corrupted.');
  }

  const headerBuf = Buffer.alloc(minLength);
  const fd = fs.openSync(mxdPath, 'r');
  try {
    const bytesRead = fs.readSync(fd, headerBuf, 0, minLength, 0);
    if (bytesRead < minLength) {
      throw new Error('Failed to read MXD1 header.');
    }
  } finally {
    fs.closeSync(fd);
  }

  if (!headerBuf.subarray(0, MXD_MAGIC.length).equals(MXD_MAGIC)) {
    throw new Error('Invalid .mxd magic header (expected MXD1).');
  }

  const iv = headerBuf.subarray(MXD_MAGIC.length, MXD_MAGIC.length + MXD_IV_BYTES);
  const tag = headerBuf.subarray(MXD_MAGIC.length + MXD_IV_BYTES, minLength);

  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
  decipher.setAuthTag(tag);

  let originalSizeBytes = 0;
  const sniffChunks: Buffer[] = [];
  let sniffCollected = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(mxdPath, { start: minLength, highWaterMark: 64 * 1024 });
    stream.on('data', (chunk: Buffer | string) => {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const plain = decipher.update(buf);
        if (plain.length > 0) {
          originalSizeBytes += plain.length;
          if (sniffCollected < 64) {
            const slice = plain.subarray(0, 64 - sniffCollected);
            sniffChunks.push(slice);
            sniffCollected += slice.length;
          }
        }
      } catch (err) {
        stream.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    });
    stream.on('end', () => {
      try {
        const finalPlain = decipher.final();
        if (finalPlain.length > 0) {
          originalSizeBytes += finalPlain.length;
          if (sniffCollected < 64) {
            const slice = finalPlain.subarray(0, 64 - sniffCollected);
            sniffChunks.push(slice);
            sniffCollected += slice.length;
          }
        }
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    stream.on('error', reject);
  });

  const mediaInfo = sniffMediaHeader(Buffer.concat(sniffChunks));
  return {
    ...mediaInfo,
    originalSizeBytes,
  };
}

/**
 * Peeks the container header of an MXD1 payload from just its first ~96 bytes
 * using AES-256-CTR (J0+1 = IV || 0x00000002), matching Android VaultCrypto.peekMxdHeaderFromBytes.
 */
export function peekMxdBufferHeader(
  mxdPrefixBytes: Buffer,
  masterKey: Buffer
): SniffedMediaInfo {
  const minLength = MXD_MAGIC.length + MXD_IV_BYTES + MXD_TAG_BYTES;
  if (mxdPrefixBytes.length <= minLength || !mxdPrefixBytes.subarray(0, MXD_MAGIC.length).equals(MXD_MAGIC)) {
    return { mimeType: 'application/octet-stream', ext: 'bin', isVideo: false };
  }
  const iv = mxdPrefixBytes.subarray(MXD_MAGIC.length, MXD_MAGIC.length + MXD_IV_BYTES);
  const counterBlock = Buffer.alloc(16);
  iv.copy(counterBlock, 0);
  counterBlock.writeUInt32BE(2, 12);

  const cipherSlice = mxdPrefixBytes.subarray(minLength, Math.min(mxdPrefixBytes.length, minLength + 64));
  const decipher = crypto.createDecipheriv('aes-256-ctr', masterKey, counterBlock);
  const plainPrefix = Buffer.concat([decipher.update(cipherSlice), decipher.final()]);
  return sniffMediaHeader(plainPrefix);
}