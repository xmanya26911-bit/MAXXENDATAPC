import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { generateMediaAiMetadata } from './src/server/ai';
import { decryptMxdBuffer } from './src/server/crypto';
import {
  handleAndroidChunkUpload,
  importSampleEncryptedMedia,
  ingestWebPlaintext,
} from './src/server/ingest';
import { sanitizeIdentifier } from './src/server/paths';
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
import type { VaultConfig, VaultPairingPayload } from './src/types/vault';

const app = express();
const store = new VaultStore();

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

app.get('/api/thumbs/:dedupId', requireCompanionAuth, (req: Request, res: Response) => {
  try {
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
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

app.get('/api/companion/timeline', requireCompanionAuth, (_req: Request, res: Response) => {
  purgeExpiredTrashEverywhere(store).catch(() => {});
  const db = store.getDatabase();
  const items = db.items
    .filter((i) => i.trashedAt === null)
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
    }));
  res.json({
    items,
    deletedDedupIds: store.getDeletedDedupIds(),
  });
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
    },
    pairingPayload,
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

    store.saveDatabase(db);
    triggerAutoHfDiscovery(store);
    res.json({ ok: true, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid settings.' });
  }
});

app.get('/api/timeline', requireBrowserUnlocked, (_req: Request, res: Response) => {
  store.purgeExpiredTrash();
  const db = store.getDatabase();
  res.json({
    items: db.items,
    albums: db.albums,
    health: store.getHealth(),
  });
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

app.get('/api/media/:dedupId/thumb', requireBrowserUnlocked, (req: Request, res: Response) => {
  try {
    const masterKey = store.getMasterKey();
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const db = store.getDatabase();
    const item = db.items.find((i) => i.dedupId === dedupId);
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

    const encrypted = fs.readFileSync(targetPath);
    const plaintext = decryptMxdBuffer(encrypted, masterKey);

    const isSvg =
      item.isVideo &&
      targetPath === thumbFull &&
      plaintext.subarray(0, 5).toString('utf8').includes('<svg');

    res.setHeader('Content-Type', isSvg ? 'image/svg+xml' : item.isVideo ? 'image/jpeg' : item.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=300');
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

app.post('/api/media/:dedupId/ai-tag', requireBrowserUnlocked, async (req: Request, res: Response) => {
  try {
    const masterKey = store.getMasterKey();
    const dedupId = sanitizeIdentifier(String(req.params.dedupId), 'dedupId').toLowerCase();
    const db = store.getDatabase();
    const item = db.items.find((i) => i.dedupId === dedupId);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    const targetPath = !item.isVideo ? store.blobPathFor(dedupId) : store.thumbPathFor(dedupId);
    if (!fs.existsSync(targetPath)) {
      res.status(404).json({ error: 'Encrypted media file not found.' });
      return;
    }

    const encrypted = fs.readFileSync(targetPath);
    const plaintext = decryptMxdBuffer(encrypted, masterKey);

    const metadata = await generateMediaAiMetadata(
      plaintext,
      !item.isVideo ? item.mimeType : 'image/jpeg',
      item.originalFilename
    );

    const freshDb = store.getDatabase();
    const target = freshDb.items.find((i) => i.dedupId === dedupId)!;
    target.aiCategory = metadata.category;
    target.aiCaption = metadata.caption;
    target.aiTags = Array.from(new Set([...target.aiTags, ...metadata.tags]));
    store.saveDatabase(freshDb);

    res.json({ item: target });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'AI metadata tagging failed.',
    });
  }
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

async function startServer(): Promise<void> {
  const port = Number(process.env.PORT || 3000);
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(
      `MAXXENDATA PC Vault (${SERVER_VERSION}) listening on http://0.0.0.0:${port} | Root: ${store.rootDir} (${store.environment})`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start MAXXENDATA PC Vault server:', err);
  process.exit(1);
});