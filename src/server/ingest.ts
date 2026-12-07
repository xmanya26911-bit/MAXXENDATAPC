import crypto from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { MediaItem } from '../types/vault';
import {
  assignBurstGroups,
  extractMediaMetadataFromBuffer,
  probeMediaWithFfprobe,
  type ExtractedMediaMetadata,
} from '../utils/mediaMetadata';
import { resolveOfflinePlaceName } from '../utils/offlinePlaces';
import {
  MXD_IV_BYTES,
  MXD_MAGIC,
  MXD_TAG_BYTES,
  computeDedupIdBuffer,
  computeDedupIdStream,
  computeSha256File,
  decryptMxdBuffer,
  encryptMxdBuffer,
} from './crypto';
import { resolveAppAssetPath, sanitizeIdentifier } from './paths';
import { VaultStore, writeBufferAtomic } from './store';
import { triggerBackgroundSync } from './sync';

const execFileAsync = promisify(execFile);

async function tryExtractVideoPosterJpeg(
  srcVideoPath: string,
  tmpOutJpg: string
): Promise<Buffer | null> {
  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-ss', '00:00:01', '-i', srcVideoPath, '-vframes', '1', '-vf', 'scale=384:-1', '-q:v', '4', tmpOutJpg],
      { timeout: 15_000 }
    );
    if (fs.existsSync(tmpOutJpg)) {
      const buf = fs.readFileSync(tmpOutJpg);
      if (buf.length > 0) return buf;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      if (fs.existsSync(tmpOutJpg)) fs.unlinkSync(tmpOutJpg);
    } catch {
      // ignore
    }
  }
}

