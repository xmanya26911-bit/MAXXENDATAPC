import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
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
  inspectMxdFileStream,
  peekMxdBufferHeader,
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
  const endpoint = (config.hfEndpoint || 'https://s3.hf.co').trim();
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Invalid S3 endpoint protocol.');
  }

  return new S3Client({
    region: (config.hfRegion || 'us-east-1').trim(),
    endpoint,
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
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

function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === 'NoSuchKey' ||
    e.Code === 'NoSuchKey' ||
    e.name === 'NotFound' ||
    e.$metadata?.httpStatusCode === 404
  );
}

/**
 * Deletes both encrypted blob (`blobs/<dedupId>.mxd`) and encrypted thumbnail
 * (`thumbs/<dedupId>.thumb.mxd`) from Hugging Face S3 Bucket.
 */
export async function deleteItemFromHF(
  config: VaultConfig,
  dedupId: string,
  s3Override?: HfS3Like
): Promise<{ hfDeleted: boolean; hfError?: string }> {
  const hasHf = Boolean(config.hfBucket && config.hfAccessKey && config.hfSecretKey);
  if (!hasHf && !s3Override) {
    return { hfDeleted: false };
  }

  const cleanId = dedupId.trim().toLowerCase();
  const s3: HfS3Like = s3Override ?? createHfS3Client(config);
  const bucket = config.hfBucket.trim();
  const blobKey = buildHfBlobKey(config.hfPrefix, cleanId);
  const thumbKey = buildHfThumbKey(config.hfPrefix, cleanId);

  try {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: blobKey }));
    } catch (err) {
      if (!isS3NotFoundError(err)) throw err;
    }
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: thumbKey }));
    } catch (err) {
      if (!isS3NotFoundError(err)) throw err;
    }
    return { hfDeleted: true };
  } catch (err) {
    return {
      hfDeleted: false,
      hfError: err instanceof Error ? err.message : 'HF S3 DeleteObject failed',
    };
  }
}

/**
 * All-in-one permanent delete from PC D:\MAXXENDATA, tombstones (`deletedDedupIds` for Phone sync),
 * and Hugging Face S3 Bucket (`blobs/` & `thumbs/`).
 */
export async function deleteMediaEverywhereFromPC(
  store: VaultStore,
  dedupIds: string[],
  options: { alsoDeleteHf?: boolean } = {},
  s3Override?: HfS3Like
): Promise<{
  deletedDedupIds: string[];
  deletedCount: number;
  hfDeletedCount: number;
  hfErrors: string[];
}> {
  const purgedIds = store.purgeDedupIdsLocally(dedupIds);
  if (purgedIds.length === 0) {
    return { deletedDedupIds: [], deletedCount: 0, hfDeletedCount: 0, hfErrors: [] };
  }

  let hfDeletedCount = 0;
  const hfErrors: string[] = [];

  if (options.alsoDeleteHf !== false) {
    const db = store.getDatabase();
    const DELETE_CONCURRENCY = 6;
    for (let i = 0; i < purgedIds.length; i += DELETE_CONCURRENCY) {
      const batch = purgedIds.slice(i, i + DELETE_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (id) => ({ id, res: await deleteItemFromHF(db.config, id, s3Override) }))
      );
      for (const { id, res } of results) {
        if (res.hfDeleted) {
          hfDeletedCount++;
        } else if (res.hfError) {
          hfErrors.push(`${id.slice(0, 12)}: ${res.hfError}`);
        }
      }
    }
  }

  return {
    deletedDedupIds: purgedIds,
    deletedCount: purgedIds.length,
    hfDeletedCount,
    hfErrors,
  };
}

