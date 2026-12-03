import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { generateMediaAiMetadata } from './src/server/ai';
import { decryptMxdBuffer } from './src/server/crypto';
import { importSampleEncryptedMedia, ingestUploadedFile } from './src/server/ingest';
import { safeResolveInside } from './src/server/paths';
import { runBitRotScrubber } from './src/server/scrubber';
import { SERVER_VERSION, VaultStore } from './src/server/store';
import {
  pushEncryptedLedgerToGitHub,
  restoreBlobFromHF,
  restoreIndexFromGitHubLedger,
  restoreMissingFromHF,
  syncAllPendingToHF,
} from './src/server/sync';
import type { AndroidPairingPayload, VaultConfig } from './src/types/vault';

const app = express();
const store = new VaultStore();

// Periodic 60-day trash cleanup and temp directory maintenance
setInterval(() => {
  try {
    store.purgeExpiredTrash();
    store.cleanStaleTempFiles();
  } catch {
    // ignore background cleanup errors
  }
}, 15 * 60 * 1000);

// Raw binary chunk parser for resumable Android & PC chunked uploads
app.use('/api/upload/chunk', express.raw({ type: 'application/octet-stream', limit: '64mb' }));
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

function requireUnlocked(req: Request, res: Response, next: NextFunction): void {
  if (!store.isInitialized()) {
    res.status(401).json({ error: 'Vault not initialized.' });
    return;
  }
  if (!store.isUnlocked()) {
    res.status(401).json({ error: 'Vault is locked. Unlock with Master Passphrase.' });
    return;
  }
  const token = extractToken(req);
  if (!store.validateAuthToken(token)) {
    res.status(401).json({ error: 'Invalid or expired vault session token.' });
    return;
  }
  next();
}

// 1. Health & Auth Endpoints
app.get('/api/health', (_req: Request, res: Response) => {
  const health = store.getHealth();
  res.json({
    ...health,
    status: 'ok',
    version: SERVER_VERSION,
  });
});

app.get('/api/auth/status', (_req: Request, res: Response) => {
  const health = store.getHealth();
  res.json(health);
});

