import fs from 'fs';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type {
  MediaItem,
  VaultConfig,
  VaultDatabase,
  VaultLedgerDocument,
} from '../types/vault';
import {
  computeSha256File,
  decryptMxdBuffer,
  encryptMxdBuffer,
} from './crypto';
import { VaultStore, writeBufferAtomic } from './store';
import { mergeLedgerItems, toLedgerItem } from '../utils/vaultHelpers';

export function buildHfBlobKey(hfPrefix: string, dedupId: string): string {
  const cleanPrefix = hfPrefix.trim().replace(/^\/+|\/+$/g, '');
  return `${cleanPrefix ? `${cleanPrefix}/` : ''}blobs/${dedupId}.mxd`;
}

export function buildHfThumbKey(hfPrefix: string, dedupId: string): string {
  const cleanPrefix = hfPrefix.trim().replace(/^\/+|\/+$/g, '');
  return `${cleanPrefix ? `${cleanPrefix}/` : ''}thumbs/${dedupId}.thumb.mxd`;
}

function createHfS3Client(config: VaultConfig): S3Client {
  if (!config.hfBucket || !config.hfAccessKey || !config.hfSecretKey) {
    throw new Error('Hugging Face S3 Bucket credentials are not configured.');
  }
  const endpoint = (config.hfEndpoint || 'https://s3.huggingface.co').trim();
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Invalid S3 endpoint protocol.');
  }

  return new S3Client({
    region: (config.hfRegion || 'us-east-1').trim(),
    endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.hfAccessKey.trim(),
      secretAccessKey: config.hfSecretKey.trim(),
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

export async function syncItemToHF(store: VaultStore, dedupId: string): Promise<void> {
  const db = store.getDatabase();
  const item = db.items.find((i) => i.dedupId === dedupId);
  if (!item) throw new Error('Media item not found.');

  const s3 = createHfS3Client(db.config);
  const bucket = db.config.hfBucket.trim();
  const blobKey = buildHfBlobKey(db.config.hfPrefix, item.dedupId);
  const thumbKey = buildHfThumbKey(db.config.hfPrefix, item.dedupId);

  const blobFull = store.blobPathFor(item.dedupId);
  const thumbFull = store.thumbPathFor(item.dedupId);

  if (!fs.existsSync(blobFull)) {
    throw new Error(`Local encrypted blob missing: blobs/${item.dedupId}.mxd`);
  }

  const blobBytes = fs.readFileSync(blobFull);
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: blobKey,
      Body: blobBytes,
      ContentType: 'application/octet-stream',
    })
  );
  await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: blobKey }));

  if (fs.existsSync(thumbFull)) {
    const thumbBytes = fs.readFileSync(thumbFull);
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: thumbKey,
        Body: thumbBytes,
        ContentType: 'application/octet-stream',
      })
    );
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: thumbKey }));
  }

  const freshDb = store.getDatabase();
  const target = freshDb.items.find((i) => i.dedupId === dedupId);
  if (target) {
    target.hfSynced = true;
    store.saveDatabase(freshDb);
  }
}

export async function syncAllPendingToHF(store: VaultStore): Promise<{
  uploaded: number;
  failed: Array<{ dedupId: string; error: string }>;
}> {
  const db = store.getDatabase();
  createHfS3Client(db.config);

  const pending = db.items.filter((i) => !i.hfSynced && i.trashedAt === null);
  let uploaded = 0;
  const failed: Array<{ dedupId: string; error: string }> = [];

  for (const item of pending) {
    try {
      await syncItemToHF(store, item.dedupId);
      uploaded++;
    } catch (err) {
      failed.push({
        dedupId: item.dedupId,
        error: err instanceof Error ? err.message : 'S3 upload failed',
      });
    }
  }

  return { uploaded, failed };
}