export async function purgeExpiredTrashEverywhere(
  store: VaultStore,
  s3Override?: HfS3Like
): Promise<number> {
  const purgedIds = store.purgeExpiredTrash();
  if (purgedIds.length === 0) return 0;
  const db = store.getDatabase();
  for (const id of purgedIds) {
    await deleteItemFromHF(db.config, id, s3Override);
  }
  return purgedIds.length;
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

export interface HfS3Like {
  send(command: unknown): Promise<unknown>;
}

export interface HfPullStatus {
  running: boolean;
  phase: 'idle' | 'indexing' | 'caching';
  totalRemote: number;
  indexed: number;
  cachedBlobs: number;
  skippedExisting: number;
  errors: string[];
  message: string;
  updatedAt: number;
}

const inFlightBlobs = new Map<string, Promise<MediaItem>>();
const activePullJobs = new Map<string, Promise<void>>();
const pullStatusByRoot = new Map<string, HfPullStatus>();

function defaultPullStatus(): HfPullStatus {
  return {
    running: false,
    phase: 'idle',
    totalRemote: 0,
    indexed: 0,
    cachedBlobs: 0,
    skippedExisting: 0,
    errors: [],
    message: 'Idle',
    updatedAt: Date.now(),
  };
}

export function getHfPullStatus(store: VaultStore): HfPullStatus {
  return { ...(pullStatusByRoot.get(store.rootDir) ?? defaultPullStatus()) };
}

function setPullStatus(store: VaultStore, patch: Partial<HfPullStatus>): HfPullStatus {
  const next: HfPullStatus = {
    ...(pullStatusByRoot.get(store.rootDir) ?? defaultPullStatus()),
    ...patch,
    updatedAt: Date.now(),
  };
  pullStatusByRoot.set(store.rootDir, next);
  return next;
}

async function streamS3BodyToFileAtomic(body: unknown, destPath: string): Promise<void> {
  if (!body) throw new Error('Empty S3 response body.');
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(destPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  );

  try {
    if (Buffer.isBuffer(body)) {
      fs.writeFileSync(tmpPath, body);
    } else if (typeof (body as NodeJS.ReadableStream).pipe === 'function') {
      await pipeline(body as NodeJS.ReadableStream, fs.createWriteStream(tmpPath));
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk));
      }
      fs.writeFileSync(tmpPath, Buffer.concat(chunks));
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

interface DiscoveredHfEntry {
  dedupId: string;
  blobKey: string;
  blobSize: number;
  thumbKey?: string;
  lastModifiedMs: number;
}

async function listHfBucketEntries(
  s3: HfS3Like,
  bucket: string,
  hfPrefix: string
): Promise<DiscoveredHfEntry[]> {
  const cleanPrefix = hfPrefix.trim().replace(/^\/+|\/+$/g, '');
  const listWithPrefix = async (prefix?: string) => {
    const blobs = new Map<string, { blobKey: string; blobSize: number; lastModifiedMs: number }>();
    const thumbs = new Map<string, string>();
    let token: string | undefined;

    do {
      const resp = (await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          ...(prefix ? { Prefix: prefix } : {}),
          ...(token ? { ContinuationToken: token } : {}),
        })
      )) as {
        Contents?: Array<{ Key?: string; Size?: number; LastModified?: Date }>;
        IsTruncated?: boolean;
        NextContinuationToken?: string;
      };

      for (const obj of resp.Contents ?? []) {
        const key = obj.Key ?? '';
        const blobMatch = /(?:^|\/)blobs\/([a-fA-F0-9]{16,128})\.mxd$/.exec(key);
        if (blobMatch) {
          blobs.set(blobMatch[1].toLowerCase(), {
            blobKey: key,
            blobSize: typeof obj.Size === 'number' ? obj.Size : 0,
            lastModifiedMs: obj.LastModified ? obj.LastModified.getTime() : Date.now(),
          });
          continue;
        }
        const thumbMatch = /(?:^|\/)thumbs\/([a-fA-F0-9]{16,128})\.thumb\.mxd$/.exec(key);
        if (thumbMatch) {
          thumbs.set(thumbMatch[1].toLowerCase(), key);
        }
      }

      token = resp.IsTruncated ? resp.NextContinuationToken : undefined;
    } while (token);

    return { blobs, thumbs };
  };

  let listed = await listWithPrefix(cleanPrefix ? `${cleanPrefix}/` : undefined);
  if (listed.blobs.size === 0 && cleanPrefix) {
    listed = await listWithPrefix(undefined);
  }

  const entries: DiscoveredHfEntry[] = [];
  for (const [dedupId, blobInfo] of listed.blobs.entries()) {
    entries.push({
      dedupId,
      blobKey: blobInfo.blobKey,
      blobSize: blobInfo.blobSize,
      thumbKey: listed.thumbs.get(dedupId),
      lastModifiedMs: blobInfo.lastModifiedMs,
    });
  }
  return entries;
}

/**
 * Singleflight-protected blob materializer:
 * - Never downloads a blob that already exists and passes integrity/GCM verification on D:\.
 * - Deduplicates concurrent callers (e.g. background cacher + multiple HTTP Range requests).
 */