export async function encryptFileToMxdStream(
  srcPlaintextPath: string,
  destMxdPath: string,
  masterKey: Buffer
): Promise<void> {
  const dir = path.dirname(destMxdPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpDest = `${destMxdPath}.tmp.${crypto.randomBytes(4).toString('hex')}`;

  const iv = crypto.randomBytes(MXD_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);

  const fd = fs.openSync(tmpDest, 'w');
  try {
    const header = Buffer.alloc(MXD_MAGIC.length + MXD_IV_BYTES + MXD_TAG_BYTES);
    MXD_MAGIC.copy(header, 0);
    iv.copy(header, MXD_MAGIC.length);
    fs.writeSync(fd, header, 0, header.length, 0);

    let offset = header.length;
    await new Promise<void>((resolve, reject) => {
      const readStream = fs.createReadStream(srcPlaintextPath, { highWaterMark: 64 * 1024 });
      readStream.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const enc = cipher.update(buf);
        if (enc.length > 0) {
          fs.writeSync(fd, enc, 0, enc.length, offset);
          offset += enc.length;
        }
      });
      readStream.on('end', () => {
        try {
          const finalBuf = cipher.final();
          if (finalBuf.length > 0) {
            fs.writeSync(fd, finalBuf, 0, finalBuf.length, offset);
            offset += finalBuf.length;
          }
          const tag = cipher.getAuthTag();
          fs.writeSync(fd, tag, 0, MXD_TAG_BYTES, MXD_MAGIC.length + MXD_IV_BYTES);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      readStream.on('error', reject);
    });

    fs.closeSync(fd);
    fs.renameSync(tmpDest, destMxdPath);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
    } catch {
      // ignore
    }
    throw err;
  }
}

function buildVideoThumbSvg(filename: string, sizeBytes: number): Buffer {
  const safeName = filename.replace(/[<>&"']/g, '').slice(0, 32);
  const mb = (sizeBytes / (1024 * 1024)).toFixed(1);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#111827"/>
      <stop offset="100%" stop-color="#09090b"/>
    </linearGradient>
  </defs>
  <rect width="640" height="480" fill="url(#bg)"/>
  <circle cx="320" cy="220" r="44" fill="#2563eb" fill-opacity="0.2" stroke="#3b82f6" stroke-width="2"/>
  <polygon points="308,200 308,240 344,220" fill="#f4f4f5"/>
  <text x="320" y="305" text-anchor="middle" fill="#e4e4f5" font-family="sans-serif" font-size="18" font-weight="600">${safeName}</text>
  <text x="320" y="332" text-anchor="middle" fill="#a1a1aa" font-family="monospace" font-size="13">ENCRYPTED VIDEO · ${mb} MB</text>
</svg>`;
  return Buffer.from(svg, 'utf8');
}

/**
 * Encrypts and stores a file uploaded from the PC web browser or local sample seeding.
 * Stores blobs/<dedupId>.mxd and thumbs/<dedupId>.thumb.mxd.
 */
export async function ingestWebPlaintext(
  store: VaultStore,
  options: {
    plaintextBuffer?: Buffer;
    plaintextPath?: string;
    originalFilename: string;
    mimeType: string;
    captureTimestamp: number;
    albums?: string[];
    fromPhone?: boolean;
    favorite?: boolean;
    aiTags?: string[];
    aiCategory?: string;
    aiCaption?: string;
  }
): Promise<{ item: MediaItem } | { duplicate: true; existing: MediaItem }> {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();

  let dedupId: string;
  let originalSizeBytes: number;
  if (options.plaintextBuffer) {
    dedupId = computeDedupIdBuffer(masterKey, options.plaintextBuffer);
    originalSizeBytes = options.plaintextBuffer.length;
  } else if (options.plaintextPath) {
    dedupId = await computeDedupIdStream(masterKey, options.plaintextPath);
    originalSizeBytes = fs.statSync(options.plaintextPath).size;
  } else {
    throw new Error('Either plaintextBuffer or plaintextPath is required.');
  }

  const existing = db.items.find((i) => i.dedupId === dedupId);
  if (existing) {
    return { duplicate: true, existing };
  }

  const blobFullPath = store.blobPathFor(dedupId);
  const thumbFullPath = store.thumbPathFor(dedupId);
  const isVideo =
    options.mimeType.startsWith('video/') ||
    /\.(mp4|m4v|mov|webm|mkv|3gp)$/i.test(options.originalFilename);

  let extractedMeta: ExtractedMediaMetadata = {};
  if (options.plaintextBuffer) {
    extractedMeta = extractMediaMetadataFromBuffer(
      options.plaintextBuffer,
      options.originalFilename,
      options.mimeType
    );
    writeBufferAtomic(blobFullPath, encryptMxdBuffer(options.plaintextBuffer, masterKey));
  } else if (options.plaintextPath) {
    const fd = fs.openSync(options.plaintextPath, 'r');
    try {
      const headSize = Math.min(256 * 1024, fs.statSync(options.plaintextPath).size);
      const headBuf = Buffer.alloc(headSize);
      fs.readSync(fd, headBuf, 0, headSize, 0);
      extractedMeta = extractMediaMetadataFromBuffer(
        headBuf,
        options.originalFilename,
        options.mimeType
      );
    } finally {
      fs.closeSync(fd);
    }
    if (isVideo) {
      const probed = await probeMediaWithFfprobe(options.plaintextPath);
      extractedMeta = {
        ...extractedMeta,
        captureTimestamp: probed.captureTimestamp ?? extractedMeta.captureTimestamp,
        latitude: probed.latitude ?? extractedMeta.latitude,
        longitude: probed.longitude ?? extractedMeta.longitude,
        placeName: probed.placeName || extractedMeta.placeName,
        width: probed.width ?? extractedMeta.width,
        height: probed.height ?? extractedMeta.height,
        durationMs: probed.durationMs ?? extractedMeta.durationMs,
      };
    }
    await encryptFileToMxdStream(options.plaintextPath, blobFullPath, masterKey);
  }

  if (!isVideo) {
    fs.mkdirSync(path.dirname(thumbFullPath), { recursive: true });
    fs.copyFileSync(blobFullPath, thumbFullPath);
  } else {
    let posterJpeg: Buffer | null = null;
    if (options.plaintextPath) {
      posterJpeg = await tryExtractVideoPosterJpeg(
        options.plaintextPath,
        path.join(store.tmpDir, `poster_${dedupId.slice(0, 12)}.jpg`)
      );
    } else if (options.plaintextBuffer) {
      const tmpVid = path.join(store.tmpDir, `vid_${dedupId.slice(0, 12)}.mp4`);
      fs.mkdirSync(store.tmpDir, { recursive: true });
      fs.writeFileSync(tmpVid, options.plaintextBuffer);
      try {
        if (!extractedMeta.durationMs || !extractedMeta.captureTimestamp) {
          const probed = await probeMediaWithFfprobe(tmpVid);
          extractedMeta = {
            ...extractedMeta,
            captureTimestamp: probed.captureTimestamp ?? extractedMeta.captureTimestamp,
            latitude: probed.latitude ?? extractedMeta.latitude,
            longitude: probed.longitude ?? extractedMeta.longitude,
            placeName: probed.placeName || extractedMeta.placeName,
            width: probed.width ?? extractedMeta.width,
            height: probed.height ?? extractedMeta.height,
            durationMs: probed.durationMs ?? extractedMeta.durationMs,
          };
        }
        posterJpeg = await tryExtractVideoPosterJpeg(
          tmpVid,
          path.join(store.tmpDir, `poster_${dedupId.slice(0, 12)}.jpg`)
        );
      } finally {
        try {
          if (fs.existsSync(tmpVid)) fs.unlinkSync(tmpVid);
        } catch {
          // ignore
        }
      }
    }
    const thumbBytes = posterJpeg ?? buildVideoThumbSvg(options.originalFilename, originalSizeBytes);
    writeBufferAtomic(thumbFullPath, encryptMxdBuffer(thumbBytes, masterKey));
  }

  const encryptedSizeBytes = fs.statSync(blobFullPath).size;
  const thumbSizeBytes = fs.statSync(thumbFullPath).size;
  const blobSha256 = await computeSha256File(blobFullPath);

  const resolvedCaptureTs = extractedMeta.captureTimestamp ?? (options.captureTimestamp || Date.now());
  const newItem: MediaItem = {
    uuid: crypto.randomUUID(),
    originalFilename: path.basename(options.originalFilename) || `${dedupId.slice(0, 12)}.bin`,
    mimeType: options.mimeType || 'application/octet-stream',
    captureTimestamp: resolvedCaptureTs,
    importedAt: Date.now(),
    originalSizeBytes,
    encryptedSizeBytes,
    thumbSizeBytes,
    dedupId,
    blobSha256,
    isVideo,
    durationMs: extractedMeta.durationMs ?? 0,
    width: extractedMeta.width ?? 0,
    height: extractedMeta.height ?? 0,
    latitude: extractedMeta.latitude ?? null,
    longitude: extractedMeta.longitude ?? null,
    placeName: extractedMeta.placeName ?? '',
    cameraModel: extractedMeta.cameraModel ?? '',
    subSecTimeMs: extractedMeta.subSecTimeMs ?? 0,
    pcSynced: true,
    hfSynced: false,
    phoneSynced: Boolean(options.fromPhone),
    githubSynced: false,
    favorite: Boolean(options.favorite),
    albums: Array.isArray(options.albums) ? options.albums.filter(Boolean) : [],
    aiTags: Array.isArray(options.aiTags) ? options.aiTags : [],
    aiCategory: options.aiCategory,
    aiCaption: options.aiCaption,
    trashedAt: null,
    purgeAt: null,
    integrityStatus: 'verified',
    lastVerifiedAt: Date.now(),
  };

  const freshDb = store.getDatabase();
  if (freshDb.deletedDedupIds && dedupId in freshDb.deletedDedupIds) {
    delete freshDb.deletedDedupIds[dedupId];
  }
  for (const album of newItem.albums) {
    if (!freshDb.albums.includes(album)) freshDb.albums.push(album);
  }
  freshDb.items.push(newItem);
  freshDb.items = assignBurstGroups(freshDb.items);
  store.saveDatabase(freshDb);

  triggerBackgroundSync(store, newItem.dedupId);

  return { item: newItem };
}

export interface AndroidChunkHeaders {
  uploadUuid: string;
  dedupId: string;
  blobSha256: string;
  chunkIndex: number;
  totalChunks: number;
  chunkOffset: number;
  fileSize: number;
  originalFilename: string;
  mimeType: string;
  captureTimestamp: number;
  latitude?: number | null;
  longitude?: number | null;
  placeName?: string;
  cameraModel?: string;
  subSecTimeMs?: number;
  width?: number;
  height?: number;
  durationMs?: number;
}

/**
 * Handles a 2 MB chunk from Android PcVaultClient.kt into tmp/<uploadUuid>/chunk_<index>.part.
 * Once all chunks 0..totalChunks-1 arrive, assembles blobs/<dedupId>.mxd, verifies SHA-256,
 * writes vault.json metadata, and removes tmp/<uploadUuid>/.
 */
export async function handleAndroidChunkUpload(
  store: VaultStore,
  headers: AndroidChunkHeaders,
  chunkData: Buffer
): Promise<{
  completed: boolean;
  uploadedChunks: number;
  dedupId: string;
  blobSha256?: string;
}> {
  const uploadUuid = sanitizeIdentifier(headers.uploadUuid, 'X-Upload-Uuid');
  const dedupId = sanitizeIdentifier(headers.dedupId, 'X-Dedup-Id').toLowerCase();
  const expectedSha256 = headers.blobSha256.trim().toLowerCase();

  if (headers.totalChunks < 1 || headers.chunkIndex < 0 || headers.chunkIndex >= headers.totalChunks) {
    throw new Error('Invalid chunk index or totalChunks.');
  }

  const uploadTmpDir = store.tmpDirForUpload(uploadUuid);
  fs.mkdirSync(uploadTmpDir, { recursive: true });

  const chunkPath = path.join(uploadTmpDir, `chunk_${headers.chunkIndex}.part`);
  writeBufferAtomic(chunkPath, chunkData);

  // Check how many of 0..totalChunks-1 are present
  let presentCount = 0;
  for (let i = 0; i < headers.totalChunks; i++) {
    if (fs.existsSync(path.join(uploadTmpDir, `chunk_${i}.part`))) {
      presentCount++;
    }
  }

  if (presentCount < headers.totalChunks) {
    return {
      completed: false,
      uploadedChunks: presentCount,
      dedupId,
    };
  }

  // All chunks present: assemble sequentially into assembled.mxd
  const assembledPath = path.join(uploadTmpDir, `assembled_${crypto.randomBytes(4).toString('hex')}.mxd`);
  const outFd = fs.openSync(assembledPath, 'w');
  try {
    for (let i = 0; i < headers.totalChunks; i++) {
      const partBuf = fs.readFileSync(path.join(uploadTmpDir, `chunk_${i}.part`));
      fs.writeSync(outFd, partBuf, 0, partBuf.length);
    }
  } finally {
    fs.closeSync(outFd);
  }

  const actualSha256 = await computeSha256File(assembledPath);
  if (expectedSha256 && actualSha256 !== expectedSha256) {
    fs.unlinkSync(assembledPath);
    throw new Error(`SHA-256 verification failed: expected ${expectedSha256}, got ${actualSha256}`);
  }

  const blobDest = store.blobPathFor(dedupId);
  fs.mkdirSync(path.dirname(blobDest), { recursive: true });
  fs.renameSync(assembledPath, blobDest);

  const encryptedSizeBytes = fs.statSync(blobDest).size;
  const thumbPath = store.thumbPathFor(dedupId);
  const thumbSizeBytes = fs.existsSync(thumbPath) ? fs.statSync(thumbPath).size : 0;

  // Clean up tmp/<uploadUuid>/
  fs.rmSync(uploadTmpDir, { recursive: true, force: true });

  const db = store.getDatabase();
  const existing = db.items.find((i) => i.dedupId === dedupId);
  const isVideo =
    headers.mimeType.startsWith('video/') ||
    /\.(mp4|m4v|mov|webm|mkv|3gp)$/i.test(headers.originalFilename);

  const resolvedPlaceName =
    headers.placeName?.trim() ||
    resolveOfflinePlaceName(headers.latitude, headers.longitude);

  if (existing) {
    existing.pcSynced = true;
    existing.phoneSynced = true;
    existing.blobSha256 = actualSha256;
    existing.encryptedSizeBytes = encryptedSizeBytes;
    if (thumbSizeBytes > 0) existing.thumbSizeBytes = thumbSizeBytes;
    if (headers.captureTimestamp > 0 && (!existing.captureTimestamp || headers.captureTimestamp < existing.captureTimestamp)) {
      existing.captureTimestamp = headers.captureTimestamp;
    }
    if (typeof headers.latitude === 'number' && typeof headers.longitude === 'number') {
      existing.latitude = headers.latitude;
      existing.longitude = headers.longitude;
      if (resolvedPlaceName) existing.placeName = resolvedPlaceName;
    }
    if (headers.cameraModel) existing.cameraModel = headers.cameraModel;
    if (headers.width && !existing.width) existing.width = headers.width;
    if (headers.height && !existing.height) existing.height = headers.height;
    if (headers.durationMs && !existing.durationMs) existing.durationMs = headers.durationMs;
    if (headers.subSecTimeMs && !existing.subSecTimeMs) existing.subSecTimeMs = headers.subSecTimeMs;
    existing.integrityStatus = 'verified';
    existing.lastVerifiedAt = Date.now();
  } else {
    db.items.push({
      uuid: uploadUuid,
      originalFilename: path.basename(headers.originalFilename) || `${dedupId.slice(0, 12)}.mxd`,
      mimeType: headers.mimeType || 'application/octet-stream',
      captureTimestamp: headers.captureTimestamp || Date.now(),
      importedAt: Date.now(),
      originalSizeBytes: headers.fileSize || Math.max(0, encryptedSizeBytes - 32),
      encryptedSizeBytes,
      thumbSizeBytes,
      dedupId,
      blobSha256: actualSha256,
      isVideo,
      durationMs: headers.durationMs ?? 0,
      width: headers.width ?? 0,
      height: headers.height ?? 0,
      latitude: headers.latitude ?? null,
      longitude: headers.longitude ?? null,
      placeName: resolvedPlaceName,
      cameraModel: headers.cameraModel ?? '',
      subSecTimeMs: headers.subSecTimeMs ?? 0,
      pcSynced: true,
      hfSynced: false,
      phoneSynced: true,
      githubSynced: false,
      favorite: false,
      albums: [],
      aiTags: [],
      trashedAt: null,
      purgeAt: null,
      integrityStatus: 'verified',
      lastVerifiedAt: Date.now(),
    });
  }

  if (db.deletedDedupIds && dedupId in db.deletedDedupIds) {
    delete db.deletedDedupIds[dedupId];
  }
  db.items = assignBurstGroups(db.items);
  store.saveDatabase(db);
  triggerBackgroundSync(store, dedupId);

  return {
    completed: true,
    uploadedChunks: headers.totalChunks,
    dedupId,
    blobSha256: actualSha256,
  };
}

/**
 * Scans local encrypted blobs on D:\MAXXENDATA to heal capture timestamps (EXIF DateTimeOriginal /
 * MP4 creation_time / filename date), GPS offline places, camera model, dimensions, duration,
 * and burst groupings for items imported prior to deep metadata extraction.
 */
export async function backfillVaultMetadata(store: VaultStore): Promise<{
  scanned: number;
  updated: number;
  burstGroups: number;
}> {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();
  let scanned = 0;
  let updated = 0;

  for (const item of db.items) {
    if (item.trashedAt !== null) continue;
    const needsMeta =
      !item.placeName ||
      !item.cameraModel ||
      !item.width ||
      !item.height ||
      (item.isVideo && !item.durationMs) ||
      Math.abs(item.captureTimestamp - item.importedAt) < 120_000;
    if (!needsMeta) continue;

    const blobPath = store.blobPathFor(item.dedupId);
    if (!fs.existsSync(blobPath)) continue;

    scanned++;
    try {
      const encrypted = fs.readFileSync(blobPath);
      const plaintext = decryptMxdBuffer(encrypted, masterKey);
      let meta = extractMediaMetadataFromBuffer(plaintext, item.originalFilename, item.mimeType);
      if (item.isVideo && (!meta.durationMs || !meta.width || !meta.captureTimestamp)) {
        const tmpVid = path.join(store.tmpDir, `backfill_${item.dedupId.slice(0, 12)}.mp4`);
        fs.mkdirSync(store.tmpDir, { recursive: true });
        fs.writeFileSync(tmpVid, plaintext);
        try {
          const probed = await probeMediaWithFfprobe(tmpVid);
          meta = {
            ...meta,
            captureTimestamp: probed.captureTimestamp ?? meta.captureTimestamp,
            latitude: probed.latitude ?? meta.latitude,
            longitude: probed.longitude ?? meta.longitude,
            placeName: probed.placeName || meta.placeName,
            width: probed.width ?? meta.width,
            height: probed.height ?? meta.height,
            durationMs: probed.durationMs ?? meta.durationMs,
          };
        } finally {
          try {
            if (fs.existsSync(tmpVid)) fs.unlinkSync(tmpVid);
          } catch {
            // ignore
          }
        }
      }

      let changed = false;
      if (meta.captureTimestamp && meta.captureTimestamp !== item.captureTimestamp && meta.captureTimestamp < item.importedAt) {
        item.captureTimestamp = meta.captureTimestamp;
        changed = true;
      }
      if (meta.latitude !== undefined && meta.longitude !== undefined && item.latitude == null) {
        item.latitude = meta.latitude;
        item.longitude = meta.longitude;
        changed = true;
      }
      const nextPlace = meta.placeName || resolveOfflinePlaceName(item.latitude, item.longitude);
      if (nextPlace && !item.placeName) {
        item.placeName = nextPlace;
        changed = true;
      }
      if (meta.cameraModel && !item.cameraModel) {
        item.cameraModel = meta.cameraModel;
        changed = true;
      }
      if (meta.width && !item.width) {
        item.width = meta.width;
        changed = true;
      }
      if (meta.height && !item.height) {
        item.height = meta.height;
        changed = true;
      }
      if (meta.durationMs && !item.durationMs) {
        item.durationMs = meta.durationMs;
        changed = true;
      }
      if (meta.subSecTimeMs && !item.subSecTimeMs) {
        item.subSecTimeMs = meta.subSecTimeMs;
        changed = true;
      }
      if (changed) updated++;
    } catch {
      // ignore corrupted or oversized item during opportunistic backfill
    }
  }

  db.items = assignBurstGroups(db.items);
  const burstIds = new Set(db.items.map((i) => i.burstGroupId).filter(Boolean));
  store.saveDatabase(db);
  return { scanned, updated, burstGroups: burstIds.size };
}

const SAMPLE_ASSETS = [
  {
    relPath: 'src/assets/images/sample_studio_camera_1796275761833.jpg',
    originalFilename: 'Rangefinder_M3_Studio.jpg',
    captureTimestamp: Date.UTC(2026, 11, 1, 11, 20, 0),
    albums: ['Studio Gear'],
    favorite: true,
    fromPhone: false,
    aiCategory: 'Hardware',
    aiCaption: 'Black anodized vintage rangefinder camera resting on matte basalt stone.',
    aiTags: ['camera', 'rangefinder', 'hardware', 'studio', 'basalt'],
  },
  {
    relPath: 'src/assets/images/sample_alpine_dawn_1796275761802.jpg',
    originalFilename: 'Alpine_Ridge_Dawn.jpg',
    captureTimestamp: Date.UTC(2026, 10, 18, 6, 42, 0),
    albums: ['Alpine Landscapes'],
    favorite: true,
    fromPhone: true,
    aiCategory: 'Landscape',
    aiCaption: 'Snow-dusted granite mountain peaks catching first dawn light above an alpine lake.',
    aiTags: ['mountain', 'sunrise', 'alpine', 'landscape', 'granite'],
  },
  {
    relPath: 'src/assets/images/sample_kyoto_lantern_1796275761679.jpg',
    originalFilename: 'Kyoto_Lantern_Alley.jpg',
    captureTimestamp: Date.UTC(2026, 10, 4, 19, 15, 0),
    albums: ['Street & Travel'],
    favorite: true,
    fromPhone: true,
    aiCategory: 'Street',
    aiCaption: 'Rain-slicked historic wooden alley in Kyoto lit by warm paper lanterns at dusk.',
    aiTags: ['kyoto', 'lantern', 'street', 'rain', 'dusk'],
  },
  {
    relPath: 'src/assets/images/sample_coastal_cliffs_1796275762122.jpg',
    originalFilename: 'Basalt_Sea_Cliffs.jpg',
    captureTimestamp: Date.UTC(2026, 9, 14, 15, 30, 0),
    albums: ['Alpine Landscapes', 'Street & Travel'],
    favorite: false,
    fromPhone: false,
    aiCategory: 'Nature',
    aiCaption: 'Steep columnar basalt cliffs meeting misty Atlantic surf under overcast skies.',
    aiTags: ['ocean', 'cliffs', 'basalt', 'waves', 'coast'],
  },
];

export async function importSampleEncryptedMedia(store: VaultStore): Promise<{
  importedCount: number;
  skippedCount: number;
}> {
  let importedCount = 0;
  let skippedCount = 0;

  for (const sample of SAMPLE_ASSETS) {
    const absPath = resolveAppAssetPath(sample.relPath);
    if (!fs.existsSync(absPath)) continue;

    const result = await ingestWebPlaintext(store, {
      plaintextPath: absPath,
      originalFilename: sample.originalFilename,
      mimeType: 'image/jpeg',
      captureTimestamp: sample.captureTimestamp,
      albums: sample.albums,
      fromPhone: sample.fromPhone,
      favorite: sample.favorite,
      aiTags: sample.aiTags,
      aiCategory: sample.aiCategory,
      aiCaption: sample.aiCaption,
    });

    if ('duplicate' in result) {
      skippedCount++;
    } else {
      importedCount++;
    }
  }

  return { importedCount, skippedCount };
}
