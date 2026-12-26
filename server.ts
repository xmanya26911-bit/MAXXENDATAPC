import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {
  DEFAULT_AI_BASE_URL,
  DEFAULT_AI_MODEL,
  expandNaturalSearchQuery,
  generateDirectorEdlWithNemotron,
  generateMediaAiMetadata,
  sampleVideoKeyframesFfmpeg,
  testNemotronConnection,
} from './src/server/ai';
import { resolveTrackAudioBytes } from './src/server/audioSynth';
import { decryptMxdBuffer } from './src/server/crypto';
import {
  DEFAULT_EDGE_SERVER_URL,
  getEdgeSyncStatus,
  scheduleEdgeSync,
  syncWithEdgeD1,
} from './src/server/edgeSync';
import {
  backfillVaultMetadata,
  handleAndroidChunkUpload,
  importSampleEncryptedMedia,
  ingestWebPlaintext,
} from './src/server/ingest';
import {
  DEFAULT_PC_OTA_SERVER_URL,
  PcOtaUpdaterManager,
  sanitizeOtaFeedOrigin,
} from './src/server/otaUpdater';
import { resolveAppAssetPath, sanitizeIdentifier } from './src/server/paths';
import { renderAndVaultHighlightReel } from './src/server/reelExporter';
import { runBitRotScrubber } from './src/server/scrubber';
import { SERVER_VERSION, VaultStore, writeBufferAtomic } from './src/server/store';
import {
  deleteMediaEverywhereFromPC,
  ensureBlobLocal,
  getHfPullStatus,
  purgeExpiredTrashEverywhere,
  restoreBlobFromHF,
  restoreIndexFromGitHubLedger,
  startThumbnailsFirstHfPull,
  syncAllPendingToHF,
  syncEncryptedLedgerWithGitHub,
  triggerAutoHfDiscovery,
} from './src/server/sync';
import type { AiDirectorEdl, VaultConfig, VaultPairingPayload } from './src/types/vault';
import { assignBurstGroups } from './src/utils/mediaMetadata';
import { buildMemoryClusters, MUSIC_TRACKS, type TrackId } from './src/utils/memories';

const app = express();
const store = new VaultStore();
const otaManager = new PcOtaUpdaterManager();
let shutdownHandler: (() => void) | undefined;

// ---------------------------------------------------------------------------
// Fast RAM LRU caches (decrypted thumbs & active video seeks) - wiped on lock
// ---------------------------------------------------------------------------
const THUMB_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const thumbCache = new Map<string, { buf: Buffer; contentType: string }>();
let thumbCacheBytes = 0;

const VIDEO_CACHE_MAX_ENTRIES = 2;
const VIDEO_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const VIDEO_CACHE_TTL_MS = 5 * 60 * 1000;
const videoCache = new Map<string, { buf: Buffer; expiresAt: number }>();

function getCachedThumb(dedupId: string) {
  const hit = thumbCache.get(dedupId);
  if (!hit) return undefined;
  // Promote to MRU
  thumbCache.delete(dedupId);
  thumbCache.set(dedupId, hit);
  return hit;
}

function setCachedThumb(dedupId: string, buf: Buffer, contentType: string): void {
  if (buf.length > 4 * 1024 * 1024) return;
  const existing = thumbCache.get(dedupId);
  if (existing) {
    thumbCacheBytes -= existing.buf.length;
    thumbCache.delete(dedupId);
  }
  while (thumbCacheBytes + buf.length > THUMB_CACHE_MAX_BYTES && thumbCache.size > 0) {
    const oldestKey = thumbCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = thumbCache.get(oldestKey);
    if (oldest) thumbCacheBytes -= oldest.buf.length;
    thumbCache.delete(oldestKey);
  }
  thumbCache.set(dedupId, { buf, contentType });
  thumbCacheBytes += buf.length;
}

function getCachedVideo(dedupId: string): Buffer | undefined {
  const hit = videoCache.get(dedupId);
  if (!hit) return undefined;
  if (Date.now() > hit.expiresAt) {
    hit.buf.fill(0);
    videoCache.delete(dedupId);
    return undefined;
  }
  hit.expiresAt = Date.now() + VIDEO_CACHE_TTL_MS;
  videoCache.delete(dedupId);
  videoCache.set(dedupId, hit);
  return hit.buf;
}

function setCachedVideo(dedupId: string, buf: Buffer): void {
  if (buf.length > VIDEO_CACHE_MAX_BYTES) return;
  const existing = videoCache.get(dedupId);
  if (existing) {
    existing.buf.fill(0);
    videoCache.delete(dedupId);
  }
  while (videoCache.size >= VIDEO_CACHE_MAX_ENTRIES) {
    const oldestKey = videoCache.keys().next().value;
    if (!oldestKey) break;
    videoCache.get(oldestKey)?.buf.fill(0);
    videoCache.delete(oldestKey);
  }
  videoCache.set(dedupId, { buf, expiresAt: Date.now() + VIDEO_CACHE_TTL_MS });
}

store.onLock(() => {
  for (const entry of thumbCache.values()) {
    entry.buf.fill(0);
  }
  thumbCache.clear();
  thumbCacheBytes = 0;
  for (const entry of videoCache.values()) {
    entry.buf.fill(0);
  }
  videoCache.clear();
});

store.onSave(() => {
  scheduleEdgeSync(store);
});

function sendJsonFast(req: Request, res: Response, payload: unknown, etag?: string): void {
  if (etag) {
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
  }
  const json = JSON.stringify(payload);
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (json.length > 2048 && acceptEnc.includes('gzip')) {
    zlib.gzip(Buffer.from(json, 'utf8'), (err, gz) => {
      if (err) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.send(json);
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', gz.length);
      res.send(gz);
    });
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(json);
}

export function setServerShutdownHandler(fn: (() => void) | undefined): void {
  shutdownHandler = fn;
}

function getSafeOtaConfig(): Partial<VaultConfig> | null {
  try {
    if (store.isUnlocked()) {
      return store.getDatabase().config;
    }
  } catch {
    // vault locked or uninitialized
  }
  return {
    otaServerUrl: process.env.OTA_SERVER_URL || DEFAULT_PC_OTA_SERVER_URL,
    otaAccessKey: process.env.OTA_ACCESS_KEY || '',
    autoCheckUpdates: true,
  };
}

function isLoopbackRequest(req: Request): boolean {
  const addr = String(req.socket?.remoteAddress || req.ip || '').trim();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// Periodic 60-day trash cleanup and stale tmp directory maintenance
setInterval(() => {
  purgeExpiredTrashEverywhere(store).catch(() => {});
  try {
    store.cleanStaleTempDirs();
  } catch {
    // ignore
  }
}, 15 * 60 * 1000);

// Raw binary parsers for Android PcVaultClient.kt chunks/thumbs and PC web uploads
app.use('/api/upload/chunk', express.raw({ type: 'application/octet-stream', limit: '32mb' }));
app.use('/api/upload/thumb', express.raw({ type: 'application/octet-stream', limit: '16mb' }));
app.use('/api/web-upload', express.raw({ type: 'application/octet-stream', limit: '250mb' }));
app.use(express.json({ limit: '25mb' }));

function extractToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const queryToken = req.query.st;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }
  return undefined;
}