export async function ensureBlobLocal(
  store: VaultStore,
  rawDedupId: string,
  s3Override?: HfS3Like
): Promise<{ item: MediaItem; downloaded: boolean }> {
  const dedupId = rawDedupId.trim().toLowerCase();
  const flightKey = `${store.rootDir}:${dedupId}`;

  const existingFlight = inFlightBlobs.get(flightKey);
  if (existingFlight) {
    const item = await existingFlight;
    return { item, downloaded: false };
  }

  let didDownload = false;
  const task = (async (): Promise<MediaItem> => {
    const db = store.getDatabase();
    const item = db.items.find((i) => i.dedupId.toLowerCase() === dedupId);
    if (!item) throw new Error('Media item not found.');

    const blobFull = store.blobPathFor(dedupId);
    const thumbFull = store.thumbPathFor(dedupId);
    const masterKey = store.isUnlocked() ? store.getMasterKey() : null;

    if (fs.existsSync(blobFull) && fs.statSync(blobFull).size >= 32) {
      const actualSha = await computeSha256File(blobFull);
      const shaMatches = !item.blobSha256 || actualSha === item.blobSha256;
      if (shaMatches) {
        let changed = !item.pcSynced || !item.blobSha256 || item.integrityStatus !== 'verified';
        if (masterKey && (!item.blobSha256 || item.mimeType === 'application/octet-stream')) {
          const inspected = await inspectMxdFileStream(blobFull, masterKey);
          if (inspected.mimeType !== 'application/octet-stream') {
            item.mimeType = inspected.mimeType;
            item.isVideo = inspected.isVideo;
            item.originalSizeBytes = inspected.originalSizeBytes;
            item.originalFilename = `${inspected.isVideo ? 'VID' : 'IMG'}_${dedupId.slice(0, 12)}.${inspected.ext}`;
            changed = true;
          }
        }
        if (changed) {
          const freshDb = store.getDatabase();
          const target = freshDb.items.find((i) => i.dedupId === dedupId);
          if (target) {
            target.pcSynced = true;
            target.blobSha256 = actualSha;
            target.encryptedSizeBytes = fs.statSync(blobFull).size;
            target.mimeType = item.mimeType;
            target.isVideo = item.isVideo;
            target.originalSizeBytes = item.originalSizeBytes;
            target.originalFilename = item.originalFilename;
            target.integrityStatus = 'verified';
            target.lastVerifiedAt = Date.now();
            store.saveDatabase(freshDb);
            return target;
          }
        }
        return item;
      }
    }

    const s3: HfS3Like = s3Override ?? createHfS3Client(db.config);
    const bucket = db.config.hfBucket.trim();
    const blobKey = buildHfBlobKey(db.config.hfPrefix, dedupId);
    const thumbKey = buildHfThumbKey(db.config.hfPrefix, dedupId);

    const blobResp = (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: blobKey }))) as {
      Body?: unknown;
    };
    await streamS3BodyToFileAtomic(blobResp.Body, blobFull);
    didDownload = true;

    const actualSha = await computeSha256File(blobFull);
    if (item.blobSha256 && actualSha !== item.blobSha256) {
      throw new Error('Downloaded HF blob failed SHA-256 verification.');
    }

    let inspectedMime = item.mimeType;
    let inspectedVideo = item.isVideo;
    let inspectedOrigSize = item.originalSizeBytes;
    let inspectedName = item.originalFilename;

    if (masterKey) {
      const inspected = await inspectMxdFileStream(blobFull, masterKey);
      if (inspected.mimeType !== 'application/octet-stream') {
        inspectedMime = inspected.mimeType;
        inspectedVideo = inspected.isVideo;
        inspectedOrigSize = inspected.originalSizeBytes;
        if (/^(IMG|VID)_[a-f0-9]{12}\./.test(inspectedName)) {
          inspectedName = `${inspected.isVideo ? 'VID' : 'IMG'}_${dedupId.slice(0, 12)}.${inspected.ext}`;
        }
      }
    }

    let thumbSizeBytes = item.thumbSizeBytes;
    if (!fs.existsSync(thumbFull) || fs.statSync(thumbFull).size === 0) {
      try {
        const thumbResp = (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: thumbKey }))) as {
          Body?: unknown;
        };
        await streamS3BodyToFileAtomic(thumbResp.Body, thumbFull);
        thumbSizeBytes = fs.statSync(thumbFull).size;
      } catch {
        // thumbnail optional
      }
    } else {
      thumbSizeBytes = fs.statSync(thumbFull).size;
    }

    const freshDb = store.getDatabase();
    const target = freshDb.items.find((i) => i.dedupId === dedupId);
    if (!target) throw new Error('Media item removed during download.');
    target.pcSynced = true;
    target.hfSynced = true;
    target.blobSha256 = actualSha;
    target.encryptedSizeBytes = fs.statSync(blobFull).size;
    target.thumbSizeBytes = thumbSizeBytes;
    target.mimeType = inspectedMime;
    target.isVideo = inspectedVideo;
    target.originalSizeBytes = inspectedOrigSize;
    target.originalFilename = inspectedName;
    target.integrityStatus = 'verified';
    target.lastVerifiedAt = Date.now();
    store.saveDatabase(freshDb);
    return target;
  })();

  inFlightBlobs.set(flightKey, task);
  try {
    const item = await task;
    return { item, downloaded: didDownload };
  } finally {
    inFlightBlobs.delete(flightKey);
  }
}

