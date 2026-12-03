import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  KDF_ITERATIONS,
  MXD_MAGIC,
  computeDedupIdBuffer,
  computeSha256Buffer,
  decryptMxdBuffer,
  deriveMasterKey,
  encryptMxdBuffer,
  generateSaltBase64,
  verifyMasterKey,
  createKeyVerifier,
} from './crypto';
import { resolveVaultRootDir, safeResolveInside } from './paths';
import { VaultStore } from './store';
import { ingestUploadedFile } from './ingest';
import { runBitRotScrubber } from './scrubber';

test('resolveVaultRootDir enforces D:\\MAXXENDATA on Windows and sandbox on Linux', () => {
  const winD = resolveVaultRootDir(undefined, 'win32', true, 'C:\\app');
  assert.equal(winD.rootDir, 'D:\\MAXXENDATA');
  assert.equal(winD.environment, 'windows-d');

  assert.throws(() => {
    resolveVaultRootDir('C:\\vault', 'win32', true, 'C:\\app');
  }, /cannot point to C:/i);

  assert.throws(() => {
    resolveVaultRootDir(undefined, 'win32', false, 'C:\\app');
  }, /D:\\ drive not found/i);

  const linuxSandbox = resolveVaultRootDir(undefined, 'linux', false, '/app/applet');
  assert.equal(linuxSandbox.rootDir, path.resolve('/app/applet', 'preview_vault_sandbox'));
  assert.equal(linuxSandbox.environment, 'cloud-sandbox');
});

test('PBKDF2-SHA256 600k key derivation and verification', () => {
  const salt = generateSaltBase64();
  const key1 = deriveMasterKey('correct-horse-battery-staple', salt, KDF_ITERATIONS);
  const key2 = deriveMasterKey('correct-horse-battery-staple', salt, KDF_ITERATIONS);
  const wrongKey = deriveMasterKey('wrong-passphrase', salt, KDF_ITERATIONS);

  assert.equal(key1.length, 32);
  assert.ok(key1.equals(key2));

  const verifier = createKeyVerifier(key1);
  assert.equal(verifyMasterKey(key2, verifier), true);
  assert.equal(verifyMasterKey(wrongKey, verifier), false);
});

test('AES-256-GCM MXD1 supports both primary layout and Android AES/GCM/NoPadding tag-at-end layout', () => {
  const key = crypto.randomBytes(32);
  const samplePlaintext = Buffer.from('MAXXENDATA zero-knowledge payload bytes 1234567890', 'utf8');

  // Primary layout: [MXD1][12-byte IV][16-byte tag][ciphertext]
  const primaryMxd = encryptMxdBuffer(samplePlaintext, key);
  assert.ok(primaryMxd.subarray(0, 4).equals(MXD_MAGIC));
  const res1 = decryptMxdBuffer(primaryMxd, key);
  assert.equal(res1.layout, 'primary');
  assert.ok(res1.plaintext.equals(samplePlaintext));

  // Alternate Kotlin/Java layout: [MXD1][12-byte IV][ciphertext][16-byte tag]
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(samplePlaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const androidMxd = Buffer.concat([MXD_MAGIC, iv, ciphertext, tag]);

  const res2 = decryptMxdBuffer(androidMxd, key);
  assert.equal(res2.layout, 'android-tag-end');
  assert.ok(res2.plaintext.equals(samplePlaintext));

  // Tampered payload must fail
  const tampered = Buffer.from(primaryMxd);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptMxdBuffer(tampered, key), /authentication failed/i);
});

test('safeResolveInside blocks path traversal', () => {
  const base = '/tmp/vault_test';
  const ok = safeResolveInside(base, 'blobs/2026/12/file.mxd');
  assert.ok(ok.startsWith(path.resolve(base) + path.sep));
  assert.throws(() => safeResolveInside(base, '../../etc/passwd'), /Path traversal blocked/);
});

test('VaultStore ingestion, deduplication, and Bit-Rot Integrity Scrubber detect corruption', async () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'mxd-test-vault-'));
  const tmpFile = path.join(tmpVault, 'photo.jpg');
  const rawContent = Buffer.from('FAKE_JPEG_DATA_' + crypto.randomBytes(128).toString('hex'));
  fs.writeFileSync(tmpFile, rawContent);

  try {
    const store = new VaultStore(tmpVault);
    store.setupVault('test-master-passphrase');
    const masterKey = store.getMasterKey();

    const expectedDedup = computeDedupIdBuffer(masterKey, rawContent);
    const first = await ingestUploadedFile(store, {
      tempFilePath: tmpFile,
      filename: 'vacation.jpg',
      mimeType: 'image/jpeg',
      capturedAt: Date.UTC(2026, 11, 2),
      isPreEncrypted: false,
    });

    assert.ok('item' in first);
    assert.equal(first.item.dedupId, expectedDedup);
    assert.equal(first.item.pcSynced, true);

    // Duplicate upload must be rejected
    const dup = await ingestUploadedFile(store, {
      tempFilePath: tmpFile,
      filename: 'vacation_copy.jpg',
      mimeType: 'image/jpeg',
      capturedAt: Date.UTC(2026, 11, 2),
      isPreEncrypted: false,
    });
    assert.ok('duplicate' in dup && dup.duplicate === true);

    // Scrubber verifies healthy file
    const cleanReport = await runBitRotScrubber(store);
    assert.equal(cleanReport.verifiedCount, 1);
    assert.equal(cleanReport.corruptedCount, 0);

    // Simulate bit-rot by flipping a byte inside the .mxd file
    const blobFull = safeResolveInside(tmpVault, first.item.blobPath);
    const blobData = fs.readFileSync(blobFull);
    blobData[blobData.length - 2] ^= 0x01;
    fs.writeFileSync(blobFull, blobData);

    const rotReport = await runBitRotScrubber(store);
    assert.equal(rotReport.verifiedCount, 0);
    assert.equal(rotReport.corruptedCount, 1);
    assert.notEqual(rotReport.results[0].actualSha256, computeSha256Buffer(rawContent));
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});