function requireBrowserUnlocked(req: Request, res: Response, next: NextFunction): void {
  if (!store.isInitialized()) {
    res.status(401).json({ error: 'Vault not initialized.' });
    return;
  }
  if (!store.isUnlocked()) {
    res.status(401).json({ error: 'Vault is locked. Unlock with Master Passphrase.' });
    return;
  }
  const token = extractToken(req);
  if (!store.validateBrowserSession(token)) {
    res.status(401).json({ error: 'Invalid or expired vault session token.' });
    return;
  }
  next();
}

function requireCompanionAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!store.validateCompanionAuth(token)) {
    res.status(401).json({ error: 'Invalid or missing Bearer pcToken.' });
    return;
  }
  next();
}

// =========================================================================
// 1. Android Companion REST API (Matches PcVaultClient.kt 1:1)
// =========================================================================

app.get('/api/health', (_req: Request, res: Response) => {
  const health = store.getHealth();
  res.json({
    ok: true,
    vaultRoot: health.vaultRoot,
    freeBytes: health.freeBytes,
    region: process.env.RAILWAY_REGION || process.env.FLY_REGION || 'local',
    cloudMode: process.env.MAXXENDATA_CLOUD_MODE === '1',
    uptimeSec: Math.floor(process.uptime()),
  });
});

app.post('/api/check-dedup', requireCompanionAuth, (req: Request, res: Response) => {
  const { dedupIds } = req.body ?? {};
  if (!Array.isArray(dedupIds)) {
    res.status(400).json({ error: 'dedupIds array is required.' });
    return;
  }

  const db = store.getDatabase();
  const storedSet = new Set(db.items.filter((i) => i.pcSynced).map((i) => i.dedupId));
  const existing: string[] = [];

  for (const rawId of dedupIds) {
    if (typeof rawId !== 'string') continue;
    const clean = rawId.trim().toLowerCase();
    if (storedSet.has(clean) || fs.existsSync(store.blobPathFor(clean))) {
      existing.push(clean);
    }
  }

  res.json({ existing });
});

app.get('/api/upload/status', requireCompanionAuth, (req: Request, res: Response) => {
  try {
    const dedupId = String(req.query.dedupId ?? '').trim().toLowerCase();
    const uuid = String(req.query.uuid ?? '').trim();

    if (dedupId && fs.existsSync(store.blobPathFor(sanitizeIdentifier(dedupId, 'dedupId')))) {
      res.json({ uploadedChunks: 0, completed: true });
      return;
    }

    let uploadedChunks = 0;
    if (uuid) {
      const tmpDir = store.tmpDirForUpload(uuid);
      if (fs.existsSync(tmpDir)) {
        uploadedChunks = fs
          .readdirSync(tmpDir)
          .filter((name) => /^chunk_\d+\.part$/.test(name)).length;
      }
    }

    res.json({ uploadedChunks, completed: false });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Status check failed.' });
  }
});

app.post('/api/upload/chunk', requireCompanionAuth, async (req: Request, res: Response) => {
  try {
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'Expected raw application/octet-stream chunk body.' });
      return;
    }

    const uploadUuid = String(req.headers['x-upload-uuid'] ?? '');
    const dedupId = String(req.headers['x-dedup-id'] ?? '');
    const blobSha256 = String(req.headers['x-blob-sha256'] ?? '');
    const chunkIndex = Number(req.headers['x-chunk-index'] ?? 0);
    const totalChunks = Number(req.headers['x-total-chunks'] ?? 1);
    const chunkOffset = Number(req.headers['x-chunk-offset'] ?? 0);
    const fileSize = Number(req.headers['x-file-size'] ?? 0);
    const originalFilename = decodeURIComponent(
      String(req.headers['x-original-filename'] ?? `${dedupId}.mxd`)
    );
    const mimeType = String(req.headers['x-mime-type'] ?? 'application/octet-stream');
    const captureTimestamp = Number(req.headers['x-capture-timestamp'] ?? Date.now());
    const rawLat = Number(req.headers['x-latitude']);
    const rawLon = Number(req.headers['x-longitude']);
    const placeName = req.headers['x-place-name']
      ? decodeURIComponent(String(req.headers['x-place-name']))
      : undefined;
    const cameraModel = req.headers['x-camera-model']
      ? decodeURIComponent(String(req.headers['x-camera-model']))
      : undefined;
    const subSecTimeMs = Number(req.headers['x-subsec-ms'] ?? 0) || undefined;
    const width = Number(req.headers['x-width'] ?? 0) || undefined;
    const height = Number(req.headers['x-height'] ?? 0) || undefined;
    const durationMs = Number(req.headers['x-duration-ms'] ?? 0) || undefined;

    const result = await handleAndroidChunkUpload(
      store,
      {
        uploadUuid,
        dedupId,
        blobSha256,
        chunkIndex,
        totalChunks,
        chunkOffset,
        fileSize,
        originalFilename,
        mimeType,
        captureTimestamp,
        latitude: Number.isFinite(rawLat) ? rawLat : null,
        longitude: Number.isFinite(rawLon) ? rawLon : null,
        placeName,
        cameraModel,
        subSecTimeMs,
        width,
        height,
        durationMs,
      },
      req.body
    );

    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Chunk upload failed.',
    });
  }
});

app.post('/api/upload/thumb', requireCompanionAuth, (req: Request, res: Response) => {
  try {
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'Expected raw application/octet-stream thumbnail body.' });
      return;
    }

    const dedupId = sanitizeIdentifier(String(req.headers['x-dedup-id'] ?? ''), 'X-Dedup-Id').toLowerCase();
    const thumbFullPath = store.thumbPathFor(dedupId);
    writeBufferAtomic(thumbFullPath, req.body);

    const db = store.getDatabase();
    const match = db.items.find((i) => i.dedupId === dedupId);
    if (match) {
      match.thumbSizeBytes = req.body.length;
      store.saveDatabase(db);
    }

    res.json({ ok: true, dedupId, thumbSizeBytes: req.body.length });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Thumbnail upload failed.' });
  }
});