function appendUniqueItems(store: VaultStore, newItems: MediaItem[]): number {
  if (newItems.length === 0) return 0;
  const freshDb = store.getDatabase();
  const existingSet = new Set(freshDb.items.map((x) => x.dedupId.toLowerCase()));
  let added = 0;
  for (const item of newItems) {
    const key = item.dedupId.toLowerCase();
    if (!existingSet.has(key)) {
      freshDb.items.push(item);
      existingSet.add(key);
      added++;
    }
  }
  if (added > 0) {
    store.saveDatabase(freshDb);
  }
  return added;
}

/**
 * Fast Phase 1: Lists HF Bucket and downloads ONLY tiny `.thumb.mxd` previews for unindexed
 * dedupIds so all photos/videos appear on the PC gallery in seconds (~13 MB vs ~3 GB).
 * Existing or trashed dedupIds are strictly skipped (zero duplicate downloads).
 */
export async function indexThumbnailsFromHF(
  store: VaultStore,
  s3Override?: HfS3Like
): Promise<{
  totalRemote: number;
  indexed: number;
  skippedExisting: number;
  errors: string[];
}> {
  const db = store.getDatabase();
  const s3: HfS3Like = s3Override ?? createHfS3Client(db.config);
  const bucket = db.config.hfBucket.trim();
  const masterKey = store.isUnlocked() ? store.getMasterKey() : null;

  setPullStatus(store, {
    running: true,
    phase: 'indexing',
    message: 'Listing Hugging Face bucket…',
    errors: [],
  });

  const remoteEntries = await listHfBucketEntries(s3, bucket, db.config.hfPrefix);
  const currentDb = store.getDatabase();
  const knownIds = new Set(currentDb.items.map((i) => i.dedupId.toLowerCase()));
  const deletedIds = new Set(Object.keys(currentDb.deletedDedupIds ?? {}).map((k) => k.toLowerCase()));
  const unindexed = remoteEntries.filter((e) => !knownIds.has(e.dedupId) && !deletedIds.has(e.dedupId));
  const skippedExisting = remoteEntries.length - unindexed.length;

  setPullStatus(store, {
    totalRemote: remoteEntries.length,
    indexed: 0,
    skippedExisting,
    message:
      unindexed.length > 0
        ? `Indexing ${unindexed.length} new thumbnails from Hugging Face…`
        : 'All Hugging Face items are already indexed.',
  });

  let indexed = 0;
  const errors: string[] = [];
  const pendingItems: MediaItem[] = [];
  const THUMB_CONCURRENCY = 16;
  const SAVE_EVERY = 48;

  for (let i = 0; i < unindexed.length; i += THUMB_CONCURRENCY) {
    const batch = unindexed.slice(i, i + THUMB_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (entry): Promise<MediaItem | null> => {
        try {
          const thumbFull = store.thumbPathFor(entry.dedupId);
          if (entry.thumbKey && (!fs.existsSync(thumbFull) || fs.statSync(thumbFull).size === 0)) {
            const thumbResp = (await s3.send(
              new GetObjectCommand({ Bucket: bucket, Key: entry.thumbKey })
            )) as { Body?: unknown };
            await streamS3BodyToFileAtomic(thumbResp.Body, thumbFull);
          }

          // Verify MXD1 thumb decrypts with this vault's Master Key (prevents broken/mismatched entries)
          if (masterKey && fs.existsSync(thumbFull)) {
            await inspectMxdFileStream(thumbFull, masterKey);
          }

          const blobFull = store.blobPathFor(entry.dedupId);
          const hasLocalBlob = fs.existsSync(blobFull) && fs.statSync(blobFull).size >= 32;
          let mimeType = 'image/jpeg';
          let ext = 'jpg';
          let isVideo = false;
          let originalSizeBytes = Math.max(0, entry.blobSize - 32);
          let encryptedSizeBytes = entry.blobSize;
          let blobSha256 = '';

          if (hasLocalBlob) {
            encryptedSizeBytes = fs.statSync(blobFull).size;
            blobSha256 = await computeSha256File(blobFull);
            if (masterKey) {
              const inspected = await inspectMxdFileStream(blobFull, masterKey);
              mimeType = inspected.mimeType;
              ext = inspected.ext;
              isVideo = inspected.isVideo;
              originalSizeBytes = inspected.originalSizeBytes;
            }
          } else if (masterKey) {
            try {
              const peekResp = (await s3.send(
                new GetObjectCommand({ Bucket: bucket, Key: entry.blobKey, Range: 'bytes=0-95' })
              )) as { Body?: unknown };
              if (peekResp?.Body) {
                const prefixBuf = await streamToBuffer(peekResp.Body);
                const peeked = peekMxdBufferHeader(prefixBuf, masterKey);
                if (peeked.mimeType !== 'application/octet-stream') {
                  mimeType = peeked.mimeType;
                  ext = peeked.ext;
                  isVideo = peeked.isVideo;
                }
              }
            } catch {
              // Range peek optional; Phase 2 ensureBlobLocal also verifies & updates
            }
          }

          const thumbSizeBytes = fs.existsSync(thumbFull) ? fs.statSync(thumbFull).size : 0;
          const now = Date.now();

          return {
            uuid: crypto.randomUUID(),
            originalFilename: `${isVideo ? 'VID' : 'IMG'}_${entry.dedupId.slice(0, 12)}.${ext}`,
            mimeType,
            captureTimestamp: entry.lastModifiedMs || now,
            importedAt: now,
            originalSizeBytes,
            encryptedSizeBytes,
            thumbSizeBytes,
            dedupId: entry.dedupId,
            blobSha256,
            isVideo,
            durationMs: 0,
            width: 0,
            height: 0,
            phoneSynced: true,
            pcSynced: hasLocalBlob,
            hfSynced: true,
            githubSynced: false,
            favorite: false,
            albums: [],
            aiTags: [],
            trashedAt: null,
            purgeAt: null,
            integrityStatus: hasLocalBlob ? 'verified' : 'unverified',
            lastVerifiedAt: hasLocalBlob ? now : null,
          };
        } catch (err) {
          errors.push(
            `${entry.dedupId.slice(0, 12)}: ${err instanceof Error ? err.message : 'Thumbnail index failed'}`
          );
          return null;
        }
      })
    );

    for (const item of results) {
      if (item) {
        pendingItems.push(item);
        indexed++;
      }
    }

    if (pendingItems.length >= SAVE_EVERY) {
      appendUniqueItems(store, pendingItems);
      pendingItems.length = 0;
    }

    setPullStatus(store, {
      indexed,
      errors: errors.slice(0, 20),
      message: `Indexed ${indexed}/${unindexed.length} thumbnails from Hugging Face…`,
    });
  }

  if (pendingItems.length > 0) {
    appendUniqueItems(store, pendingItems);
  }

  return { totalRemote: remoteEntries.length, indexed, skippedExisting, errors };
}

