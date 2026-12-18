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
  inspectMxdFileStream,
  peekMxdBufferHeader,
  sniffMediaHeader,
  verifyMasterKeyHex,
} from './crypto';
import { resolveVaultRootDir, safeResolveInside } from './paths';
import { VaultStore } from './store';
import { handleAndroidChunkUpload, ingestWebPlaintext } from './ingest';
import { runBitRotScrubber } from './scrubber';
import {
  buildHfBlobKey,
  buildHfThumbKey,
  deleteMediaEverywhereFromPC,
  ensureBlobLocal,
  indexThumbnailsFromHF,
  restoreMissingFromHF,
  type HfS3Like,
} from './sync';

test('resolveVaultRootDir enforces D:\\\\MAXXENDATA on Windows and sandbox on Linux', () => {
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

test('inspectMxdFileStream sniffs JPEG and MP4 headers and rejects wrong key', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mxd-inspect-test-'));
  try {
    const key = crypto.randomBytes(32);
    const wrongKey = crypto.randomBytes(32);

    const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(128)]);
    const fakeMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom', 'ascii'),
      crypto.randomBytes(128),
    ]);

    const jpegMxd = path.join(tmpDir, 'photo.mxd');
    const mp4Mxd = path.join(tmpDir, 'video.mxd');
    fs.writeFileSync(jpegMxd, encryptMxdBuffer(fakeJpeg, key));
    fs.writeFileSync(mp4Mxd, encryptMxdBuffer(fakeMp4, key));

    assert.equal(sniffMediaHeader(fakeJpeg).mimeType, 'image/jpeg');
    assert.equal(sniffMediaHeader(fakeMp4).mimeType, 'video/mp4');

    const jpegInfo = await inspectMxdFileStream(jpegMxd, key);
    assert.equal(jpegInfo.mimeType, 'image/jpeg');
    assert.equal(jpegInfo.isVideo, false);
    assert.equal(jpegInfo.originalSizeBytes, fakeJpeg.length);

    const mp4Info = await inspectMxdFileStream(mp4Mxd, key);
    assert.equal(mp4Info.mimeType, 'video/mp4');
    assert.equal(mp4Info.isVideo, true);
    assert.equal(mp4Info.originalSizeBytes, fakeMp4.length);

    const mp4Peek = peekMxdBufferHeader(encryptMxdBuffer(fakeMp4, key).subarray(0, 96), key);
    assert.equal(mp4Peek.mimeType, 'video/mp4');
    assert.equal(mp4Peek.ext, 'mp4');
    assert.equal(mp4Peek.isVideo, true);

    await assert.rejects(() => inspectMxdFileStream(jpegMxd, wrongKey));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('restoreMissingFromHF discovers unindexed remote HF Bucket blobs and thumbs when vault.json is empty', async () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'mxd-hf-discover-'));
  try {
    const store = new VaultStore(tmpVault);
    store.setupVault('shared-passphrase');
    const key = store.getMasterKey();

    const db = store.getDatabase();
    db.config.hfBucket = 'MAXXENDATA';
    db.config.hfPrefix = 'maxxendata';
    db.config.hfAccessKey = 'HFAK_TEST';
    db.config.hfSecretKey = 'SECRET_TEST';
    store.saveDatabase(db);

    const photoPlain = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), crypto.randomBytes(256)]);
    const dedupId = computeDedupIdBuffer(key, photoPlain);
    const blobMxd = encryptMxdBuffer(photoPlain, key);
    const thumbMxd = encryptMxdBuffer(photoPlain.subarray(0, 64), key);

    const blobKey = buildHfBlobKey('maxxendata', dedupId);
    const thumbKey = buildHfThumbKey('maxxendata', dedupId);

    const mockS3: HfS3Like = {
      async send(cmd: unknown) {
        const c = cmd as { constructor: { name: string }; input?: { Key?: string } };
        if (c.constructor.name === 'ListObjectsV2Command') {
          return {
            IsTruncated: false,
            Contents: [
              { Key: blobKey, Size: blobMxd.length, LastModified: new Date('2026-12-01T10:00:00Z') },
              { Key: thumbKey, Size: thumbMxd.length, LastModified: new Date('2026-12-01T10:00:00Z') },
            ],
          };
        }
        if (c.constructor.name === 'GetObjectCommand') {
          if (c.input?.Key === blobKey) return { Body: blobMxd };
          if (c.input?.Key === thumbKey) return { Body: thumbMxd };
        }
        throw new Error(`Unexpected S3 command: ${c.constructor.name}`);
      },
    };

    const res = await restoreMissingFromHF(store, mockS3);
    assert.equal(res.errors.length, 0);
    assert.equal(res.discovered, 1);
    assert.equal(res.restored, 1);

    const updatedDb = store.getDatabase();
    assert.equal(updatedDb.items.length, 1);
    assert.equal(updatedDb.items[0].dedupId, dedupId);
    assert.equal(updatedDb.items[0].mimeType, 'image/jpeg');
    assert.equal(updatedDb.items[0].pcSynced, true);
    assert.equal(updatedDb.items[0].hfSynced, true);
    assert.equal(fs.existsSync(store.blobPathFor(dedupId)), true);
    assert.equal(fs.existsSync(store.thumbPathFor(dedupId)), true);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('thumbnails-first indexing, singleflight ensureBlobLocal, and repeat sync perform zero duplicate downloads', async () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'mxd-hf-dedup-'));
  try {
    const store = new VaultStore(tmpVault);
    store.setupVault('shared-passphrase');
    const key = store.getMasterKey();

    const db = store.getDatabase();
    db.config.hfBucket = 'MAXXENDATA';
    db.config.hfPrefix = 'maxxendata';
    db.config.hfAccessKey = 'HFAK_TEST';
    db.config.hfSecretKey = 'SECRET_TEST';
    store.saveDatabase(db);

    const videoPlain = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom', 'ascii'),
      crypto.randomBytes(512),
    ]);
    const thumbPlain = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(64)]);
    const dedupId = computeDedupIdBuffer(key, videoPlain);
    const blobMxd = encryptMxdBuffer(videoPlain, key);
    const thumbMxd = encryptMxdBuffer(thumbPlain, key);

    const blobKey = buildHfBlobKey('maxxendata', dedupId);
    const thumbKey = buildHfThumbKey('maxxendata', dedupId);

    let blobGetCount = 0;
    let rangePeekCount = 0;
    let thumbGetCount = 0;

    const mockS3: HfS3Like = {
      async send(cmd: unknown) {
        const c = cmd as { constructor: { name: string }; input?: { Key?: string; Range?: string } };
        if (c.constructor.name === 'ListObjectsV2Command') {
          return {
            IsTruncated: false,
            Contents: [
              { Key: blobKey, Size: blobMxd.length, LastModified: new Date('2026-12-01T10:00:00Z') },
              { Key: thumbKey, Size: thumbMxd.length, LastModified: new Date('2026-12-01T10:00:00Z') },
            ],
          };
        }
        if (c.constructor.name === 'GetObjectCommand') {
          if (c.input?.Key === blobKey) {
            if (c.input.Range === 'bytes=0-95') {
              rangePeekCount++;
              return { Body: blobMxd.subarray(0, 96) };
            }
            blobGetCount++;
            await new Promise((r) => setTimeout(r, 25));
            return { Body: blobMxd };
          }
          if (c.input?.Key === thumbKey) {
            thumbGetCount++;
            return { Body: thumbMxd };
          }
        }
        throw new Error(`Unexpected S3 command: ${c.constructor.name}`);
      },
    };

    // 1. Thumbnails-first index fetches ONLY the thumb + 96-byte Range header peek (0 full blob GETs)
    // and immediately classifies MP4 videos accurately before full blobs download!
    const idx1 = await indexThumbnailsFromHF(store, mockS3);
    assert.equal(idx1.errors.length, 0);
    assert.equal(idx1.indexed, 1);
    assert.equal(thumbGetCount, 1);
    assert.equal(rangePeekCount, 1);
    assert.equal(blobGetCount, 0);
    assert.equal(store.getDatabase().items[0].pcSynced, false);
    assert.equal(store.getDatabase().items[0].isVideo, true);
    assert.equal(store.getDatabase().items[0].mimeType, 'video/mp4');
    assert.match(store.getDatabase().items[0].originalFilename, /^VID_[0-9a-f]{12}\\.mp4$/);

    // 2. Concurrent singleflight ensureBlobLocal calls (3 callers at once) issue ONLY 1 S3 GET
    const concurrent = await Promise.all([
      ensureBlobLocal(store, dedupId, mockS3),
      ensureBlobLocal(store, dedupId, mockS3),
      ensureBlobLocal(store, dedupId, mockS3),
    ]);
    assert.equal(blobGetCount, 1);
    assert.equal(concurrent.filter((r) => r.downloaded).length, 1);
    assert.equal(store.getDatabase().items[0].mimeType, 'video/mp4');
    assert.equal(store.getDatabase().items[0].isVideo, true);
    assert.equal(store.getDatabase().items[0].pcSynced, true);

    // 3. Repeat restoreMissingFromHF skips already-cached item (0 extra GETs)
    const repeat = await restoreMissingFromHF(store, mockS3);
    assert.equal(repeat.errors.length, 0);
    assert.equal(repeat.discovered, 0);
    assert.equal(repeat.skippedExisting, 1);
    assert.equal(blobGetCount, 1);
    assert.equal(thumbGetCount, 1);

    // 4. Trashed item is never re-imported by indexThumbnailsFromHF
    store.moveItemToTrash(dedupId);
    const idxAfterTrash = await indexThumbnailsFromHF(store, mockS3);
    assert.equal(idxAfterTrash.indexed, 0);
    assert.equal(idxAfterTrash.skippedExisting, 1);
    assert.equal(thumbGetCount, 1);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('deleteMediaEverywhereFromPC deletes PC files, HF S3 blob/thumb, and prevents HF resurrection via tombstones', async () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'mxd-delete-everywhere-'));
  try {
    const store = new VaultStore(tmpVault);
    store.setupVault('delete-passphrase');
    const db = store.getDatabase();
    db.config.hfBucket = 'MAXXENDATA';
    db.config.hfPrefix = 'maxxendata';
    db.config.hfAccessKey = 'HFAK_TEST';
    db.config.hfSecretKey = 'SECRET_TEST';
    store.saveDatabase(db);

    const samplePlain = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(256)]);
    const ingested = await ingestWebPlaintext(store, {
      plaintextBuffer: samplePlain,
      originalFilename: 'Holiday_Delete_Test.jpg',
      mimeType: 'image/jpeg',
      captureTimestamp: Date.now(),
    });
    assert.equal('item' in ingested, true);
    if (!('item' in ingested)) return;
    const { dedupId } = ingested.item;

    const blobKey = buildHfBlobKey('maxxendata', dedupId);
    const thumbKey = buildHfThumbKey('maxxendata', dedupId);
    const deletedKeys: string[] = [];

    const mockS3: HfS3Like = {
      async send(cmd: unknown) {
        const c = cmd as { constructor: { name: string }; input?: { Key?: string } };
        if (c.constructor.name === 'DeleteObjectCommand') {
          if (c.input?.Key) deletedKeys.push(c.input.Key);
          return {};
        }
        if (c.constructor.name === 'ListObjectsV2Command') {
          return {
            IsTruncated: false,
            Contents: [{ Key: blobKey, Size: 512, LastModified: new Date() }],
          };
        }
        throw new Error(`Unexpected command: ${c.constructor.name}`);
      },
    };

    const res = await deleteMediaEverywhereFromPC(store, [dedupId], { alsoDeleteHf: true }, mockS3);
    assert.equal(res.deletedCount, 1);
    assert.equal(res.hfDeletedCount, 1);
    assert.equal(res.hfErrors.length, 0);
    assert.equal(deletedKeys.includes(blobKey), true);
    assert.equal(deletedKeys.includes(thumbKey), true);
    assert.equal(fs.existsSync(store.blobPathFor(dedupId)), false);
    assert.equal(fs.existsSync(store.thumbPathFor(dedupId)), false);
    assert.equal(store.getDatabase().items.length, 0);
    assert.equal(store.getDeletedDedupIds().includes(dedupId), true);

    // Even if HF listing is momentarily stale and still returns the blobKey, tombstone blocks resurrection
    const pullAfterDelete = await indexThumbnailsFromHF(store, mockS3);
    assert.equal(pullAfterDelete.indexed, 0);
    assert.equal(store.getDatabase().items.length, 0);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('verifyPassphrase re-checks the Master Passphrase without replacing the active master key', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'maxxendata-verify-'));
  try {
    const store = new VaultStore(tmpVault);
    store.setupVault('download-gate-pass');
    const activeKeyBefore = Buffer.from(store.getMasterKey());

    assert.equal(store.verifyPassphrase('download-gate-pass'), true);
    assert.equal(store.verifyPassphrase('wrong-passphrase'), false);
    assert.equal(store.verifyPassphrase(''), false);

    // Active session key must remain untouched by verification attempts
    assert.equal(store.getMasterKey().equals(activeKeyBefore), true);
    assert.equal(store.isUnlocked(), true);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});