app.get('/api/blobs/:dedupId', requireCompanionAuth, (req: Request, res: Response) => {
  try {
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const blobFull = store.blobPathFor(dedupId);
    if (!fs.existsSync(blobFull)) {
      res.status(404).json({ error: 'Blob not found.' });
      return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(blobFull).pipe(res);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid blob request.' });
  }
});

app.get('/api/thumbs/:dedupId', requireCompanionAuth, async (req: Request, res: Response) => {
  try {
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const etag = `"enc-thumb-${dedupId}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    const thumbFull = store.thumbPathFor(dedupId);
    if (!fs.existsSync(thumbFull)) {
      res.status(404).json({ error: 'Thumbnail not found.' });
      return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(thumbFull).pipe(res);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid thumb request.' });
  }
});

app.get('/api/companion/timeline', requireCompanionAuth, (req: Request, res: Response) => {
  purgeExpiredTrashEverywhere(store).catch(() => {});
  const db = store.getDatabase();
  const since = Number(req.query.since ?? 0);
  const etag = `"tl-${db.updatedAt}-${db.items.length}-${since}"`;
  if (req.headers['if-none-match'] === etag) {
    res.setHeader('ETag', etag);
    res.status(304).end();
    return;
  }
  const items = db.items
    .filter((i) => i.trashedAt === null && (!since || (i.importedAt || i.captureTimestamp) >= since || (i.aiIndexedAt ?? 0) >= since))
    .map((i) => ({
      uuid: i.uuid,
      originalFilename: i.originalFilename,
      mimeType: i.mimeType,
      captureTimestamp: i.captureTimestamp,
      importedAt: i.importedAt,
      originalSizeBytes: i.originalSizeBytes,
      encryptedSizeBytes: i.encryptedSizeBytes,
      thumbSizeBytes: i.thumbSizeBytes,
      dedupId: i.dedupId,
      blobSha256: i.blobSha256,
      isVideo: i.isVideo,
      durationMs: i.durationMs,
      width: i.width,
      height: i.height,
      pcSynced: i.pcSynced,
      hfSynced: i.hfSynced,
      latitude: i.latitude ?? null,
      longitude: i.longitude ?? null,
      placeName: i.placeName ?? '',
      cameraModel: i.cameraModel ?? '',
      subSecTimeMs: i.subSecTimeMs ?? 0,
      burstGroupId: i.burstGroupId ?? '',
      aiTags: i.aiTags ?? [],
      aiCaption: i.aiCaption ?? '',
      aiCategory: i.aiCategory ?? '',
      aestheticScore: i.aestheticScore ?? 0.5,
      highlightStartMs: i.highlightStartMs ?? 0,
      highlightEndMs: i.highlightEndMs ?? 0,
      is3DCapable: Boolean(i.is3DCapable),
      subjectBox: i.subjectBox ?? null,
      aiIndexedAt: i.aiIndexedAt ?? null,
    }));
  sendJsonFast(
    req,
    res,
    {
      items,
      deletedDedupIds: store.getDeletedDedupIds(),
      updatedAt: db.updatedAt,
    },
    etag
  );
});

app.post('/api/companion/ai-sync', requireCompanionAuth, (req: Request, res: Response) => {
  try {
    const { updates } = req.body ?? {};
    if (!Array.isArray(updates)) {
      res.status(400).json({ error: 'updates array is required.' });
      return;
    }
    const db = store.getDatabase();
    const byDedup = new Map(db.items.map((i) => [i.dedupId.toLowerCase(), i]));
    let applied = 0;

    for (const u of updates) {
      if (!u || typeof u.dedupId !== 'string') continue;
      const target = byDedup.get(u.dedupId.trim().toLowerCase());
      if (!target) continue;

      if (typeof u.captureTimestamp === 'number' && u.captureTimestamp > 0 && u.captureTimestamp < target.captureTimestamp) {
        target.captureTimestamp = u.captureTimestamp;
      }
      if (typeof u.latitude === 'number' && typeof u.longitude === 'number') {
        target.latitude = u.latitude;
        target.longitude = u.longitude;
      }
      if (typeof u.placeName === 'string' && u.placeName.trim()) {
        target.placeName = u.placeName.trim();
      }
      if (typeof u.cameraModel === 'string' && u.cameraModel.trim()) {
        target.cameraModel = u.cameraModel.trim();
      }
      if (Array.isArray(u.aiTags) && u.aiTags.length > 0) {
        target.aiTags = Array.from(new Set([...target.aiTags, ...u.aiTags.map(String)])).slice(0, 12);
      }
      if (typeof u.aiCaption === 'string' && u.aiCaption.trim()) {
        target.aiCaption = u.aiCaption.trim();
      }
      if (typeof u.aiCategory === 'string' && u.aiCategory.trim()) {
        target.aiCategory = u.aiCategory.trim();
      }
      if (typeof u.aestheticScore === 'number' && Number.isFinite(u.aestheticScore)) {
        target.aestheticScore = u.aestheticScore;
      }
      if (typeof u.highlightStartMs === 'number') {
        target.highlightStartMs = Math.max(0, Math.round(u.highlightStartMs));
      }
      if (typeof u.highlightEndMs === 'number') {
        target.highlightEndMs = Math.max(0, Math.round(u.highlightEndMs));
      }
      if (typeof u.is3DCapable === 'boolean') {
        target.is3DCapable = u.is3DCapable;
      }
      if (Array.isArray(u.subjectBox) && u.subjectBox.length === 4) {
        target.subjectBox = u.subjectBox as [number, number, number, number];
      }
      if (typeof u.aiIndexedAt === 'number') {
        target.aiIndexedAt = u.aiIndexedAt;
      }
      applied++;
    }

    db.items = assignBurstGroups(db.items);
    store.saveDatabase(db);
    res.json({ ok: true, applied });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'AI sync failed.' });
  }
});

app.delete('/api/companion/media/:dedupId', requireCompanionAuth, async (req: Request, res: Response) => {
  try {
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const alsoDeleteHf = req.query.hf !== 'false';
    const result = await deleteMediaEverywhereFromPC(store, [dedupId], { alsoDeleteHf });
    res.json({ ok: true, ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Companion delete failed.' });
  }
});

app.post('/api/companion/delete-batch', requireCompanionAuth, async (req: Request, res: Response) => {
  try {
    const { dedupIds, alsoDeleteHf } = req.body ?? {};
    if (!Array.isArray(dedupIds)) {
      res.status(400).json({ error: 'dedupIds array is required.' });
      return;
    }
    const cleanIds = dedupIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const result = await deleteMediaEverywhereFromPC(store, cleanIds, {
      alsoDeleteHf: alsoDeleteHf !== false,
    });
    res.json({ ok: true, ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Companion batch delete failed.' });
  }
});

app.get('/api/companion/profile', requireCompanionAuth, (_req: Request, res: Response) => {
  const db = store.getDatabase();
  res.json({
    updatedAt: db.customizationUpdatedAt ?? 0,
    bundleJson: db.customizationBundleJson ?? '',
  });
});

app.put('/api/companion/profile', requireCompanionAuth, (req: Request, res: Response) => {
  try {
    const { updatedAt, bundleJson } = req.body ?? {};
    if (typeof bundleJson !== 'string' || bundleJson.length > 250_000) {
      res.status(400).json({ error: 'Valid bundleJson string (<=250KB) is required.' });
      return;
    }
    const db = store.getDatabase();
    const incomingTs = typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : Date.now();
    if (!db.customizationUpdatedAt || incomingTs >= db.customizationUpdatedAt) {
      db.customizationUpdatedAt = incomingTs;
      db.customizationBundleJson = bundleJson;
      store.saveDatabase(db);
    }
    res.json({
      ok: true,
      updatedAt: db.customizationUpdatedAt ?? incomingTs,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Profile save failed.' });
  }
});

// =========================================================================
// 2. Auth, Web Gallery & Settings Endpoints
// =========================================================================

app.get('/api/auth/status', (_req: Request, res: Response) => {
  res.json(store.getHealth());
});

app.post('/api/auth/setup', async (req: Request, res: Response) => {
  try {
    const { passphrase, confirmPassphrase, saltHex, includeSamples } = req.body ?? {};
    if (typeof passphrase !== 'string' || passphrase.length < 4) {
      res.status(400).json({ error: 'Master Passphrase must be at least 4 characters.' });
      return;
    }
    if (passphrase !== confirmPassphrase) {
      res.status(400).json({ error: 'Passphrases do not match.' });
      return;
    }

    const { sessionToken } = store.setupVault(
      passphrase,
      typeof saltHex === 'string' ? saltHex : undefined
    );

    if (includeSamples) {
      await importSampleEncryptedMedia(store);
    }

    res.status(201).json({
      sessionToken,
      health: store.getHealth(),
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Failed to initialize vault.',
    });
  }
});

app.post('/api/auth/unlock', (req: Request, res: Response) => {
  try {
    const { passphrase } = req.body ?? {};
    if (typeof passphrase !== 'string' || !passphrase) {
      res.status(400).json({ error: 'Master Passphrase is required.' });
      return;
    }
    const { sessionToken } = store.unlock(passphrase);
    store.purgeExpiredTrash();
    triggerAutoHfDiscovery(store);
    syncWithEdgeD1(store).catch(() => {});
    res.json({
      sessionToken,
      health: store.getHealth(),
    });
  } catch (err) {
    res.status(401).json({
      error: err instanceof Error ? err.message : 'Unlock failed.',
    });
  }
});

app.post('/api/auth/lock', requireBrowserUnlocked, (_req: Request, res: Response) => {
  store.lock();
  res.json({ locked: true, health: store.getHealth() });
});

function detectLanIpv4(): string | null {
  const nets = os.networkInterfaces();
  const candidates: Array<{ name: string; address: string }> = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const net of addrs ?? []) {
      if (net.family === 'IPv4' && !net.internal) {
        candidates.push({ name, address: net.address });
      }
    }
  }
  const preferred = candidates.find(
    (c) =>
      /wi-?fi|ethernet|wlan/i.test(c.name) &&
      (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(c.address))
  );
  return preferred?.address ?? candidates[0]?.address ?? null;
}

app.get('/api/settings', requireBrowserUnlocked, (req: Request, res: Response) => {
  const db = store.getDatabase();
  const meta = store.getKeyMeta()!;
  const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
  const rawHost = (req.headers['x-forwarded-host'] as string) || req.headers.host || 'localhost:4800';
  let effectiveHost = rawHost;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(rawHost)) {
    const lanIp = detectLanIpv4();
    if (lanIp) {
      const portPart = rawHost.includes(':') ? rawHost.slice(rawHost.indexOf(':')) : '';
      effectiveHost = `${lanIp}${portPart}`;
    }
  }
  const pcUrl =
    process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL'
      ? process.env.APP_URL
      : `${proto}://${effectiveHost}`;

  const pairingPayload: VaultPairingPayload = {
    pcUrl,
    pcToken: db.config.pcToken,
    saltHex: meta.saltHex,
    kdf: 'pbkdf2',
    pbkdf2Iterations: meta.pbkdf2Iterations,
    hfEndpoint: db.config.hfEndpoint,
    hfBucket: db.config.hfBucket,
    hfPrefix: db.config.hfPrefix,
    hfRegion: db.config.hfRegion,
    hfAccessKey: db.config.hfAccessKey,
    hfSecretKey: db.config.hfSecretKey,
    githubOwner: db.config.githubOwner,
    githubRepo: db.config.githubRepo,
    githubBranch: db.config.githubBranch,
    githubManifestPath: db.config.githubManifestPath,
    githubPat: db.config.githubPat,
    aiEnabled: db.config.aiEnabled !== false,
    aiApiBaseUrl: db.config.aiApiBaseUrl || DEFAULT_AI_BASE_URL,
    aiApiKey: db.config.aiApiKey || '',
    aiModel: db.config.aiModel || DEFAULT_AI_MODEL,
    otaUrl: db.config.otaServerUrl || DEFAULT_PC_OTA_SERVER_URL,
    otaAccessKey: db.config.otaAccessKey || '',
    edgeUrl: db.config.edgeServerUrl || DEFAULT_EDGE_SERVER_URL,
    edgeToken: db.config.edgeToken || '',
    renderBackupUrl: db.config.renderBackupUrl || '',
  };

  res.json({
    config: {
      autoLockMinutes: db.config.autoLockMinutes,
      pcToken: db.config.pcToken,
      hfEndpoint: db.config.hfEndpoint,
      hfBucket: db.config.hfBucket,
      hfPrefix: db.config.hfPrefix,
      hfRegion: db.config.hfRegion,
      hfAccessKey: db.config.hfAccessKey,
      hasHfSecretKey: Boolean(db.config.hfSecretKey),
      githubOwner: db.config.githubOwner,
      githubRepo: db.config.githubRepo,
      githubBranch: db.config.githubBranch,
      githubManifestPath: db.config.githubManifestPath,
      hasGithubPat: Boolean(db.config.githubPat),
      aiEnabled: db.config.aiEnabled !== false,
      aiApiBaseUrl: db.config.aiApiBaseUrl || DEFAULT_AI_BASE_URL,
      aiModel: db.config.aiModel || DEFAULT_AI_MODEL,
      hasAiApiKey: Boolean(db.config.aiApiKey?.trim() || process.env.AI_API_KEY),
      otaServerUrl: db.config.otaServerUrl || DEFAULT_PC_OTA_SERVER_URL,
      hasOtaAccessKey: Boolean(db.config.otaAccessKey),
      autoCheckUpdates: db.config.autoCheckUpdates !== false,
      edgeServerUrl: db.config.edgeServerUrl || DEFAULT_EDGE_SERVER_URL,
      hasEdgeToken: Boolean(db.config.edgeToken?.trim() || process.env.EDGE_TOKEN),
      renderBackupUrl: db.config.renderBackupUrl || '',
    },
    pairingPayload,
  });
});

app.get('/api/companion/ai-config', requireCompanionAuth, (_req: Request, res: Response) => {
  const db = store.getDatabase();
  res.json({
    aiEnabled: db.config.aiEnabled !== false,
    aiApiBaseUrl: db.config.aiApiBaseUrl || DEFAULT_AI_BASE_URL,
    aiModel: db.config.aiModel || DEFAULT_AI_MODEL,
    aiApiKey: db.config.aiApiKey || '',
  });
});

app.put('/api/settings', requireBrowserUnlocked, (req: Request, res: Response) => {
  try {
    const body = req.body as Partial<VaultConfig>;
    const db = store.getDatabase();

    if (typeof body.autoLockMinutes === 'number' && Number.isFinite(body.autoLockMinutes)) {
      db.config.autoLockMinutes = Math.min(240, Math.max(1, Math.round(body.autoLockMinutes)));
    }
    if (typeof body.pcToken === 'string') {
      db.config.pcToken = body.pcToken.trim();
    }
    if (typeof body.hfEndpoint === 'string') {
      db.config.hfEndpoint = body.hfEndpoint.trim() || 'https://s3.hf.co';
    }
    if (typeof body.hfBucket === 'string') db.config.hfBucket = body.hfBucket.trim();
    if (typeof body.hfPrefix === 'string') db.config.hfPrefix = body.hfPrefix.trim();
    if (typeof body.hfRegion === 'string') db.config.hfRegion = body.hfRegion.trim() || 'us-east-1';
    if (typeof body.hfAccessKey === 'string') db.config.hfAccessKey = body.hfAccessKey.trim();
    if (typeof body.hfSecretKey === 'string' && body.hfSecretKey.trim()) {
      db.config.hfSecretKey = body.hfSecretKey.trim();
    }

    if (typeof body.githubOwner === 'string') db.config.githubOwner = body.githubOwner.trim();
    if (typeof body.githubRepo === 'string') db.config.githubRepo = body.githubRepo.trim();
    if (typeof body.githubBranch === 'string') db.config.githubBranch = body.githubBranch.trim() || 'main';
    if (typeof body.githubManifestPath === 'string') {
      db.config.githubManifestPath = body.githubManifestPath.trim() || 'manifest.enc';
    }
    if (typeof body.githubPat === 'string' && body.githubPat.trim()) {
      db.config.githubPat = body.githubPat.trim();
    }

    if (typeof body.aiEnabled === 'boolean') db.config.aiEnabled = body.aiEnabled;
    if (typeof body.aiApiBaseUrl === 'string' && body.aiApiBaseUrl.trim()) {
      db.config.aiApiBaseUrl = body.aiApiBaseUrl.trim().replace(/\/+$/, '');
    }
    if (typeof body.aiModel === 'string' && body.aiModel.trim()) {
      db.config.aiModel = body.aiModel.trim();
    }
    if (typeof body.aiApiKey === 'string' && body.aiApiKey.trim()) {
      db.config.aiApiKey = body.aiApiKey.trim();
    }

    if (typeof body.otaServerUrl === 'string' && body.otaServerUrl.trim()) {
      db.config.otaServerUrl = sanitizeOtaFeedOrigin(body.otaServerUrl);
    }
    if (typeof body.otaAccessKey === 'string' && body.otaAccessKey.trim()) {
      db.config.otaAccessKey = body.otaAccessKey.trim();
    }
    if (typeof body.autoCheckUpdates === 'boolean') {
      db.config.autoCheckUpdates = body.autoCheckUpdates;
    }
    if (typeof body.edgeServerUrl === 'string' && body.edgeServerUrl.trim()) {
      db.config.edgeServerUrl = body.edgeServerUrl.trim().replace(/\/+$/, '');
    }
    if (typeof body.edgeToken === 'string' && body.edgeToken.trim()) {
      db.config.edgeToken = body.edgeToken.trim();
    }
    if (typeof body.renderBackupUrl === 'string') {
      db.config.renderBackupUrl = body.renderBackupUrl.trim().replace(/\/+$/, '');
    }

    store.saveDatabase(db);
    triggerAutoHfDiscovery(store);
    res.json({ ok: true, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid settings.' });
  }
});

app.get('/api/timeline', requireBrowserUnlocked, (req: Request, res: Response) => {
  store.purgeExpiredTrash();
  const db = store.getDatabase();
  const etag = `"web-tl-${db.updatedAt}-${db.items.length}"`;
  sendJsonFast(
    req,
    res,
    {
      items: db.items,
      albums: db.albums,
      health: store.getHealth(),
    },
    etag
  );
});

app.post('/api/web-upload', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'Expected raw application/octet-stream file body.' });
      return;
    }

    const originalFilename = decodeURIComponent(
      String(req.headers['x-original-filename'] ?? 'upload.bin')
    );
    const mimeType = String(req.headers['x-mime-type'] ?? 'application/octet-stream');
    const captureTimestamp = Number(req.headers['x-capture-timestamp'] ?? Date.now());
    const albumsHeader = String(req.headers['x-albums'] ?? '');
    const albums = albumsHeader
      ? albumsHeader.split(',').map((a) => decodeURIComponent(a.trim())).filter(Boolean)
      : [];

    const result = await ingestWebPlaintext(store, {
      plaintextBuffer: req.body,
      originalFilename,
      mimeType,
      captureTimestamp,
      albums,
    });

    if ('duplicate' in result) {
      res.status(409).json({
        duplicate: true,
        message: `Duplicate file skipped (${result.existing.originalFilename} already vaulted).`,
        existing: result.existing,
      });
      return;
    }

    res.status(201).json({
      item: result.item,
      health: store.getHealth(),
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Web upload encryption failed.',
    });
  }
});

