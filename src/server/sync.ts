import fs from 'fs';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type {
  GitHubLedgerConfig,
  HFBucketConfig,
  MediaItem,
  VaultDatabase,
} from '../types/vault';
import {
  computeSha256File,
  decryptMxdBuffer,
  encryptMxdBuffer,
} from './crypto';
import { safeResolveInside } from './paths';
import { VaultStore, writeBufferAtomic } from './store';

function createHfS3Client(config: HFBucketConfig): S3Client {
  if (!config.bucketName || !config.accessKeyId || !config.secretAccessKey) {
    throw new Error('Hugging Face S3 Bucket credentials are not configured.');
  }
  const endpoint = (config.endpoint || 'https://s3.huggingface.co').trim();
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Invalid S3 endpoint protocol.');
  }

  return new S3Client({
    region: 'us-east-1',
    endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId.trim(),
      secretAccessKey: config.secretAccessKey.trim(),
    },
  });
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (!body) throw new Error('Empty S3 response body.');
  if (Buffer.isBuffer(body)) return body;
  const asyncIterable = body as AsyncIterable<Uint8Array>;
  const chunks: Buffer[] = [];
  for await (const chunk of asyncIterable) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function syncItemToHF(store: VaultStore, itemId: string): Promise<void> {
  const db = store.getDatabase();
  const item = db.items.find((i) => i.id === itemId);
  if (!item) throw new Error('Media item not found.');

  const s3 = createHfS3Client(db.config.hfBucket);
  const bucket = db.config.hfBucket.bucketName.trim();

  const blobFull = safeResolveInside(store.rootDir, item.blobPath);
  const thumbFull = safeResolveInside(store.rootDir, item.thumbPath);

  if (!fs.existsSync(blobFull)) {
    throw new Error(`Local encrypted blob missing: ${item.blobPath}`);
  }

  const blobBytes = fs.readFileSync(blobFull);
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: item.blobPath,
      Body: blobBytes,
      ContentType: 'application/octet-stream',
    })
  );
  await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: item.blobPath }));

  if (fs.existsSync(thumbFull)) {
    const thumbBytes = fs.readFileSync(thumbFull);
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: item.thumbPath,
        Body: thumbBytes,
        ContentType: 'application/octet-stream',
      })
    );
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: item.thumbPath }));
  }

  const freshDb = store.getDatabase();
  const target = freshDb.items.find((i) => i.id === itemId);
  if (target) {
    target.hfSynced = true;
    store.saveDatabase(freshDb);
  }
}

export async function syncAllPendingToHF(store: VaultStore): Promise<{
  uploaded: number;
  failed: Array<{ id: string; error: string }>;
}> {
  const db = store.getDatabase();
  createHfS3Client(db.config.hfBucket);

  const pending = db.items.filter((i) => !i.hfSynced && i.trashedAt === null);
  let uploaded = 0;
  const failed: Array<{ id: string; error: string }> = [];

  for (const item of pending) {
    try {
      await syncItemToHF(store, item.id);
      uploaded++;
    } catch (err) {
      failed.push({
        id: item.id,
        error: err instanceof Error ? err.message : 'S3 upload failed',
      });
    }
  }

  return { uploaded, failed };
}

export async function restoreBlobFromHF(store: VaultStore, itemId: string): Promise<MediaItem> {
  const db = store.getDatabase();
  const item = db.items.find((i) => i.id === itemId);
  if (!item) throw new Error('Media item not found.');

  const s3 = createHfS3Client(db.config.hfBucket);
  const bucket = db.config.hfBucket.bucketName.trim();

  const blobResp = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: item.blobPath }));
  const blobBuf = await streamToBuffer(blobResp.Body);
  const blobFull = safeResolveInside(store.rootDir, item.blobPath);
  writeBufferAtomic(blobFull, blobBuf);

  const actualSha = await computeSha256File(blobFull);
  if (actualSha !== item.blobSha256) {
    throw new Error('Downloaded HF blob failed SHA-256 verification.');
  }

  try {
    const thumbResp = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: item.thumbPath }));
    const thumbBuf = await streamToBuffer(thumbResp.Body);
    const thumbFull = safeResolveInside(store.rootDir, item.thumbPath);
    writeBufferAtomic(thumbFull, thumbBuf);
  } catch {
    // thumbnail optional if main blob succeeded
  }

  const freshDb = store.getDatabase();
  const target = freshDb.items.find((i) => i.id === itemId)!;
  target.pcSynced = true;
  target.hfSynced = true;
  target.integrityStatus = 'verified';
  target.lastVerifiedAt = Date.now();
  store.saveDatabase(freshDb);
  return target;
}

export async function restoreMissingFromHF(store: VaultStore): Promise<{
  restored: number;
  errors: string[];
}> {
  const db = store.getDatabase();
  createHfS3Client(db.config.hfBucket);

  let restored = 0;
  const errors: string[] = [];

  for (const item of db.items) {
    const blobFull = safeResolveInside(store.rootDir, item.blobPath);
    let needsRestore = !fs.existsSync(blobFull);
    if (!needsRestore) {
      const sha = await computeSha256File(blobFull);
      if (sha !== item.blobSha256) needsRestore = true;
    }

    if (needsRestore) {
      try {
        await restoreBlobFromHF(store, item.id);
        restored++;
      } catch (err) {
        errors.push(`${item.filename}: ${err instanceof Error ? err.message : 'Restore failed'}`);
      }
    }
  }

  return { restored, errors };
}