export async function restoreBlobFromHF(store: VaultStore, dedupId: string): Promise<MediaItem> {
  const db = store.getDatabase();
  const item = db.items.find((i) => i.dedupId === dedupId);
  if (!item) throw new Error('Media item not found.');

  const s3 = createHfS3Client(db.config);
  const bucket = db.config.hfBucket.trim();
  const blobKey = buildHfBlobKey(db.config.hfPrefix, item.dedupId);
  const thumbKey = buildHfThumbKey(db.config.hfPrefix, item.dedupId);

  const blobResp = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: blobKey }));
  const blobBuf = await streamToBuffer(blobResp.Body);
  const blobFull = store.blobPathFor(item.dedupId);
  writeBufferAtomic(blobFull, blobBuf);

  const actualSha = await computeSha256File(blobFull);
  if (item.blobSha256 && actualSha !== item.blobSha256) {
    throw new Error('Downloaded HF blob failed SHA-256 verification.');
  }

  let thumbSizeBytes = item.thumbSizeBytes;
  try {
    const thumbResp = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: thumbKey }));
    const thumbBuf = await streamToBuffer(thumbResp.Body);
    const thumbFull = store.thumbPathFor(item.dedupId);
    writeBufferAtomic(thumbFull, thumbBuf);
    thumbSizeBytes = thumbBuf.length;
  } catch {
    // thumbnail optional
  }

  const freshDb = store.getDatabase();
  const target = freshDb.items.find((i) => i.dedupId === dedupId)!;
  target.pcSynced = true;
  target.hfSynced = true;
  target.blobSha256 = actualSha;
  target.encryptedSizeBytes = blobBuf.length;
  target.thumbSizeBytes = thumbSizeBytes;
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
  createHfS3Client(db.config);

  let restored = 0;
  const errors: string[] = [];

  for (const item of db.items) {
    const blobFull = store.blobPathFor(item.dedupId);
    let needsRestore = !fs.existsSync(blobFull);
    if (!needsRestore && item.blobSha256) {
      const sha = await computeSha256File(blobFull);
      if (sha !== item.blobSha256) needsRestore = true;
    }

    if (needsRestore) {
      try {
        await restoreBlobFromHF(store, item.dedupId);
        restored++;
      } catch (err) {
        errors.push(
          `${item.originalFilename}: ${err instanceof Error ? err.message : 'Restore failed'}`
        );
      }
    }
  }

  return { restored, errors };
}