app.get('/api/media/:dedupId/thumb', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const masterKey = store.getMasterKey();
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const etag = `"thumb-${dedupId}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }

    const cached = getCachedThumb(dedupId);
    if (cached) {
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('X-Vault-Cache', 'HIT');
      res.send(cached.buf);
      return;
    }

    const item = store.getItemByDedupId(dedupId);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    const thumbFull = store.thumbPathFor(dedupId);
    const blobFull = store.blobPathFor(dedupId);
    const targetPath = fs.existsSync(thumbFull) ? thumbFull : blobFull;

    if (!fs.existsSync(targetPath)) {
      res.status(404).json({ error: 'Encrypted media file missing on disk.' });
      return;
    }

    const encrypted = await fs.promises.readFile(targetPath);
    const plaintext = decryptMxdBuffer(encrypted, masterKey);

    const isSvg =
      item.isVideo &&
      targetPath === thumbFull &&
      plaintext.subarray(0, 5).toString('utf8').includes('<svg');

    const contentType = isSvg ? 'image/svg+xml' : item.isVideo ? 'image/jpeg' : item.mimeType;
    setCachedThumb(dedupId, plaintext, contentType);
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Vault-Cache', 'MISS');
    res.send(plaintext);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to decrypt thumbnail.',
    });
  }
});

app.get('/api/media/:dedupId/stream', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const masterKey = store.getMasterKey();
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    let item = store.getItemByDedupId(dedupId);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    let plaintext = getCachedVideo(dedupId);
    if (!plaintext) {
      const blobFull = store.blobPathFor(dedupId);
      if (!fs.existsSync(blobFull)) {
        if (item.hfSynced) {
          const ensured = await ensureBlobLocal(store, dedupId);
          item = ensured.item;
        } else {
          res.status(404).json({ error: 'Encrypted blob missing on disk.' });
          return;
        }
      }

      const encrypted = await fs.promises.readFile(blobFull);
      plaintext = decryptMxdBuffer(encrypted, masterKey);
      setCachedVideo(dedupId, plaintext);
    }
    const totalLength = plaintext.length;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', item.mimeType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    if (req.query.download === '1') {
      const safeName = item.originalFilename.replace(/["\r\n]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    }

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${totalLength}`).end();
        return;
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(totalLength - 1, parseInt(match[2], 10)) : totalLength - 1;

      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalLength) {
        res.status(416).setHeader('Content-Range', `bytes */${totalLength}`).end();
        return;
      }

      const chunk = plaintext.subarray(start, end + 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalLength}`);
      res.setHeader('Content-Length', chunk.length);
      res.send(chunk);
      return;
    }

    res.setHeader('Content-Length', totalLength);
    res.send(plaintext);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to decrypt media stream.',
    });
  }
});

/**
 * Downloads a normal, decrypted copy of a media item. Requires the Master
 * Passphrase again even when the browser session is already unlocked.
 */
app.post('/api/media/:dedupId/export', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const { passphrase } = req.body ?? {};
    if (typeof passphrase !== 'string' || !passphrase) {
      res.status(400).json({ error: 'Master Passphrase is required to download.' });
      return;
    }
    if (!store.verifyPassphrase(passphrase)) {
      res.status(401).json({ error: 'Incorrect Master Passphrase.' });
      return;
    }

    const masterKey = store.getMasterKey();
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const db = store.getDatabase();
    let item = db.items.find((i) => i.dedupId === dedupId);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    const blobFull = store.blobPathFor(dedupId);
    if (!fs.existsSync(blobFull)) {
      if (item.hfSynced) {
        const ensured = await ensureBlobLocal(store, dedupId);
        item = ensured.item;
      } else {
        res.status(404).json({ error: 'Encrypted blob missing on disk.' });
        return;
      }
    }

    const encrypted = fs.readFileSync(blobFull);
    const plaintext = decryptMxdBuffer(encrypted, masterKey);

    const safeName = item.originalFilename.replace(/["\r\n]/g, '_');
    res.setHeader('Content-Type', item.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Content-Length', plaintext.length);
    res.setHeader('Cache-Control', 'no-store');
    res.send(plaintext);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to decrypt media for download.',
    });
  }
});

app.patch('/api/media/:dedupId', requireBrowserUnlocked, (req: Request, res: Response) => {
  try {
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const db = store.getDatabase();
    const item = db.items.find((i) => i.dedupId === dedupId);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    const { favorite, albums, action, originalFilename } = req.body ?? {};

    if (action === 'trash') {
      const updated = store.moveItemToTrash(dedupId);
      res.json({ item: updated, health: store.getHealth() });
      return;
    }
    if (action === 'restore') {
      const updated = store.restoreItemFromTrash(dedupId);
      res.json({ item: updated, health: store.getHealth() });
      return;
    }

    if (typeof favorite === 'boolean') item.favorite = favorite;
    if (Array.isArray(albums)) {
      item.albums = Array.from(new Set(albums.map((a) => String(a).trim()).filter(Boolean)));
      for (const a of item.albums) {
        if (!db.albums.includes(a)) db.albums.push(a);
      }
    }
    if (typeof originalFilename === 'string' && originalFilename.trim()) {
      item.originalFilename = path.basename(originalFilename.trim());
    }

    store.saveDatabase(db);
    res.json({ item, albums: db.albums, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed.' });
  }
});

app.delete('/api/media/:dedupId', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const result = await deleteMediaEverywhereFromPC(store, [dedupId], { alsoDeleteHf: true });
    res.json({ deleted: true, ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Delete failed.' });
  }
});

app.post('/api/media/delete-batch', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const { dedupIds } = req.body ?? {};
    if (!Array.isArray(dedupIds) || dedupIds.length === 0) {
      res.status(400).json({ error: 'Non-empty dedupIds array is required.' });
      return;
    }
    const cleanIds = dedupIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const result = await deleteMediaEverywhereFromPC(store, cleanIds, { alsoDeleteHf: true });
    res.json({ deleted: true, ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Batch delete failed.' });
  }
});

async function indexSingleItemWithAi(dedupId: string) {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();
  const item = db.items.find((i) => i.dedupId === dedupId);
  if (!item) throw new Error('Media item not found.');

  let frames: Array<{ timestampMs?: number; buffer: Buffer }> = [];
  if (item.isVideo) {
    const blobPath = store.blobPathFor(dedupId);
    if (fs.existsSync(blobPath)) {
      const tmpVid = path.join(store.tmpDir, `ai_vid_${dedupId.slice(0, 12)}.mp4`);
      fs.mkdirSync(store.tmpDir, { recursive: true });
      fs.writeFileSync(tmpVid, decryptMxdBuffer(fs.readFileSync(blobPath), masterKey));
      try {
        frames = await sampleVideoKeyframesFfmpeg(tmpVid, store.tmpDir, item.durationMs);
      } finally {
        try {
          if (fs.existsSync(tmpVid)) fs.unlinkSync(tmpVid);
        } catch {
          // ignore
        }
      }
    }
    if (frames.length === 0) {
      const thumbPath = store.thumbPathFor(dedupId);
      if (fs.existsSync(thumbPath)) {
        const plainThumb = decryptMxdBuffer(fs.readFileSync(thumbPath), masterKey);
        if (!plainThumb.subarray(0, 5).toString('utf8').includes('<svg')) {
          frames = [{ timestampMs: 0, buffer: plainThumb }];
        }
      }
    }
  } else {
    const thumbPath = store.thumbPathFor(dedupId);
    const blobPath = store.blobPathFor(dedupId);
    const targetPath = fs.existsSync(thumbPath) ? thumbPath : blobPath;
    if (fs.existsSync(targetPath)) {
      frames = [{ buffer: decryptMxdBuffer(fs.readFileSync(targetPath), masterKey) }];
    }
  }

  if (frames.length === 0) {
    throw new Error('Encrypted media frame not available for AI indexing.');
  }

  const metadata = await generateMediaAiMetadata(
    frames,
    !item.isVideo ? item.mimeType : 'image/jpeg',
    item.originalFilename,
    {
      config: db.config,
      isVideo: item.isVideo,
      durationMs: item.durationMs,
      placeName: item.placeName,
    }
  );

  const freshDb = store.getDatabase();
  const target = freshDb.items.find((i) => i.dedupId === dedupId)!;
  target.aiCategory = metadata.category;
  target.aiCaption = metadata.caption;
  target.aiTags = Array.from(new Set([...target.aiTags, ...metadata.tags])).slice(0, 12);
  target.aestheticScore = metadata.aestheticScore;
  target.is3DCapable = metadata.is3DCapable;
  target.subjectBox = metadata.subjectBox;
  target.highlightStartMs = metadata.highlightStartMs;
  target.highlightEndMs = metadata.highlightEndMs;
  target.aiIndexedAt = Date.now();
  store.saveDatabase(freshDb);
  return target;
}

app.post('/api/media/:dedupId/ai-tag', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const target = await indexSingleItemWithAi(dedupId);
    res.json({ item: target });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'AI metadata tagging failed.',
    });
  }
});

app.post('/api/metadata/backfill', requireBrowserUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await backfillVaultMetadata(store);
    res.json({ ok: true, ...result, health: store.getHealth() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Metadata backfill failed.' });
  }
});

app.post('/api/ai/test', requireBrowserUnlocked, async (_req: Request, res: Response) => {
  try {
    const db = store.getDatabase();
    const result = await testNemotronConnection(db.config);
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'AI endpoint test failed.' });
  }
});

app.post('/api/ai/index-batch', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(25, Math.max(1, Number(req.body?.limit ?? 10)));
    const db = store.getDatabase();
    const targets = db.items
      .filter((i) => i.trashedAt === null && !i.aiIndexedAt)
      .slice(0, limit);

    let indexed = 0;
    const errors: string[] = [];
    for (const item of targets) {
      try {
        await indexSingleItemWithAi(item.dedupId);
        indexed++;
      } catch (err) {
        errors.push(`${item.originalFilename}: ${err instanceof Error ? err.message : 'Failed'}`);
      }
    }
    res.json({
      indexed,
      remaining: Math.max(
        0,
        store.getDatabase().items.filter((i) => i.trashedAt === null && !i.aiIndexedAt).length
      ),
      errors,
    });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Batch AI indexing failed.' });
  }
});

app.post('/api/ai/search', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const query = String(req.body?.query ?? '').trim();
    const db = store.getDatabase();
    const knownTags = Array.from(
      new Set(db.items.flatMap((i) => [...i.aiTags, i.aiCategory ?? '', i.placeName ?? '']).filter(Boolean))
    );
    const expanded = await expandNaturalSearchQuery(db.config, query, knownTags);
    res.json(expanded);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'AI search failed.' });
  }
});

app.get('/api/memories', requireBrowserUnlocked, (_req: Request, res: Response) => {
  const db = store.getDatabase();
  const memories = buildMemoryClusters(db.items);
  res.json({ memories, tracks: MUSIC_TRACKS });
});

app.post('/api/memories/edl', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const { dedupIds, title, prompt, trackId } = req.body ?? {};
    const db = store.getDatabase();
    const idSet = Array.isArray(dedupIds)
      ? new Set(dedupIds.map((x) => String(x).trim().toLowerCase()))
      : null;
    const candidates = db.items.filter(
      (i) => i.trashedAt === null && (!idSet || idSet.has(i.dedupId.toLowerCase()))
    );
    const edl = await generateDirectorEdlWithNemotron(db.config, candidates, {
      title: typeof title === 'string' ? title : undefined,
      prompt: typeof prompt === 'string' ? prompt : undefined,
      trackId: typeof trackId === 'string' && trackId in MUSIC_TRACKS ? (trackId as TrackId) : undefined,
    });
    res.json({ edl });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to build reel EDL.' });
  }
});

app.post('/api/memories/export-mp4', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const { dedupIds, title, prompt, trackId, edl: providedEdl } = req.body ?? {};
    const db = store.getDatabase();
    let edl: AiDirectorEdl;
    if (providedEdl && Array.isArray(providedEdl.clips)) {
      edl = providedEdl as AiDirectorEdl;
    } else {
      const idSet = Array.isArray(dedupIds)
        ? new Set(dedupIds.map((x) => String(x).trim().toLowerCase()))
        : null;
      const candidates = db.items.filter(
        (i) => i.trashedAt === null && (!idSet || idSet.has(i.dedupId.toLowerCase()))
      );
      edl = await generateDirectorEdlWithNemotron(db.config, candidates, {
        title: typeof title === 'string' ? title : undefined,
        prompt: typeof prompt === 'string' ? prompt : undefined,
        trackId: typeof trackId === 'string' && trackId in MUSIC_TRACKS ? (trackId as TrackId) : undefined,
      });
    }
    const item = await renderAndVaultHighlightReel(store, edl);
    res.status(201).json({ item, edl, health: store.getHealth() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'MP4 reel export failed.' });
  }
});

app.get('/api/audio/:trackFile', (req: Request, res: Response) => {
  const raw = String(req.params.trackFile ?? 'song_sunflower').replace(/\.(mp3|wav)$/i, '');
  const cleanId = (raw in MUSIC_TRACKS ? raw : 'song_sunflower') as TrackId;
  const resolved = resolveTrackAudioBytes(cleanId);
  res.setHeader('Content-Type', resolved.contentType);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(resolved.buffer);
});

app.post('/api/scrubber/run', requireBrowserUnlocked, async (_req: Request, res: Response) => {
  try {
    const report = await runBitRotScrubber(store);
    res.json({ report, health: store.getHealth() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Scrubber failed.' });
  }
});

app.post('/api/scrubber/repair/:dedupId', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const item = await restoreBlobFromHF(store, dedupId);
    res.json({ item, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Auto-repair from Hugging Face Bucket failed.',
    });
  }
});

app.post('/api/sync/hf', requireBrowserUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await syncAllPendingToHF(store);
    res.json({ ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'HF Bucket sync failed.' });
  }
});

app.get('/api/sync/hf/status', requireBrowserUnlocked, (_req: Request, res: Response) => {
  res.json({
    status: getHfPullStatus(store),
    health: store.getHealth(),
  });
});

app.post('/api/sync/hf/restore', requireBrowserUnlocked, async (req: Request, res: Response) => {
  req.setTimeout(10 * 60 * 1000);
  res.setTimeout(10 * 60 * 1000);
  try {
    const result = await startThumbnailsFirstHfPull(store);
    res.json({
      restored: result.indexed,
      indexed: result.indexed,
      totalRemote: result.totalRemote,
      skippedExisting: result.skippedExisting,
      backgroundRunning: result.backgroundRunning,
      status: result.status,
      errors: result.status.errors,
      health: store.getHealth(),
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'HF Bucket restore failed.' });
  }
});

app.get('/api/sync/edge/status', requireBrowserUnlocked, (_req: Request, res: Response) => {
  res.json({ status: getEdgeSyncStatus(store), health: store.getHealth() });
});

app.post('/api/sync/edge', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const syncHf = Boolean(req.body?.syncHf);
    const status = await syncWithEdgeD1(store, { syncHf });
    res.json({ ok: !status.lastError, status, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Edge D1 sync failed.' });
  }
});

app.post('/api/sync/github', requireBrowserUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await syncEncryptedLedgerWithGitHub(store);
    res.json({ ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub ledger sync failed.' });
  }
});

app.post('/api/sync/github/restore', requireBrowserUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await restoreIndexFromGitHubLedger(store);
    res.json({ ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub ledger restore failed.' });
  }
});

app.post('/api/samples/import', requireBrowserUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await importSampleEncryptedMedia(store);
    res.json({ ...result, health: store.getHealth() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to import samples.' });
  }
});

// =========================================================================
// 3. Windows PC Desktop App Auto-Updater (Vercel OTA -> GitHub Releases)
// =========================================================================

app.get('/api/ota/status', (req: Request, res: Response) => {
  if (!store.isUnlocked() && !isLoopbackRequest(req)) {
    res.status(401).json({ error: 'Vault is locked.' });
    return;
  }
  res.json(otaManager.getStatus(getSafeOtaConfig()));
});

app.put('/api/ota/config', requireBrowserUnlocked, (req: Request, res: Response) => {
  try {
    const { otaServerUrl, otaAccessKey, autoCheckUpdates } = (req.body ?? {}) as {
      otaServerUrl?: string;
      otaAccessKey?: string;
      autoCheckUpdates?: boolean;
    };
    const db = store.getDatabase();
    if (typeof otaServerUrl === 'string') {
      db.config.otaServerUrl = sanitizeOtaFeedOrigin(otaServerUrl);
    }
    if (typeof otaAccessKey === 'string' && otaAccessKey.trim()) {
      db.config.otaAccessKey = otaAccessKey.trim();
    }
    if (typeof autoCheckUpdates === 'boolean') {
      db.config.autoCheckUpdates = autoCheckUpdates;
    }
    store.saveDatabase(db);
    res.json({ ok: true, status: otaManager.getStatus(db.config) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid OTA config.' });
  }
});

app.post('/api/ota/check', async (req: Request, res: Response) => {
  if (!store.isUnlocked() && !isLoopbackRequest(req)) {
    res.status(401).json({ error: 'Vault is locked.' });
    return;
  }
  try {
    const result = await otaManager.checkForUpdate(getSafeOtaConfig());
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'OTA update check failed.',
      status: otaManager.getStatus(getSafeOtaConfig()),
    });
  }
});

app.post('/api/ota/install', async (req: Request, res: Response) => {
  if (!store.isUnlocked() && !isLoopbackRequest(req)) {
    res.status(401).json({ error: 'Vault is locked.' });
    return;
  }
  try {
    const cfg = getSafeOtaConfig();
    const status = await otaManager.downloadAndInstall(cfg, store.tmpDir, shutdownHandler);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'PC OTA download/install failed.',
      status: otaManager.getStatus(getSafeOtaConfig()),
    });
  }
});

export async function startVaultServer(options?: {
  port?: number;
  host?: string;
}): Promise<{ port: number; server: ReturnType<typeof app.listen> }> {
  const port = Number(options?.port ?? process.env.PORT ?? 3000);
  const host = options?.host || '0.0.0.0';
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = resolveAppAssetPath('dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return await new Promise((resolve) => {
    const httpServer = app.listen(port, host, () => {
      console.log(
        `MAXXENDATA PC Vault (${SERVER_VERSION}) listening on http://${host}:${port} | Root: ${store.rootDir} (${store.environment})`
      );
      resolve({ port, server: httpServer });
    });
  });
}

if (process.env.MAXXENDATA_NO_AUTOSTART !== '1') {
  startVaultServer().catch((err) => {
    console.error('Failed to start MAXXENDATA PC Vault server:', err);
    process.exit(1);
  });
}