/**
 * Background Phase 2: Downloads remaining full-res `.mxd` blobs onto D:\MAXXENDATA\blobs\.
 * Uses ensureBlobLocal (singleflight + SHA/disk check) so existing files are never re-downloaded.
 */
export async function cacheMissingBlobsInBackground(
  store: VaultStore,
  s3Override?: HfS3Like
): Promise<{
  cached: number;
  skippedExisting: number;
  errors: string[];
}> {
  const db = store.getDatabase();
  const s3: HfS3Like = s3Override ?? createHfS3Client(db.config);
  const candidates = db.items.filter((i) => i.trashedAt === null);

  let cached = 0;
  let skippedExisting = 0;
  const errors: string[] = [];

  setPullStatus(store, {
    running: true,
    phase: 'caching',
    cachedBlobs: 0,
    message: `Caching originals to D:\\ (${candidates.length} total)…`,
  });

  const BLOB_CONCURRENCY = 6;
  for (let i = 0; i < candidates.length; i += BLOB_CONCURRENCY) {
    const batch = candidates.slice(i, i + BLOB_CONCURRENCY);
    await Promise.all(
      batch.map(async (item) => {
        try {
          const res = await ensureBlobLocal(store, item.dedupId, s3);
          if (res.downloaded) {
            cached++;
          } else {
            skippedExisting++;
          }
        } catch (err) {
          errors.push(
            `${item.originalFilename}: ${err instanceof Error ? err.message : 'Cache failed'}`
          );
        }
      })
    );

    setPullStatus(store, {
      cachedBlobs: cached,
      skippedExisting,
      errors: errors.slice(0, 20),
      message: `Cached ${cached} new • ${skippedExisting} already on D:\\ (${i + batch.length}/${candidates.length})`,
    });
  }

  return { cached, skippedExisting, errors };
}

