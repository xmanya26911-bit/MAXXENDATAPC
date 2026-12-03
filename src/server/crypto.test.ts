import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DEFAULT_SALT_HEX,
  MXD_MAGIC,
  PBKDF2_ITERATIONS,
  computeDedupIdBuffer,
  computeSha256Buffer,
  createKeyVerifierHex,
  decryptMxdBuffer,
  deriveMasterKey,
  encryptMxdBuffer,
  verifyMasterKeyHex,
} from './crypto';
import { resolveVaultRootDir, safeResolveInside } from './paths';
import { VaultStore } from './store';
import { handleAndroidChunkUpload, ingestWebPlaintext } from './ingest';
import { runBitRotScrubber } from './scrubber';
import { buildHfBlobKey, buildHfThumbKey } from './sync';

test('resolveVaultRootDir enforces D:\\MAXXENDATA on Windows and sandbox on Linux', () => {
  const winD = resolveVaultRootDir(undefined, 'win32', true, 'C:\\app');
  assert.equal(winD.rootDir, 'D:\\MAXXENDATA');
  assert.equal(winD.environment, 'windows-d');

  assert.throws(() => {
    resolveVaultRootDir('C:\\vault', 'win32', true, 'C:\\app');
  }, /cannot point to C:/i);

  const linuxSandbox = resolveVaultRootDir(undefined, 'linux', false, '/app/applet');
  assert.equal(linuxSandbox.rootDir, path.resolve('/app/applet', 'preview_vault_sandbox'));
  assert.equal(linuxSandbox.environment, 'cloud-sandbox');
});

test('PBKDF2-HMAC-SHA256 310k with hex salt and MAXXENDATA_KEY_VERIFIER_V1 matches spec', () => {
  assert.equal(PBKDF2_ITERATIONS, 310_000);
  assert.equal(DEFAULT_SALT_HEX.length, 32);

  const key1 = deriveMasterKey('test-passphrase', DEFAULT_SALT_HEX, PBKDF2_ITERATIONS);
  const key2 = deriveMasterKey('test-passphrase', DEFAULT_SALT_HEX, PBKDF2_ITERATIONS);
  const wrongKey = deriveMasterKey('wrong-passphrase', DEFAULT_SALT_HEX, PBKDF2_ITERATIONS);

  assert.equal(key1.length, 32);
  assert.ok(key1.equals(key2));

  const verifierHex = createKeyVerifierHex(key1);
  assert.match(verifierHex, /^[0-9a-f]{64}$/);
  assert.equal(verifyMasterKeyHex(key2, verifierHex), true);
  assert.equal(verifyMasterKeyHex(wrongKey, verifierHex), false);
});

test('MXD1 uses [MXD1][12-byte IV][16-byte tag][ciphertext] layout', () => {
  const key = crypto.randomBytes(32);
  const plaintext = Buffer.from('MAXXENDATA Android VaultCrypto.kt payload', 'utf8');
  const mxd = encryptMxdBuffer(plaintext, key);

  assert.ok(mxd.subarray(0, 4).equals(MXD_MAGIC));
  assert.equal(mxd.length, 4 + 12 + 16 + plaintext.length);

  const decrypted = decryptMxdBuffer(mxd, key);
  assert.ok(decrypted.equals(plaintext));

  const tampered = Buffer.from(mxd);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptMxdBuffer(tampered, key));
});

test('HF S3 object keys match Android client prefix/blobs/dedupId.mxd', () => {
  const id = 'a'.repeat(64);
  assert.equal(buildHfBlobKey('maxxendata', id), `maxxendata/blobs/${id}.mxd`);
  assert.equal(buildHfThumbKey('maxxendata', id), `maxxendata/thumbs/${id}.thumb.mxd`);
  assert.equal(buildHfBlobKey('', id), `blobs/${id}.mxd`);
});

test('safeResolveInside blocks traversal', () => {
  assert.throws(() => safeResolveInside('/tmp/vault', '../../etc/passwd'), /Path traversal blocked/);
});

test('Android chunked upload assembly, SHA-256 verification, web dedup, and Bit-Rot Scrubber', async () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'mxd-android-test-'));
  try {
    const store = new VaultStore(tmpVault);
    store.setupVault('master-secret');
    const key = store.getMasterKey();

    // 1. Simulate Android pre-encrypted multi-chunk upload
    const plaintext = Buffer.from('ANDROID_PHOTO_' + crypto.randomBytes(1024).toString('hex'));
    const dedupId = computeDedupIdBuffer(key, plaintext);
    const mxdBytes = encryptMxdBuffer(plaintext, key);
    const blobSha256 = computeSha256Buffer(mxdBytes);

    const mid = Math.floor(mxdBytes.length / 2);
    const chunk0 = mxdBytes.subarray(0, mid);
    const chunk1 = mxdBytes.subarray(mid);
    const uploadUuid = crypto.randomUUID();

    const r0 = await handleAndroidChunkUpload(
      store,
      {
        uploadUuid,
        dedupId,
        blobSha256,
        chunkIndex: 0,
        totalChunks: 2,
        chunkOffset: 0,
        fileSize: plaintext.length,
        originalFilename: 'PXL_20261202.jpg',
        mimeType: 'image/jpeg',
        captureTimestamp: Date.UTC(2026, 11, 2),
      },
      chunk0
    );
    assert.equal(r0.completed, false);
    assert.equal(r0.uploadedChunks, 1);

    const r1 = await handleAndroidChunkUpload(
      store,
      {
        uploadUuid,
        dedupId,
        blobSha256,
        chunkIndex: 1,
        totalChunks: 2,
        chunkOffset: mid,
        fileSize: plaintext.length,
        originalFilename: 'PXL_20261202.jpg',
        mimeType: 'image/jpeg',
        captureTimestamp: Date.UTC(2026, 11, 2),
      },
      chunk1
    );
    assert.equal(r1.completed, true);
    assert.equal(r1.blobSha256, blobSha256);

    // Temp staging directory should be auto-cleaned
    assert.equal(fs.existsSync(store.tmpDirForUpload(uploadUuid)), false);
    // Final blob lives at blobs/<dedupId>.mxd
    assert.equal(fs.existsSync(store.blobPathFor(dedupId)), true);

    // 2. Web upload of same plaintext must be rejected as duplicate
    const dup = await ingestWebPlaintext(store, {
      plaintextBuffer: plaintext,
      originalFilename: 'PXL_20261202_copy.jpg',
      mimeType: 'image/jpeg',
      captureTimestamp: Date.UTC(2026, 11, 2),
    });
    assert.ok('duplicate' in dup && dup.duplicate === true);

    // 3. Bit-Rot Scrubber passes, then catches 1-byte flip
    const clean = await runBitRotScrubber(store);
    assert.equal(clean.verifiedCount, 1);
    assert.equal(clean.corruptedCount, 0);

    const blobBuf = fs.readFileSync(store.blobPathFor(dedupId));
    blobBuf[blobBuf.length - 1] ^= 0x01;
    fs.writeFileSync(store.blobPathFor(dedupId), blobBuf);

    const corrupted = await runBitRotScrubber(store);
    assert.equal(corrupted.corruptedCount, 1);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});