app.post('/api/auth/setup', async (req: Request, res: Response) => {
  try {
    const { passphrase, confirmPassphrase, importedSaltBase64, includeSamples } = req.body ?? {};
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
      typeof importedSaltBase64 === 'string' ? importedSaltBase64 : undefined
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

app.post('/api/auth/lock', requireUnlocked, (_req: Request, res: Response) => {
  store.lock();
  res.json({ locked: true, health: store.getHealth() });
});

// 2. Settings & Android QR Pairing
app.get('/api/settings', requireUnlocked, (req: Request, res: Response) => {
  const db = store.getDatabase();
  const meta = store.getKeyMeta()!;
  const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || 'localhost:4800';
  const serverUrl = process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL'
    ? process.env.APP_URL
    : `${proto}://${host}`;

  const pairingPayload: AndroidPairingPayload = {
    serverUrl,
    vaultId: meta.vaultId,
    kdfSalt: meta.saltBase64,
    kdfIterations: meta.kdfIterations,
    pairToken: meta.pairToken,
    hfBucketConfig: {
      bucketName: db.config.hfBucket.bucketName,
      endpoint: db.config.hfBucket.endpoint,
      accessKeyId: db.config.hfBucket.accessKeyId,
      secretAccessKey: db.config.hfBucket.secretAccessKey ? '••••••••' : '',
    },
    githubLedgerConfig: {
      owner: db.config.githubLedger.owner,
      repo: db.config.githubLedger.repo,
      branch: db.config.githubLedger.branch,
    },
  };

  res.json({
    config: {
      autoLockMinutes: db.config.autoLockMinutes,
      hfBucket: {
        ...db.config.hfBucket,
        hasSecretAccessKey: Boolean(db.config.hfBucket.secretAccessKey),
        secretAccessKey: '',
      },
      githubLedger: {
        ...db.config.githubLedger,
        hasToken: Boolean(db.config.githubLedger.token),
        token: '',
      },
    },
    pairingPayload,
  });
});

app.put('/api/settings', requireUnlocked, (req: Request, res: Response) => {
  try {
    const body = req.body as Partial<VaultConfig>;
    const db = store.getDatabase();

    if (typeof body.autoLockMinutes === 'number' && Number.isFinite(body.autoLockMinutes)) {
      db.config.autoLockMinutes = Math.min(240, Math.max(1, Math.round(body.autoLockMinutes)));
    }

    if (body.hfBucket) {
      db.config.hfBucket.bucketName = String(body.hfBucket.bucketName ?? '').trim();
      db.config.hfBucket.endpoint =
        String(body.hfBucket.endpoint ?? 'https://s3.huggingface.co').trim() ||
        'https://s3.huggingface.co';
      db.config.hfBucket.accessKeyId = String(body.hfBucket.accessKeyId ?? '').trim();
      if (body.hfBucket.secretAccessKey && body.hfBucket.secretAccessKey.trim()) {
        db.config.hfBucket.secretAccessKey = body.hfBucket.secretAccessKey.trim();
      }
    }

    if (body.githubLedger) {
      db.config.githubLedger.owner = String(body.githubLedger.owner ?? '').trim();
      db.config.githubLedger.repo = String(body.githubLedger.repo ?? '').trim();
      db.config.githubLedger.branch = String(body.githubLedger.branch ?? 'main').trim() || 'main';
      if (body.githubLedger.token && body.githubLedger.token.trim()) {
        db.config.githubLedger.token = body.githubLedger.token.trim();
      }
    }

    store.saveDatabase(db);
    res.json({ ok: true, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid settings.' });
  }
});

// 3. Layer 1 & 2 Companion Sync & Resumable Uploads
app.post('/api/check-dedup', requireUnlocked, (req: Request, res: Response) => {
  const { dedupIds } = req.body ?? {};
  if (!Array.isArray(dedupIds)) {
    res.status(400).json({ error: 'dedupIds array is required.' });
    return;
  }

  const db = store.getDatabase();
  const byDedup = new Map(db.items.map((item) => [item.dedupId, item]));
  const existing: Record<
    string,
    { id: string; pcSynced: boolean; hfSynced: boolean; githubSynced: boolean }
  > = {};

  for (const rawId of dedupIds) {
    if (typeof rawId !== 'string') continue;
    const match = byDedup.get(rawId);
    if (match) {
      existing[rawId] = {
        id: match.id,
        pcSynced: match.pcSynced,
        hfSynced: match.hfSynced,
        githubSynced: match.githubSynced,
      };
    }
  }

  res.json({ existing });
});

app.post('/api/upload/init', requireUnlocked, (req: Request, res: Response) => {
  try {
    const {
      filename,
      mimeType,
      sizeBytes,
      capturedAt,
      isPreEncrypted,
      dedupId,
      albums,
    } = req.body ?? {};

    if (typeof filename !== 'string' || !filename.trim()) {
      res.status(400).json({ error: 'filename is required.' });
      return;
    }

    // Early dedup rejection if dedupId is supplied
    if (typeof dedupId === 'string' && dedupId.trim()) {
      const db = store.getDatabase();
      const dup = db.items.find((i) => i.dedupId === dedupId.trim());
      if (dup) {
        res.status(409).json({
          duplicate: true,
          existing: {
            id: dup.id,
            pcSynced: dup.pcSynced,
            hfSynced: dup.hfSynced,
            githubSynced: dup.githubSynced,
          },
        });
        return;
      }
    }

    const session = store.createUploadSession({
      filename: filename.trim(),
      mimeType: typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream',
      sizeBytes: Number(sizeBytes) || 0,
      capturedAt: Number(capturedAt) || Date.now(),
      isPreEncrypted: Boolean(isPreEncrypted),
      dedupId: typeof dedupId === 'string' ? dedupId.trim() : undefined,
      albums: Array.isArray(albums) ? albums.map(String) : [],
    });

    res.status(201).json({ sessionId: session.sessionId });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Init upload failed.' });
  }
});

app.put('/api/upload/chunk', requireUnlocked, (req: Request, res: Response) => {
  try {
    const sessionId =
      (typeof req.query.sessionId === 'string' && req.query.sessionId) ||
      (req.headers['x-upload-session-id'] as string);
    if (!sessionId) {
      res.status(400).json({ error: 'sessionId is required.' });
      return;
    }

    const session = store.getUploadSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }

    let chunkBuf: Buffer;
    if (Buffer.isBuffer(req.body)) {
      chunkBuf = req.body;
    } else if (req.body && typeof req.body.chunkBase64 === 'string') {
      chunkBuf = Buffer.from(req.body.chunkBase64, 'base64');
    } else {
      res.status(400).json({ error: 'Binary chunk or chunkBase64 body is required.' });
      return;
    }

    const offsetParam = req.query.offset ?? req.headers['x-chunk-offset'];
    const offset =
      offsetParam !== undefined ? Math.max(0, Number(offsetParam)) : session.bytesWritten;

    const fd = fs.openSync(session.tempFilePath, 'r+');
    try {
      fs.writeSync(fd, chunkBuf, 0, chunkBuf.length, offset);
    } finally {
      fs.closeSync(fd);
    }
    session.bytesWritten = Math.max(session.bytesWritten, offset + chunkBuf.length);

    res.json({ sessionId, bytesWritten: session.bytesWritten });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Chunk upload failed.' });
  }
});

app.post('/api/upload/complete', requireUnlocked, async (req: Request, res: Response) => {
  const { sessionId, thumbBase64, fromPhone, albums } = req.body ?? {};
  if (typeof sessionId !== 'string' || !sessionId) {
    res.status(400).json({ error: 'sessionId is required.' });
    return;
  }

  const session = store.getUploadSession(sessionId);
  if (!session) {
    res.status(404).json({ error: 'Upload session not found.' });
    return;
  }

  try {
    const result = await ingestUploadedFile(store, {
      tempFilePath: session.tempFilePath,
      filename: session.filename,
      mimeType: session.mimeType,
      capturedAt: session.capturedAt,
      isPreEncrypted: session.isPreEncrypted,
      providedDedupId: session.dedupId,
      providedThumbBase64: typeof thumbBase64 === 'string' ? thumbBase64 : undefined,
      albums: Array.isArray(albums) ? albums.map(String) : session.albums,
      fromPhone: Boolean(fromPhone || session.isPreEncrypted),
    });

    store.deleteUploadSession(sessionId);

    if ('duplicate' in result) {
      res.status(409).json({
        duplicate: true,
        message: `Duplicate file skipped (${result.existing.filename} already vaulted).`,
        existing: result.existing,
      });
      return;
    }

    res.status(201).json({
      item: result.item,
      health: store.getHealth(),
    });
  } catch (err) {
    store.deleteUploadSession(sessionId);
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Failed to finalize encrypted upload.',
    });
  }
});

// 4. Timeline, Media Streaming (Range Requests) & Thumbnails
app.get('/api/timeline', requireUnlocked, (_req: Request, res: Response) => {
  store.purgeExpiredTrash();
  const db = store.getDatabase();
  res.json({
    items: db.items,
    albums: db.albums,
    health: store.getHealth(),
  });
});

app.get('/api/media/:id/thumb', requireUnlocked, (req: Request, res: Response) => {
  try {
    const masterKey = store.getMasterKey();
    const db = store.getDatabase();
    const item = db.items.find((i) => i.id === req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    const thumbFull = safeResolveInside(store.rootDir, item.thumbPath);
    const blobFull = safeResolveInside(store.rootDir, item.blobPath);
    const targetPath = fs.existsSync(thumbFull) ? thumbFull : blobFull;

    if (!fs.existsSync(targetPath)) {
      res.status(404).json({ error: 'Encrypted media file missing on disk.' });
      return;
    }

    const encrypted = fs.readFileSync(targetPath);
    const { plaintext } = decryptMxdBuffer(encrypted, masterKey);

    const isSvg =
      item.mediaKind === 'video' &&
      targetPath === thumbFull &&
      plaintext.subarray(0, 5).toString('utf8').includes('<svg');

    res.setHeader('Content-Type', isSvg ? 'image/svg+xml' : item.mediaKind === 'video' ? 'image/jpeg' : item.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(plaintext);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to decrypt thumbnail.',
    });
  }
});

app.get('/api/media/:id/stream', requireUnlocked, (req: Request, res: Response) => {
  try {
    const masterKey = store.getMasterKey();
    const db = store.getDatabase();
    const item = db.items.find((i) => i.id === req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    const blobFull = safeResolveInside(store.rootDir, item.blobPath);
    if (!fs.existsSync(blobFull)) {
      res.status(404).json({ error: 'Encrypted blob missing on disk.' });
      return;
    }

    const encrypted = fs.readFileSync(blobFull);
    const { plaintext } = decryptMxdBuffer(encrypted, masterKey);
    const totalLength = plaintext.length;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', item.mimeType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    if (req.query.download === '1') {
      const safeName = item.filename.replace(/["\r\n]/g, '_');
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

// 5. Media Mutations, Albums, Trash & AI Tagging
app.patch('/api/media/:id', requireUnlocked, (req: Request, res: Response) => {
  try {
    const db = store.getDatabase();
    const item = db.items.find((i) => i.id === req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    const { favorite, albums, action, filename, aiTags } = req.body ?? {};

    if (action === 'trash') {
      const updated = store.moveItemToTrash(item.id);
      res.json({ item: updated, health: store.getHealth() });
      return;
    }
    if (action === 'restore') {
      const updated = store.restoreItemFromTrash(item.id);
      res.json({ item: updated, health: store.getHealth() });
      return;
    }

    if (typeof favorite === 'boolean') {
      item.favorite = favorite;
    }
    if (Array.isArray(albums)) {
      item.albums = Array.from(
        new Set(albums.map((a) => String(a).trim()).filter(Boolean))
      );
      for (const a of item.albums) {
        if (!db.albums.includes(a)) db.albums.push(a);
      }
    }
    if (Array.isArray(aiTags)) {
      item.aiTags = Array.from(
        new Set(aiTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))
      );
    }
    if (typeof filename === 'string' && filename.trim()) {
      item.filename = path.basename(filename.trim());
    }

    store.saveDatabase(db);
    res.json({ item, albums: db.albums, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed.' });
  }
});

app.delete('/api/media/:id', requireUnlocked, (req: Request, res: Response) => {
  try {
    store.purgeItemPermanently(String(req.params.id));
    res.json({ deleted: true, health: store.getHealth() });
  } catch (err) {
    res.status(404).json({ error: err instanceof Error ? err.message : 'Purge failed.' });
  }
});

app.post('/api/media/:id/ai-tag', requireUnlocked, async (req: Request, res: Response) => {
  try {
    const masterKey = store.getMasterKey();
    const db = store.getDatabase();
    const item = db.items.find((i) => i.id === req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Media item not found.' });
      return;
    }

    const targetPath = safeResolveInside(
      store.rootDir,
      item.mediaKind === 'photo' ? item.blobPath : item.thumbPath
    );
    if (!fs.existsSync(targetPath)) {
      res.status(404).json({ error: 'Encrypted media file not found.' });
      return;
    }

    const encrypted = fs.readFileSync(targetPath);
    const { plaintext } = decryptMxdBuffer(encrypted, masterKey);

    const metadata = await generateMediaAiMetadata(
      plaintext,
      item.mediaKind === 'photo' ? item.mimeType : 'image/jpeg',
      item.filename
    );

    const freshDb = store.getDatabase();
    const target = freshDb.items.find((i) => i.id === item.id)!;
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

// 6. Bit-Rot Integrity Scrubber & Layer 3 / Layer 4 Sync & Recovery
app.post('/api/scrubber/run', requireUnlocked, async (_req: Request, res: Response) => {
  try {
    const report = await runBitRotScrubber(store);
    res.json({ report, health: store.getHealth() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Scrubber failed.' });
  }
});

app.post('/api/scrubber/repair/:id', requireUnlocked, async (req: Request, res: Response) => {
  try {
    const item = await restoreBlobFromHF(store, String(req.params.id));
    res.json({ item, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Auto-repair from Hugging Face Bucket failed.',
    });
  }
});

app.post('/api/sync/hf', requireUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await syncAllPendingToHF(store);
    res.json({ ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'HF Bucket sync failed.' });
  }
});

app.post('/api/sync/hf/restore', requireUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await restoreMissingFromHF(store);
    res.json({ ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'HF Bucket restore failed.' });
  }
});

app.post('/api/sync/github', requireUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await pushEncryptedLedgerToGitHub(store);
    res.json({ ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub ledger push failed.' });
  }
});

app.post('/api/sync/github/restore', requireUnlocked, async (_req: Request, res: Response) => {
  try {
    const result = await restoreIndexFromGitHubLedger(store);
    res.json({ ...result, health: store.getHealth() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub ledger restore failed.' });
  }
});

app.post('/api/samples/import', requireUnlocked, async (_req: Request, res: Response) => {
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
      `MAXXENDATA Vault (${SERVER_VERSION}) listening on http://0.0.0.0:${port} | Root: ${store.rootDir} (${store.environment})`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start MAXXENDATA Vault server:', err);
  process.exit(1);
});