function buildGitHubContentsUrl(cfg: VaultConfig): string {
  const owner = cfg.githubOwner.trim();
  const repo = cfg.githubRepo.trim();
  const manifestPath = (cfg.githubManifestPath || 'manifest.enc')
    .trim()
    .replace(/^\/+|\/+$/g, '');

  if (!owner || !repo || !cfg.githubPat.trim()) {
    throw new Error('GitHub Owner, Private Repo Name, and Personal Access Token are required.');
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(owner) || !/^[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error('Invalid GitHub owner or repository name.');
  }
  const encodedPath = manifestPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');

  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
}

/**
 * Syncs with GitHub Encrypted Ledger (manifest.enc):
 * 1. Fetches existing manifest.enc if present, decrypts with MXD1, and merges items by dedupId.
 * 2. Encrypts merged VaultLedgerDocument ({ version: 1, updatedAt, items }) in MXD1 format.
 * 3. Pushes updated manifest.enc via GitHub Contents API.
 */
export async function syncEncryptedLedgerWithGitHub(store: VaultStore): Promise<{
  commitSha: string;
  itemCount: number;
}> {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();
  const cfg = db.config;
  const baseUrl = buildGitHubContentsUrl(cfg);
  const branch = (cfg.githubBranch || 'main').trim();

  const headers = {
    Authorization: `Bearer ${cfg.githubPat.trim()}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'MAXXENDATA-PC-Vault',
    'Content-Type': 'application/json',
  };

  let existingSha: string | undefined;
  let mergedItems = db.items;

  const getResp = await fetch(`${baseUrl}?ref=${encodeURIComponent(branch)}`, { headers });
  if (getResp.ok) {
    const json = (await getResp.json()) as { sha?: string; content?: string };
    existingSha = json.sha;
    if (json.content) {
      const encBuf = Buffer.from(json.content.replace(/\n/g, ''), 'base64');
      const plaintext = decryptMxdBuffer(encBuf, masterKey);
      const remoteDoc = JSON.parse(plaintext.toString('utf8')) as VaultLedgerDocument;
      if (Array.isArray(remoteDoc.items)) {
        mergedItems = mergeLedgerItems(db.items, remoteDoc.items, (dedupId) =>
          fs.existsSync(store.blobPathFor(dedupId))
        );
      }
    }
  } else if (getResp.status !== 404) {
    const errText = await getResp.text();
    throw new Error(`GitHub lookup failed (${getResp.status}): ${errText}`);
  }

  const ledgerDoc: VaultLedgerDocument = {
    version: 1,
    updatedAt: Date.now(),
    items: mergedItems.filter((i) => i.trashedAt === null).map(toLedgerItem),
  };

  const encryptedLedger = encryptMxdBuffer(
    Buffer.from(JSON.stringify(ledgerDoc), 'utf8'),
    masterKey
  );

  const putResp = await fetch(baseUrl, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: `chore(ledger): sync encrypted manifest (${ledgerDoc.items.length} entries)`,
      content: encryptedLedger.toString('base64'),
      branch,
      ...(existingSha ? { sha: existingSha } : {}),
    }),
  });

  if (!putResp.ok) {
    const errText = await putResp.text();
    throw new Error(`GitHub ledger push failed (${putResp.status}): ${errText}`);
  }

  const result = (await putResp.json()) as { commit?: { sha?: string } };
  const freshDb: VaultDatabase = {
    ...store.getDatabase(),
    items: mergedItems.map((i) => ({ ...i, githubSynced: true })),
  };
  store.saveDatabase(freshDb);

  return {
    commitSha: result.commit?.sha ?? 'committed',
    itemCount: ledgerDoc.items.length,
  };
}

export async function restoreIndexFromGitHubLedger(store: VaultStore): Promise<{
  restoredItems: number;
}> {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();
  const cfg = db.config;
  const baseUrl = buildGitHubContentsUrl(cfg);
  const branch = (cfg.githubBranch || 'main').trim();

  const resp = await fetch(`${baseUrl}?ref=${encodeURIComponent(branch)}`, {
    headers: {
      Authorization: `Bearer ${cfg.githubPat.trim()}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'MAXXENDATA-PC-Vault',
    },
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Failed to fetch ${cfg.githubManifestPath} (${resp.status}): ${errText}`);
  }

  const payload = (await resp.json()) as { content?: string };
  if (!payload.content) {
    throw new Error('Encrypted manifest in GitHub repository has no content.');
  }

  const encryptedBuf = Buffer.from(payload.content.replace(/\n/g, ''), 'base64');
  const plaintext = decryptMxdBuffer(encryptedBuf, masterKey);
  const parsed = JSON.parse(plaintext.toString('utf8')) as VaultLedgerDocument;

  if (!Array.isArray(parsed.items)) {
    throw new Error('Decrypted manifest.enc does not match VaultLedgerDocument schema.');
  }

  const mergedItems = mergeLedgerItems(db.items, parsed.items, (dedupId) =>
    fs.existsSync(store.blobPathFor(dedupId))
  );

  db.items = mergedItems;
  store.saveDatabase(db);

  return {
    restoredItems: parsed.items.length,
  };
}

export function triggerBackgroundSync(store: VaultStore, dedupId: string): void {
  const db = store.getDatabase();
  const hasHf = Boolean(
    db.config.hfBucket && db.config.hfAccessKey && db.config.hfSecretKey
  );
  const hasGh = Boolean(
    db.config.githubOwner && db.config.githubRepo && db.config.githubPat
  );

  if (hasHf) {
    syncItemToHF(store, dedupId)
      .then(() => {
        if (hasGh && store.isUnlocked()) {
          return syncEncryptedLedgerWithGitHub(store);
        }
      })
      .catch(() => {});
  } else if (hasGh && store.isUnlocked()) {
    syncEncryptedLedgerWithGitHub(store).catch(() => {});
  }
}