function buildGitHubContentsUrl(cfg: GitHubLedgerConfig): string {
  const owner = cfg.owner.trim();
  const repo = cfg.repo.trim();
  if (!owner || !repo || !cfg.token.trim()) {
    throw new Error('GitHub Owner, Private Repo Name, and Personal Access Token are required.');
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(owner) || !/^[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error('Invalid GitHub owner or repository name.');
  }
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/manifest.enc`;
}

export async function pushEncryptedLedgerToGitHub(store: VaultStore): Promise<{
  commitSha: string;
  itemCount: number;
}> {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();
  const cfg = db.config.githubLedger;
  const baseUrl = buildGitHubContentsUrl(cfg);
  const branch = (cfg.branch || 'main').trim();

  const ledgerPayload = {
    schema: 'MAXXENDATA-LEDGER-V1',
    vaultId: db.vaultId,
    exportedAt: Date.now(),
    albums: db.albums,
    items: db.items,
  };

  const encryptedLedger = encryptMxdBuffer(
    Buffer.from(JSON.stringify(ledgerPayload), 'utf8'),
    masterKey
  );
  const contentBase64 = encryptedLedger.toString('base64');

  const headers = {
    Authorization: `Bearer ${cfg.token.trim()}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'MAXXENDATA-Vault-Server',
    'Content-Type': 'application/json',
  };

  let existingSha: string | undefined;
  const getResp = await fetch(`${baseUrl}?ref=${encodeURIComponent(branch)}`, { headers });
  if (getResp.ok) {
    const json = (await getResp.json()) as { sha?: string };
    existingSha = json.sha;
  } else if (getResp.status !== 404) {
    const errText = await getResp.text();
    throw new Error(`GitHub lookup failed (${getResp.status}): ${errText}`);
  }

  const putResp = await fetch(baseUrl, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: `chore(ledger): update encrypted manifest (${db.items.length} entries)`,
      content: contentBase64,
      branch,
      ...(existingSha ? { sha: existingSha } : {}),
    }),
  });

  if (!putResp.ok) {
    const errText = await putResp.text();
    throw new Error(`GitHub ledger push failed (${putResp.status}): ${errText}`);
  }

  const result = (await putResp.json()) as { commit?: { sha?: string } };
  const freshDb = store.getDatabase();
  for (const item of freshDb.items) {
    item.githubSynced = true;
  }
  store.saveDatabase(freshDb);

  return {
    commitSha: result.commit?.sha ?? 'committed',
    itemCount: freshDb.items.length,
  };
}

export async function restoreIndexFromGitHubLedger(store: VaultStore): Promise<{
  restoredItems: number;
  albumsCount: number;
}> {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();
  const cfg = db.config.githubLedger;
  const baseUrl = buildGitHubContentsUrl(cfg);
  const branch = (cfg.branch || 'main').trim();

  const resp = await fetch(`${baseUrl}?ref=${encodeURIComponent(branch)}`, {
    headers: {
      Authorization: `Bearer ${cfg.token.trim()}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'MAXXENDATA-Vault-Server',
    },
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Failed to fetch manifest.enc from GitHub (${resp.status}): ${errText}`);
  }

  const payload = (await resp.json()) as { content?: string };
  if (!payload.content) {
    throw new Error('manifest.enc in GitHub repository has no content.');
  }

  const encryptedBuf = Buffer.from(payload.content.replace(/\n/g, ''), 'base64');
  const { plaintext } = decryptMxdBuffer(encryptedBuf, masterKey);
  const parsed = JSON.parse(plaintext.toString('utf8')) as {
    schema?: string;
    albums?: string[];
    items?: MediaItem[];
  };

  if (parsed.schema !== 'MAXXENDATA-LEDGER-V1' || !Array.isArray(parsed.items)) {
    throw new Error('Decrypted manifest.enc does not match MAXXENDATA ledger format.');
  }

  const mergedDb: VaultDatabase = store.getDatabase();
  const existingById = new Map(mergedDb.items.map((i) => [i.id, i]));
  let addedOrUpdated = 0;

  for (const remoteItem of parsed.items) {
    const localBlob = safeResolveInside(store.rootDir, remoteItem.blobPath);
    const localExists = fs.existsSync(localBlob);
    const prev = existingById.get(remoteItem.id);
    const nextItem: MediaItem = {
      ...remoteItem,
      pcSynced: localExists,
      githubSynced: true,
      integrityStatus: localExists ? prev?.integrityStatus ?? 'unverified' : 'missing',
    };
    existingById.set(remoteItem.id, nextItem);
    addedOrUpdated++;
  }

  mergedDb.items = Array.from(existingById.values());
  if (Array.isArray(parsed.albums)) {
    mergedDb.albums = Array.from(new Set([...mergedDb.albums, ...parsed.albums]));
  }
  store.saveDatabase(mergedDb);

  return {
    restoredItems: addedOrUpdated,
    albumsCount: mergedDb.albums.length,
  };
}

export function triggerBackgroundSync(store: VaultStore, itemId: string): void {
  const db = store.getDatabase();
  const hasHf = Boolean(
    db.config.hfBucket.bucketName &&
      db.config.hfBucket.accessKeyId &&
      db.config.hfBucket.secretAccessKey
  );
  const hasGh = Boolean(
    db.config.githubLedger.owner &&
      db.config.githubLedger.repo &&
      db.config.githubLedger.token
  );

  if (hasHf) {
    syncItemToHF(store, itemId)
      .then(() => {
        if (hasGh && store.isUnlocked()) {
          return pushEncryptedLedgerToGitHub(store);
        }
      })
      .catch(() => {
        // Background sync stays non-blocking; item remains queued with hfSynced=false
      });
  } else if (hasGh && store.isUnlocked()) {
    pushEncryptedLedgerToGitHub(store).catch(() => {});
  }
}