/**
 * Starts non-blocking 2-phase HF pull (singleflight per vault root):
 * Awaits fast Phase 1 (thumbnails-first, ~5-10s) so the caller immediately sees all items,
 * then runs Phase 2 (full-res D:\ caching) in the background without blocking HTTP.
 */
export async function startThumbnailsFirstHfPull(
  store: VaultStore,
  s3Override?: HfS3Like
): Promise<{
  indexed: number;
  totalRemote: number;
  skippedExisting: number;
  backgroundRunning: boolean;
  status: HfPullStatus;
}> {
  const existingJob = activePullJobs.get(store.rootDir);
  if (existingJob) {
    const status = getHfPullStatus(store);
    return {
      indexed: status.indexed,
      totalRemote: status.totalRemote,
      skippedExisting: status.skippedExisting,
      backgroundRunning: true,
      status,
    };
  }

  const indexResult = await indexThumbnailsFromHF(store, s3Override);

  const bgJob = (async () => {
    try {
      const cacheRes = await cacheMissingBlobsInBackground(store, s3Override);
      const allErrors = [...indexResult.errors, ...cacheRes.errors].slice(0, 20);
      setPullStatus(store, {
        running: false,
        phase: 'idle',
        totalRemote: indexResult.totalRemote,
        indexed: indexResult.indexed,
        cachedBlobs: cacheRes.cached,
        skippedExisting: cacheRes.skippedExisting,
        errors: allErrors,
        message:
          allErrors.length > 0
            ? `Synced with ${allErrors.length} error(s): ${allErrors[0]}`
            : `Synced ${indexResult.totalRemote} item(s) • ${cacheRes.cached} newly cached, ${cacheRes.skippedExisting} already on D:\\`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Background HF cache failed';
      setPullStatus(store, {
        running: false,
        phase: 'idle',
        errors: [msg],
        message: msg,
      });
    } finally {
      activePullJobs.delete(store.rootDir);
    }
  })();

  activePullJobs.set(store.rootDir, bgJob);

  return {
    indexed: indexResult.indexed,
    totalRemote: indexResult.totalRemote,
    skippedExisting: indexResult.skippedExisting,
    backgroundRunning: true,
    status: getHfPullStatus(store),
  };
}

export function triggerAutoHfDiscovery(store: VaultStore): void {
  const db = store.getDatabase();
  const hasHf = Boolean(db.config.hfBucket && db.config.hfAccessKey && db.config.hfSecretKey);
  if (!hasHf || !store.isUnlocked() || activePullJobs.has(store.rootDir)) return;
  startThumbnailsFirstHfPull(store).catch(() => {});
}

export async function restoreMissingFromHF(
  store: VaultStore,
  s3Override?: HfS3Like
): Promise<{
  restored: number;
  discovered: number;
  skippedExisting: number;
  errors: string[];
}> {
  const indexRes = await indexThumbnailsFromHF(store, s3Override);
  const cacheRes = await cacheMissingBlobsInBackground(store, s3Override);
  const errors = [...indexRes.errors, ...cacheRes.errors];
  setPullStatus(store, {
    running: false,
    phase: 'idle',
    totalRemote: indexRes.totalRemote,
    indexed: indexRes.indexed,
    cachedBlobs: cacheRes.cached,
    skippedExisting: cacheRes.skippedExisting,
    errors: errors.slice(0, 20),
    message: `Restored ${cacheRes.cached} blob(s), ${cacheRes.skippedExisting} already on D:\\`,
  });

  return {
    restored: indexRes.indexed > 0 ? Math.max(indexRes.indexed, cacheRes.cached) : cacheRes.cached,
    discovered: indexRes.indexed,
    skippedExisting: cacheRes.skippedExisting,
    errors,
  };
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