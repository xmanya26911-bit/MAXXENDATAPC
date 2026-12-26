/**
 * MAXXENDATA Edge Worker (Cloudflare Workers + D1)
 *
 * Zero-Knowledge global edge companion API compatible 1:1 with Android `PcVaultClient.kt`.
 * - Encrypted `.mxd` blobs & `.thumb.mxd` thumbnails remain in Hugging Face S3.
 * - Master Passphrase / Master Key NEVER leave the user's devices.
 * - Metadata, dedup checks, tombstones, AI sync, and profile sync run in D1 (APAC).
 * - No scheduled cron triggers: OTA mirroring is triggered directly by GitHub Actions,
 *   and D1 writes are strictly diffed so unchanged rows incur zero D1 write operations.
 */

export interface Env {
  DB: D1Database;
  OTA_KV?: KVNamespace;
  COMPANION_TOKEN: string;
  RENDER_BACKUP_URL?: string;
  HF_ENDPOINT?: string;
  HF_BUCKET?: string;
  HF_PREFIX?: string;
  HF_REGION?: string;
  HF_ACCESS_KEY?: string;
  HF_SECRET_KEY?: string;
}

type OtaPlatform = 'android' | 'pc';

interface OtaReleaseRow {
  platform: OtaPlatform;
  version_code: number;
  version_name: string;
  tag_name: string;
  file_name: string;
  sha256: string;
  size_bytes: number;
  commit_sha: string;
  release_notes: string;
  published_at: string;
  asset_id: number;
  chunk_size: number;
  total_chunks: number;
  ready_at: number;
  updated_at: number;
}

interface OtaSyncJobRow {
  platform: OtaPlatform;
  version_code: number;
  version_name: string;
  tag_name: string;
  file_name: string;
  sha256: string;
  size_bytes: number;
  commit_sha: string;
  release_notes: string;
  published_at: string;
  asset_id: number;
  download_url: string;
  chunk_size: number;
  total_chunks: number;
  next_chunk: number;
  received_bytes: number;
  status: 'downloading' | 'ready' | 'failed';
  error_msg: string;
  started_at: number;
  updated_at: number;
}

interface GhAssetLite {
  id: number;
  name: string;
  size: number;
  url: string;
  browser_download_url?: string;
}

interface GhReleaseLite {
  tag_name: string;
  body?: string;
  draft: boolean;
  published_at?: string;
  assets: GhAssetLite[];
}

const OTA_CHUNK_SIZE = 16 * 1024 * 1024; // 16 MiB (safe under 25 MiB KV cap & 128 MB RAM)
const OTA_MAX_FILE_BYTES = 300 * 1024 * 1024;
const OTA_GITHUB_OWNER = 'xmanya26911-bit';
const OTA_REPOS: Record<OtaPlatform, string> = {
  android: 'MAXXENDATA',
  pc: 'MAXXENDATAPC',
};
const OTA_ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'maxxendata-ota.vercel.app',
]);

interface MediaRow {
  dedup_id: string;
  uuid: string;
  original_filename: string;
  mime_type: string;
  capture_timestamp: number;
  imported_at: number;
  original_size_bytes: number;
  encrypted_size_bytes: number;
  thumb_size_bytes: number;
  blob_sha256: string;
  is_video: number;
  duration_ms: number;
  width: number;
  height: number;
  pc_synced: number;
  hf_synced: number;
  latitude: number | null;
  longitude: number | null;
  place_name: string;
  camera_model: string;
  subsec_time_ms: number;
  burst_group_id: string;
  ai_tags_json: string;
  ai_caption: string;
  ai_category: string;
  aesthetic_score: number;
  highlight_start_ms: number;
  highlight_end_ms: number;
  is_3d_capable: number;
  subject_box_json: string | null;
  ai_indexed_at: number | null;
  trashed_at: number | null;
  updated_at: number;
}

interface IncomingMediaItem {
  uuid?: string;
  dedupId?: string;
  originalFilename?: string;
  mimeType?: string;
  captureTimestamp?: number;
  importedAt?: number;
  originalSizeBytes?: number;
  encryptedSizeBytes?: number;
  thumbSizeBytes?: number;
  blobSha256?: string;
  isVideo?: boolean;
  durationMs?: number;
  width?: number;
  height?: number;
  pcSynced?: boolean;
  hfSynced?: boolean;
  latitude?: number | null;
  longitude?: number | null;
  placeName?: string;
  cameraModel?: string;
  subSecTimeMs?: number;
  burstGroupId?: string;
  aiTags?: string[];
  aiCaption?: string;
  aiCategory?: string;
  aestheticScore?: number;
  highlightStartMs?: number;
  highlightEndMs?: number;
  is3DCapable?: boolean;
  subjectBox?: number[] | null;
  aiIndexedAt?: number | null;
  trashedAt?: number | null;
}

interface KeepAliveStatus {
  configured: boolean;
  url: string;
  lastPingOk: boolean;
  lastStatus: number;
  lastLatencyMs: number;
  lastCheckedAt: number;
  lastError: string;
}

const DEDUP_RE = /^[a-z0-9_-]{8,128}$/i;
const encoder = new TextEncoder();

// Short isolate-level memo caches for public metadata endpoints (eliminates redundant D1 round-trips on bursts).
const HEALTH_CACHE_TTL_MS = 15_000;
const OTA_LATEST_CACHE_TTL_MS = 30_000;
const OTA_STATUS_CACHE_TTL_MS = 15_000;
let cachedHealth: { json: string; expiresAt: number } | null = null;
const cachedOtaLatest = new Map<string, { json: string; status: number; expiresAt: number }>();
let cachedOtaStatus: { json: string; expiresAt: number } | null = null;

function invalidateHealthCache(): void {
  cachedHealth = null;
}

function invalidateOtaCaches(): void {
  cachedOtaLatest.clear();
  cachedOtaStatus = null;
  cachedHealth = null;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match, Range',
  'Access-Control-Expose-Headers':
    'ETag, Accept-Ranges, Content-Range, Content-Length, X-MXD-OTA-Source, X-MXD-OTA-Cache',
};

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function extractBearer(req: Request, url: URL): string {
  const auth = req.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const st = url.searchParams.get('st');
  return st ? st.trim() : '';
}

async function timingSafeTokenEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function sanitizeDedupId(raw: string): string | null {
  const clean = raw.trim().toLowerCase();
  return DEDUP_RE.test(clean) ? clean : null;
}

function hasHfProxy(env: Env): boolean {
  return Boolean(
    env.HF_BUCKET?.trim() && env.HF_ACCESS_KEY?.trim() && env.HF_SECRET_KEY?.trim()
  );
}

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(data: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(data)));
}

async function hmacRaw(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(msg));
}

function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

async function signedHfFetch(
  env: Env,
  method: 'GET' | 'HEAD' | 'DELETE',
  objectKey: string,
  queryParams: Record<string, string> = {}
): Promise<Response> {
  const endpointRaw = (env.HF_ENDPOINT || 'https://s3.hf.co').trim().replace(/\/+$/, '');
  const endpointUrl = new URL(endpointRaw);
  const bucket = env.HF_BUCKET!.trim();
  const region = (env.HF_REGION || 'us-east-1').trim();
  const accessKey = env.HF_ACCESS_KEY!.trim();
  const secretKey = env.HF_SECRET_KEY!.trim();

  const encodedKey = objectKey
    ? objectKey.split('/').map(encodeRfc3986).join('/')
    : '';
  const canonicalUri = encodedKey
    ? `/${encodeRfc3986(bucket)}/${encodedKey}`
    : `/${encodeRfc3986(bucket)}`;

  const canonicalQuery = Object.keys(queryParams)
    .sort()
    .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
    .join('&');

  const targetUrl = `${endpointUrl.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = await sha256Hex('');

  const canonicalHeaders =
    `host:${endpointUrl.host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = await hmacRaw(encoder.encode(`AWS4${secretKey}`), dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, 's3');
  const kSigning = await hmacRaw(kService, 'aws4_request');
  const signature = toHex(await hmacRaw(kSigning, stringToSign));

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return fetch(targetUrl, {
    method,
    headers: {
      Host: endpointUrl.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization,
    },
  });
}

function buildHfKey(env: Env, kind: 'blob' | 'thumb', dedupId: string): string {
  const prefix = (env.HF_PREFIX || '').trim().replace(/^\/+|\/+$/g, '');
  const rel = kind === 'blob' ? `blobs/${dedupId}.mxd` : `thumbs/${dedupId}.thumb.mxd`;
  return prefix ? `${prefix}/${rel}` : rel;
}

function extractXmlTag(block: string, tag: string): string {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  return m ? m[1].trim() : '';
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

async function syncHfBucketToD1(env: Env): Promise<{
  configured: boolean;
  scanned: number;
  inserted: number;
  updated: number;
  skippedExisting: number;
  errors: string[];
  updatedAt: number;
}> {
  if (!hasHfProxy(env)) {
    return {
      configured: false,
      scanned: 0,
      inserted: 0,
      updated: 0,
      skippedExisting: 0,
      errors: [],
      updatedAt: await getTimelineUpdatedAt(env.DB),
    };
  }

  const prefixClean = (env.HF_PREFIX || '').trim().replace(/^\/+|\/+$/g, '');
  const listPrefix = prefixClean ? `${prefixClean}/blobs/` : 'blobs/';
  const thumbMap = new Map<string, number>();
  const blobs: Array<{ dedupId: string; size: number; lastModifiedMs: number }> = [];
  const errors: string[] = [];

  // Paginate ListObjectsV2 for blobs/
  let token = '';
  for (let page = 0; page < 15; page++) {
    const qp: Record<string, string> = { 'list-type': '2', prefix: listPrefix, 'max-keys': '1000' };
    if (token) qp['continuation-token'] = token;
    const resp = await signedHfFetch(env, 'GET', '', qp);
    if (!resp.ok) {
      errors.push(`HF ListObjectsV2 blobs HTTP ${resp.status}`);
      break;
    }
    const xml = await resp.text();
    const blocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/gi) || [];
    for (const blk of blocks) {
      const key = decodeXmlEntities(extractXmlTag(blk, 'Key'));
      if (!key.endsWith('.mxd')) continue;
      const base = key.slice(key.lastIndexOf('/') + 1, -4);
      const dedupId = sanitizeDedupId(base);
      if (!dedupId) continue;
      const size = Number(extractXmlTag(blk, 'Size') || 0) || 0;
      const lm = Date.parse(extractXmlTag(blk, 'LastModified') || '') || Date.now();
      blobs.push({ dedupId, size, lastModifiedMs: lm });
    }
    const truncated = extractXmlTag(xml, 'IsTruncated').toLowerCase() === 'true';
    token = truncated ? decodeXmlEntities(extractXmlTag(xml, 'NextContinuationToken')) : '';
    if (!token) break;
  }

  // Paginate ListObjectsV2 for thumbs/ so vaults > 1,000 items stay accurate
  const thumbPrefix = prefixClean ? `${prefixClean}/thumbs/` : 'thumbs/';
  let thumbToken = '';
  for (let page = 0; page < 15; page++) {
    const tqp: Record<string, string> = {
      'list-type': '2',
      prefix: thumbPrefix,
      'max-keys': '1000',
    };
    if (thumbToken) tqp['continuation-token'] = thumbToken;
    const tResp = await signedHfFetch(env, 'GET', '', tqp).catch(() => null);
    if (!tResp || !tResp.ok) break;
    const tXml = await tResp.text();
    const tBlocks = tXml.match(/<Contents>[\s\S]*?<\/Contents>/gi) || [];
    for (const blk of tBlocks) {
      const key = decodeXmlEntities(extractXmlTag(blk, 'Key'));
      if (!key.endsWith('.thumb.mxd')) continue;
      const base = key.slice(key.lastIndexOf('/') + 1, -10);
      const dedupId = sanitizeDedupId(base);
      if (dedupId) {
        thumbMap.set(dedupId, Number(extractXmlTag(blk, 'Size') || 0) || 0);
      }
    }
    const tTrunc = extractXmlTag(tXml, 'IsTruncated').toLowerCase() === 'true';
    thumbToken = tTrunc ? decodeXmlEntities(extractXmlTag(tXml, 'NextContinuationToken')) : '';
    if (!thumbToken) break;
  }

  const [existingRes, tombRes, cachedCountRow] = await Promise.all([
    env.DB.prepare(
      'SELECT dedup_id, hf_synced, encrypted_size_bytes, thumb_size_bytes, trashed_at FROM media_items'
    ).all<{
      dedup_id: string;
      hf_synced: number;
      encrypted_size_bytes: number;
      thumb_size_bytes: number;
      trashed_at: number | null;
    }>(),
    env.DB.prepare('SELECT dedup_id FROM deleted_tombstones').all<{ dedup_id: string }>(),
    env.DB.prepare("SELECT value FROM vault_meta WHERE key = 'item_count'").first<{
      value: string;
    }>(),
  ]);
  const existingMap = new Map<
    string,
    { hf_synced: number; encrypted_size_bytes: number; thumb_size_bytes: number; trashed_at: number | null }
  >();
  let activeCount = 0;
  for (const r of existingRes.results || []) {
    existingMap.set(r.dedup_id.toLowerCase(), r);
    if (r.trashed_at === null) activeCount++;
  }
  const tombSet = new Set((tombRes.results || []).map((r) => r.dedup_id.toLowerCase()));

  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  let inserted = 0;
  let updated = 0;
  let skippedExisting = 0;

  for (const b of blobs) {
    if (tombSet.has(b.dedupId)) {
      skippedExisting++;
      continue;
    }
    const existing = existingMap.get(b.dedupId);
    if (existing) {
      const thumbSize = thumbMap.get(b.dedupId) ?? 0;
      const nextEnc = Math.max(existing.encrypted_size_bytes, b.size);
      const nextThumb = Math.max(existing.thumb_size_bytes, thumbSize);
      if (
        existing.hf_synced === 1 &&
        nextEnc === existing.encrypted_size_bytes &&
        nextThumb === existing.thumb_size_bytes
      ) {
        skippedExisting++;
        continue;
      }
      stmts.push(
        env.DB.prepare(
          'UPDATE media_items SET hf_synced = 1, encrypted_size_bytes = ?, thumb_size_bytes = ? WHERE dedup_id = ?'
        ).bind(nextEnc, nextThumb, b.dedupId)
      );
      updated++;
      skippedExisting++;
      continue;
    }
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO media_items (
          dedup_id, uuid, original_filename, mime_type, capture_timestamp, imported_at,
          original_size_bytes, encrypted_size_bytes, thumb_size_bytes, blob_sha256,
          is_video, duration_ms, width, height, pc_synced, hf_synced,
          ai_tags_json, ai_caption, ai_category, aesthetic_score,
          highlight_start_ms, highlight_end_ms, is_3d_capable, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,0,0,0,0,0,1,'[]','','',0.5,0,0,0,?)`
      ).bind(
        b.dedupId,
        b.dedupId,
        `IMG_${b.dedupId.slice(0, 12)}.jpg`,
        'application/octet-stream',
        b.lastModifiedMs,
        b.lastModifiedMs,
        Math.max(0, b.size - 32),
        b.size,
        thumbMap.get(b.dedupId) ?? 0,
        '',
        now
      )
    );
    inserted++;
    activeCount++;
  }

  for (let i = 0; i < stmts.length; i += 80) {
    await env.DB.batch(stmts.slice(i, i + 80));
  }

  const finalMeta: D1PreparedStatement[] = [];
  if (inserted > 0 || updated > 0) {
    finalMeta.push(
      env.DB.prepare(
        "INSERT INTO vault_meta (key, value, updated_at) VALUES ('hf_last_sync_at', ?, ?) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
      ).bind(String(now), now)
    );
  }
  if (inserted > 0 || !cachedCountRow) {
    finalMeta.push(setItemCountStmt(env.DB, activeCount, now));
  }
  if (inserted > 0) {
    finalMeta.push(touchTimelineStmt(env.DB, now));
  }
  if (finalMeta.length > 0) {
    await env.DB.batch(finalMeta);
    invalidateHealthCache();
  }

  return {
    configured: true,
    scanned: blobs.length,
    inserted,
    updated,
    skippedExisting,
    errors,
    updatedAt: inserted > 0 ? now : await getTimelineUpdatedAt(env.DB),
  };
}

async function pingRenderBackup(env: Env): Promise<KeepAliveStatus> {
  const rawUrl = (env.RENDER_BACKUP_URL || '').trim().replace(/\/+$/, '');
  const now = Date.now();
  if (!rawUrl) {
    return {
      configured: false,
      url: '',
      lastPingOk: false,
      lastStatus: 0,
      lastLatencyMs: 0,
      lastCheckedAt: now,
      lastError: '',
    };
  }

  const start = Date.now();
  let ok = false;
  let status = 0;
  let error = '';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const resp = await fetch(`${rawUrl}/api/health`, {
        method: 'GET',
        headers: { 'User-Agent': 'MAXXENDATA-Edge-KeepAlive/1.0' },
        signal: controller.signal,
      });
      status = resp.status;
      ok = resp.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    error = err instanceof Error ? err.message : 'Ping failed';
  }

  const payload: KeepAliveStatus = {
    configured: true,
    url: rawUrl,
    lastPingOk: ok,
    lastStatus: status,
    lastLatencyMs: Date.now() - start,
    lastCheckedAt: now,
    lastError: error,
  };

  await env.DB.prepare(
    "INSERT INTO vault_meta (key, value, updated_at) VALUES ('render_keepalive_status', ?, ?) " +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  )
    .bind(JSON.stringify(payload), now)
    .run();

  return payload;
}

async function getKeepAliveStatus(env: Env): Promise<KeepAliveStatus> {
  const rawUrl = (env.RENDER_BACKUP_URL || '').trim().replace(/\/+$/, '');
  if (!rawUrl) {
    return {
      configured: false,
      url: '',
      lastPingOk: false,
      lastStatus: 0,
      lastLatencyMs: 0,
      lastCheckedAt: 0,
      lastError: '',
    };
  }
  const row = await env.DB.prepare(
    "SELECT value FROM vault_meta WHERE key = 'render_keepalive_status'"
  ).first<{ value: string }>();
  if (row?.value) {
    try {
      return JSON.parse(row.value) as KeepAliveStatus;
    } catch {
      // ignore malformed
    }
  }
  return {
    configured: true,
    url: rawUrl,
    lastPingOk: false,
    lastStatus: 0,
    lastLatencyMs: 0,
    lastCheckedAt: 0,
    lastError: 'Pending first cron ping',
  };
}

function rowToTimelineItem(row: MediaRow) {
  let aiTags: string[] = [];
  try {
    const parsed = JSON.parse(row.ai_tags_json || '[]');
    if (Array.isArray(parsed)) aiTags = parsed.map(String);
  } catch {
    aiTags = [];
  }
  let subjectBox: number[] | null = null;
  if (row.subject_box_json) {
    try {
      const parsed = JSON.parse(row.subject_box_json);
      if (Array.isArray(parsed) && parsed.length === 4) subjectBox = parsed.map(Number);
    } catch {
      subjectBox = null;
    }
  }
  return {
    uuid: row.uuid,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    captureTimestamp: row.capture_timestamp,
    importedAt: row.imported_at,
    originalSizeBytes: row.original_size_bytes,
    encryptedSizeBytes: row.encrypted_size_bytes,
    thumbSizeBytes: row.thumb_size_bytes,
    dedupId: row.dedup_id,
    blobSha256: row.blob_sha256,
    isVideo: Boolean(row.is_video),
    durationMs: row.duration_ms,
    width: row.width,
    height: row.height,
    pcSynced: Boolean(row.pc_synced),
    hfSynced: Boolean(row.hf_synced),
    latitude: row.latitude,
    longitude: row.longitude,
    placeName: row.place_name,
    cameraModel: row.camera_model,
    subSecTimeMs: row.subsec_time_ms,
    burstGroupId: row.burst_group_id,
    aiTags,
    aiCaption: row.ai_caption,
    aiCategory: row.ai_category,
    aestheticScore: row.aesthetic_score,
    highlightStartMs: row.highlight_start_ms,
    highlightEndMs: row.highlight_end_ms,
    is3DCapable: Boolean(row.is_3d_capable),
    subjectBox,
    aiIndexedAt: row.ai_indexed_at,
  };
}

async function getVaultMetaMap(db: D1Database, keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (keys.length === 0) return out;
  const placeholders = keys.map(() => '?').join(',');
  const res = await db
    .prepare(`SELECT key, value FROM vault_meta WHERE key IN (${placeholders})`)
    .bind(...keys)
    .all<{ key: string; value: string }>();
  for (const r of res.results || []) {
    out.set(r.key, r.value);
  }
  return out;
}

async function getTimelineUpdatedAt(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT value FROM vault_meta WHERE key = 'timeline_updated_at'")
    .first<{ value: string }>();
  const n = Number(row?.value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function touchTimelineStmt(db: D1Database, ts: number): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO vault_meta (key, value, updated_at) VALUES ('timeline_updated_at', ?, ?) " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    )
    .bind(String(ts), ts);
}

function setItemCountStmt(db: D1Database, count: number, ts: number): D1PreparedStatement {
  const safe = Math.max(0, Math.round(count));
  return db
    .prepare(
      "INSERT INTO vault_meta (key, value, updated_at) VALUES ('item_count', ?, ?) " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    )
    .bind(String(safe), ts);
}

async function getCachedItemCount(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT value FROM vault_meta WHERE key = 'item_count'")
    .first<{ value: string }>();
  if (row) {
    const n = Number(row.value);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  // One-time fallback seed if item_count key has not been populated yet.
  const countRow = await db
    .prepare('SELECT COUNT(*) AS cnt FROM media_items WHERE trashed_at IS NULL')
    .first<{ cnt: number }>();
  const cnt = countRow?.cnt ?? 0;
  await setItemCountStmt(db, cnt, Date.now()).run();
  return cnt;
}

async function deleteEverywhere(
  env: Env,
  rawIds: string[],
  alsoDeleteHf: boolean
): Promise<{
  deletedCount: number;
  hfDeletedCount: number;
  deletedDedupIds: string[];
  hfErrors: string[];
}> {
  const cleanIds = Array.from(
    new Set(rawIds.map((id) => sanitizeDedupId(String(id))).filter((x): x is string => x !== null))
  );
  if (cleanIds.length === 0) {
    return { deletedCount: 0, hfDeletedCount: 0, deletedDedupIds: [], hfErrors: [] };
  }

  // Diff against existing tombstones and media_items so repeated delete-batch calls write 0 rows.
  const existingTombSet = new Set<string>();
  const existingMediaMap = new Map<string, { trashed_at: number | null }>();
  for (let i = 0; i < cleanIds.length; i += 80) {
    const slice = cleanIds.slice(i, i + 80);
    const placeholders = slice.map(() => '?').join(',');
    const [tRes, mRes] = await Promise.all([
      env.DB.prepare(`SELECT dedup_id FROM deleted_tombstones WHERE dedup_id IN (${placeholders})`)
        .bind(...slice)
        .all<{ dedup_id: string }>(),
      env.DB.prepare(
        `SELECT dedup_id, trashed_at FROM media_items WHERE dedup_id IN (${placeholders})`
      )
        .bind(...slice)
        .all<{ dedup_id: string; trashed_at: number | null }>(),
    ]);
    for (const r of tRes.results || []) existingTombSet.add(r.dedup_id.toLowerCase());
    for (const r of mRes.results || []) existingMediaMap.set(r.dedup_id.toLowerCase(), r);
  }

  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  let activeRemoved = 0;
  let mutated = false;
  for (const id of cleanIds) {
    if (!existingTombSet.has(id)) {
      stmts.push(
        env.DB.prepare(
          'INSERT INTO deleted_tombstones (dedup_id, deleted_at) VALUES (?, ?) ' +
            'ON CONFLICT(dedup_id) DO UPDATE SET deleted_at = excluded.deleted_at'
        ).bind(id, now)
      );
      mutated = true;
    }
    const existingMedia = existingMediaMap.get(id);
    if (existingMedia) {
      stmts.push(env.DB.prepare('DELETE FROM media_items WHERE dedup_id = ?').bind(id));
      if (existingMedia.trashed_at === null) activeRemoved++;
      mutated = true;
    }
  }
  if (mutated) {
    stmts.push(touchTimelineStmt(env.DB, now));
    if (activeRemoved > 0) {
      const currentCount = await getCachedItemCount(env.DB);
      stmts.push(setItemCountStmt(env.DB, currentCount - activeRemoved, now));
    }
    await env.DB.batch(stmts);
    invalidateHealthCache();
  }

  const thumbCache = (caches as unknown as { default?: Cache }).default;
  if (thumbCache) {
    await Promise.allSettled(
      cleanIds.map((id) =>
        thumbCache.delete(new Request(`https://cache.maxxendata.internal/thumbs/${id}`))
      )
    );
  }

  let hfDeletedCount = 0;
  const hfErrors: string[] = [];
  if (alsoDeleteHf && hasHfProxy(env)) {
    for (const id of cleanIds) {
      try {
        const [rBlob, rThumb] = await Promise.all([
          signedHfFetch(env, 'DELETE', buildHfKey(env, 'blob', id)),
          signedHfFetch(env, 'DELETE', buildHfKey(env, 'thumb', id)),
        ]);
        if (rBlob.ok || rBlob.status === 404 || rThumb.ok || rThumb.status === 404) {
          hfDeletedCount++;
        } else {
          hfErrors.push(`${id.slice(0, 12)}: HF HTTP ${rBlob.status}`);
        }
      } catch (err) {
        hfErrors.push(`${id.slice(0, 12)}: ${err instanceof Error ? err.message : 'HF delete error'}`);
      }
    }
  }

  return {
    deletedCount: cleanIds.length,
    hfDeletedCount,
    deletedDedupIds: cleanIds,
    hfErrors,
  };
}

function resolveOtaPlatform(raw: string | null | undefined): OtaPlatform {
  const val = String(raw || '').trim().toLowerCase();
  return val === 'pc' || val === 'win' || val === 'windows' || val === 'exe' ? 'pc' : 'android';
}

function otaChunkKey(platform: OtaPlatform, versionCode: number, idx: number): string {
  return `ota/${platform}/${versionCode}/${idx}`;
}

function otaChunkCacheReq(platform: OtaPlatform, versionCode: number, idx: number): Request {
  return new Request(`https://cache.maxxendata.internal/ota/${platform}/${versionCode}/${idx}`);
}

function isAllowedOtaHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && OTA_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseVersionCodeFallback(tagName: string, body = ''): number {
  const codeMatch = /versionCode[:=\s]+(\d+)/i.exec(body);
  if (codeMatch) return Number(codeMatch[1]);
  const parts = tagName.replace(/^(pc-)?v/i, '').split('.').map((n) => parseInt(n, 10));
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
    return parts[0] * 10000 + parts[1] * 100 + parts[2];
  }
  return 1;
}

function otaRowToPayload(row: OtaReleaseRow, origin: string) {
  const dlUrl = `${origin.replace(/\/+$/, '')}/api/ota/download?platform=${row.platform}&versionCode=${row.version_code}`;
  return {
    platform: row.platform,
    versionCode: row.version_code,
    versionName: row.version_name,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    fileName: row.file_name,
    apkName: row.file_name,
    ...(row.platform === 'pc' ? { exeName: row.file_name } : {}),
    assetId: row.asset_id,
    tagName: row.tag_name,
    releaseNotes: row.release_notes,
    publishedAt: row.published_at,
    commitSha: row.commit_sha,
    downloadUrl: dlUrl,
    cdnProvider: 'cloudflare-kv',
    mirrorStatus: 'ready',
    readyAt: row.ready_at,
  };
}

async function resolveSignedOtaUrl(sourceUrl: string): Promise<string> {
  if (!isAllowedOtaHost(sourceUrl)) {
    throw new Error('Blocked disallowed OTA host.');
  }
  const resp = await fetch(sourceUrl, {
    method: 'GET',
    headers: { 'User-Agent': 'MAXXENDATA-Edge-OTA-Mirror/1.0' },
    redirect: 'manual',
  });
  const loc = resp.headers.get('location');
  if ((resp.status === 301 || resp.status === 302 || resp.status === 307 || resp.status === 308) && loc) {
    if (!isAllowedOtaHost(loc)) {
      throw new Error('Blocked disallowed OTA redirect target.');
    }
    return loc;
  }
  if (resp.ok) {
    // Cancel body immediately; URL itself accepts direct Range GET
    resp.body?.cancel().catch(() => undefined);
    return sourceUrl;
  }
  throw new Error(`Failed to resolve signed OTA asset URL (HTTP ${resp.status}).`);
}

async function fetchLatestGithubOtaMeta(platform: OtaPlatform): Promise<{
  versionCode: number;
  versionName: string;
  tagName: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  commitSha: string;
  releaseNotes: string;
  publishedAt: string;
  assetId: number;
  sourceUrl: string;
} | null> {
  const repo = OTA_REPOS[platform];
  const ext = platform === 'pc' ? '.exe' : '.apk';
  const metaName = platform === 'pc' ? 'release-meta-pc.json' : 'release-meta.json';
  const ghResp = await fetch(
    `https://api.github.com/repos/${OTA_GITHUB_OWNER}/${repo}/releases?per_page=10`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'MAXXENDATA-Edge-OTA-Mirror/1.0',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }
  );
  if (!ghResp.ok) {
    throw new Error(`GitHub releases API HTTP ${ghResp.status} for ${repo}`);
  }
  const releases = (await ghResp.json()) as GhReleaseLite[];
  const matched = releases.find(
    (rel) => !rel.draft && rel.assets?.some((a) => a.name.toLowerCase().endsWith(ext))
  );
  if (!matched) return null;

  const binAsset = matched.assets.find((a) => a.name.toLowerCase().endsWith(ext))!;
  let meta: {
    versionCode?: number;
    versionName?: string;
    sha256?: string;
    sizeBytes?: number;
    commitSha?: string;
    releaseNotes?: string;
  } | null = null;

  const metaAsset =
    matched.assets.find((a) => a.name === metaName) ||
    matched.assets.find((a) => a.name === 'release-meta.json');
  if (metaAsset?.browser_download_url && isAllowedOtaHost(metaAsset.browser_download_url)) {
    const mResp = await fetch(metaAsset.browser_download_url, {
      headers: { 'User-Agent': 'MAXXENDATA-Edge-OTA-Mirror/1.0' },
      redirect: 'follow',
    }).catch(() => null);
    if (mResp && mResp.ok) {
      meta = (await mResp.json().catch(() => null)) as typeof meta;
    }
  }

  const sizeBytes = Number(meta?.sizeBytes || binAsset.size || 0);
  if (!sizeBytes || sizeBytes > OTA_MAX_FILE_BYTES) {
    throw new Error(`Invalid or oversized OTA binary (${sizeBytes} bytes).`);
  }

  const sourceUrl =
    binAsset.browser_download_url && isAllowedOtaHost(binAsset.browser_download_url)
      ? binAsset.browser_download_url
      : `https://maxxendata-ota.vercel.app/api/download?assetId=${binAsset.id}${platform === 'pc' ? '&platform=pc' : ''}`;

  return {
    versionCode:
      typeof meta?.versionCode === 'number' && meta.versionCode > 0
        ? meta.versionCode
        : parseVersionCodeFallback(matched.tag_name, matched.body),
    versionName: String(meta?.versionName || matched.tag_name.replace(/^(pc-)?v/i, '') || '1.0').trim(),
    tagName: matched.tag_name,
    fileName: binAsset.name,
    sha256: String(meta?.sha256 || '').trim().toLowerCase(),
    sizeBytes,
    commitSha: String(meta?.commitSha || '').trim(),
    releaseNotes: String(meta?.releaseNotes || matched.body || '').trim(),
    publishedAt: matched.published_at || new Date().toISOString(),
    assetId: binAsset.id,
    sourceUrl,
  };
}

async function cleanupOldOtaChunks(
  env: Env,
  platform: OtaPlatform,
  oldVersionCode: number,
  oldTotalChunks: number
): Promise<void> {
  if (!env.OTA_KV || oldVersionCode <= 0 || oldTotalChunks <= 0) return;
  const edgeCache = (caches as unknown as { default?: Cache }).default;
  const tasks: Promise<unknown>[] = [];
  for (let i = 0; i < oldTotalChunks; i++) {
    tasks.push(env.OTA_KV.delete(otaChunkKey(platform, oldVersionCode, i)));
    if (edgeCache) {
      tasks.push(edgeCache.delete(otaChunkCacheReq(platform, oldVersionCode, i)));
    }
  }
  await Promise.allSettled(tasks);
}

async function syncOtaPlatform(
  env: Env,
  platform: OtaPlatform,
  ctx?: ExecutionContext
): Promise<Record<string, unknown>> {
  if (!env.OTA_KV) {
    return { ok: false, platform, status: 'no-kv', error: 'OTA_KV binding is not configured.' };
  }

  const [readyRow, existingJob] = await Promise.all([
    env.DB.prepare('SELECT * FROM ota_releases WHERE platform = ?')
      .bind(platform)
      .first<OtaReleaseRow>(),
    env.DB.prepare('SELECT * FROM ota_sync_jobs WHERE platform = ?')
      .bind(platform)
      .first<OtaSyncJobRow>(),
  ]);

  let job = existingJob;
  const needMetadataCheck = !job || job.status !== 'downloading';

  if (needMetadataCheck) {
    const latest = await fetchLatestGithubOtaMeta(platform);
    if (!latest) {
      return { ok: true, platform, status: readyRow ? 'ready' : 'empty', upToDate: true, promoted: false };
    }
    if (readyRow && readyRow.version_code >= latest.versionCode) {
      return {
        ok: true,
        platform,
        status: 'ready',
        upToDate: true,
        promoted: false,
        versionCode: readyRow.version_code,
        versionName: readyRow.version_name,
        sizeBytes: readyRow.size_bytes,
      };
    }

    const totalChunks = Math.ceil(latest.sizeBytes / OTA_CHUNK_SIZE);
    const now = Date.now();
    // Clean up any abandoned prior staging version chunks if version changed
    if (job && job.version_code !== latest.versionCode && (!readyRow || job.version_code !== readyRow.version_code)) {
      const cleanup = cleanupOldOtaChunks(env, platform, job.version_code, job.total_chunks);
      if (ctx) ctx.waitUntil(cleanup);
      else await cleanup;
    }

    const signedUrl = await resolveSignedOtaUrl(latest.sourceUrl);
    await env.DB.prepare(
      `INSERT INTO ota_sync_jobs (
        platform, version_code, version_name, tag_name, file_name, sha256,
        size_bytes, commit_sha, release_notes, published_at, asset_id, download_url,
        chunk_size, total_chunks, next_chunk, received_bytes, status, error_msg, started_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,'downloading','',?,?)
      ON CONFLICT(platform) DO UPDATE SET
        version_code = excluded.version_code,
        version_name = excluded.version_name,
        tag_name = excluded.tag_name,
        file_name = excluded.file_name,
        sha256 = excluded.sha256,
        size_bytes = excluded.size_bytes,
        commit_sha = excluded.commit_sha,
        release_notes = excluded.release_notes,
        published_at = excluded.published_at,
        asset_id = excluded.asset_id,
        download_url = excluded.download_url,
        chunk_size = excluded.chunk_size,
        total_chunks = excluded.total_chunks,
        next_chunk = 0,
        received_bytes = 0,
        status = 'downloading',
        error_msg = '',
        started_at = excluded.started_at,
        updated_at = excluded.updated_at`
    )
      .bind(
        platform,
        latest.versionCode,
        latest.versionName,
        latest.tagName,
        latest.fileName,
        latest.sha256,
        latest.sizeBytes,
        latest.commitSha,
        latest.releaseNotes,
        latest.publishedAt,
        latest.assetId,
        signedUrl,
        OTA_CHUNK_SIZE,
        totalChunks,
        now,
        now
      )
      .run();

    job = await env.DB.prepare('SELECT * FROM ota_sync_jobs WHERE platform = ?')
      .bind(platform)
      .first<OtaSyncJobRow>();
  }

  if (!job) {
    return { ok: false, platform, status: 'failed', error: 'Failed to create OTA sync job.' };
  }

  // Download exactly 1 chunk (16 MiB) per invocation via HTTP Range
  const idx = job.next_chunk;
  const start = idx * job.chunk_size;
  const end = Math.min(job.size_bytes - 1, start + job.chunk_size - 1);
  const expectedLen = end - start + 1;

  let targetUrl = job.download_url;
  if (!targetUrl || !isAllowedOtaHost(targetUrl)) {
    const fallbackSrc = `https://github.com/${OTA_GITHUB_OWNER}/${OTA_REPOS[platform]}/releases/download/${encodeURIComponent(job.tag_name)}/${encodeURIComponent(job.file_name)}`;
    targetUrl = await resolveSignedOtaUrl(fallbackSrc);
  }

  const fetchRange = (u: string) =>
    fetch(u, {
      method: 'GET',
      headers: {
        Range: `bytes=${start}-${end}`,
        'User-Agent': 'MAXXENDATA-Edge-OTA-Mirror/1.0',
      },
      redirect: 'follow',
    });

  let chunkResp = await fetchRange(targetUrl);
  if (chunkResp.status === 403 || chunkResp.status === 404 || chunkResp.status === 410) {
    const freshSrc = `https://github.com/${OTA_GITHUB_OWNER}/${OTA_REPOS[platform]}/releases/download/${encodeURIComponent(job.tag_name)}/${encodeURIComponent(job.file_name)}`;
    targetUrl = await resolveSignedOtaUrl(freshSrc);
    chunkResp = await fetchRange(targetUrl);
  }

  if (chunkResp.status !== 206 && !(chunkResp.status === 200 && job.total_chunks === 1)) {
    const errText = `Chunk ${idx} Range ${start}-${end} HTTP ${chunkResp.status}`;
    await env.DB.prepare(
      "UPDATE ota_sync_jobs SET error_msg = ?, updated_at = ?, download_url = ? WHERE platform = ?"
    )
      .bind(errText, Date.now(), targetUrl, platform)
      .run();
    return {
      ok: false,
      platform,
      status: 'downloading',
      versionCode: job.version_code,
      nextChunk: idx,
      totalChunks: job.total_chunks,
      error: errText,
    };
  }

  const buf = await chunkResp.arrayBuffer();
  if (buf.byteLength !== expectedLen) {
    const errText = `Chunk ${idx} short read (${buf.byteLength}/${expectedLen} bytes)`;
    await env.DB.prepare(
      'UPDATE ota_sync_jobs SET error_msg = ?, updated_at = ?, download_url = ? WHERE platform = ?'
    )
      .bind(errText, Date.now(), targetUrl, platform)
      .run();
    return {
      ok: false,
      platform,
      status: 'downloading',
      versionCode: job.version_code,
      nextChunk: idx,
      totalChunks: job.total_chunks,
      error: errText,
    };
  }

  await env.OTA_KV.put(otaChunkKey(platform, job.version_code, idx), buf);

  const nextChunk = idx + 1;
  const receivedBytes = job.received_bytes + buf.byteLength;
  const now = Date.now();

  if (nextChunk >= job.total_chunks && receivedBytes === job.size_bytes) {
    // Every chunk was downloaded with a verified per-chunk byte length and is served
    // straight from KV (no edge cache), so the served file equals the GitHub source.
    // Full-file SHA-256 is verified externally by CI (free Worker CPU can't hash 100MB).
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO ota_releases (
          platform, version_code, version_name, tag_name, file_name, sha256,
          size_bytes, commit_sha, release_notes, published_at, asset_id,
          chunk_size, total_chunks, ready_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(platform) DO UPDATE SET
          version_code = excluded.version_code,
          version_name = excluded.version_name,
          tag_name = excluded.tag_name,
          file_name = excluded.file_name,
          sha256 = excluded.sha256,
          size_bytes = excluded.size_bytes,
          commit_sha = excluded.commit_sha,
          release_notes = excluded.release_notes,
          published_at = excluded.published_at,
          asset_id = excluded.asset_id,
          chunk_size = excluded.chunk_size,
          total_chunks = excluded.total_chunks,
          ready_at = excluded.ready_at,
          updated_at = excluded.updated_at`
      ).bind(
        platform,
        job.version_code,
        job.version_name,
        job.tag_name,
        job.file_name,
        job.sha256,
        job.size_bytes,
        job.commit_sha,
        job.release_notes,
        job.published_at,
        job.asset_id,
        job.chunk_size,
        job.total_chunks,
        now,
        now
      ),
      env.DB.prepare(
        "UPDATE ota_sync_jobs SET next_chunk = ?, received_bytes = ?, status = 'ready', error_msg = '', download_url = ?, updated_at = ? WHERE platform = ?"
      ).bind(nextChunk, receivedBytes, targetUrl, now, platform),
    ]);

    if (readyRow && readyRow.version_code !== job.version_code) {
      const cleanup = cleanupOldOtaChunks(env, platform, readyRow.version_code, readyRow.total_chunks);
      if (ctx) ctx.waitUntil(cleanup);
      else await cleanup;
    }

    return {
      ok: true,
      platform,
      status: 'ready',
      promoted: true,
      versionCode: job.version_code,
      versionName: job.version_name,
      nextChunk,
      totalChunks: job.total_chunks,
      receivedBytes,
      sizeBytes: job.size_bytes,
    };
  }

  await env.DB.prepare(
    'UPDATE ota_sync_jobs SET next_chunk = ?, received_bytes = ?, download_url = ?, error_msg = \'\', updated_at = ? WHERE platform = ?'
  )
    .bind(nextChunk, receivedBytes, targetUrl, now, platform)
    .run();

  return {
    ok: true,
    platform,
    status: 'downloading',
    promoted: false,
    versionCode: job.version_code,
    versionName: job.version_name,
    nextChunk,
    totalChunks: job.total_chunks,
    receivedBytes,
    sizeBytes: job.size_bytes,
  };
}

function parseByteRange(header: string | null, totalSize: number): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const rawStart = m[1];
  const rawEnd = m[2];
  if (!rawStart && !rawEnd) return null;

  let start = 0;
  let end = totalSize - 1;
  if (!rawStart && rawEnd) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= totalSize) {
    return null;
  }
  return { start, end };
}

async function handleOtaDownload(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL
): Promise<Response> {
  if (!env.OTA_KV) {
    return jsonResponse({ error: 'Cloudflare OTA_KV storage is not bound.' }, 503);
  }
  const platform = resolveOtaPlatform(url.searchParams.get('platform'));
  const row = await env.DB.prepare('SELECT * FROM ota_releases WHERE platform = ?')
    .bind(platform)
    .first<OtaReleaseRow>();
  if (!row) {
    return jsonResponse({ error: `No ${platform} release is mirrored on Cloudflare yet.` }, 404);
  }

  const contentType =
    platform === 'pc'
      ? 'application/vnd.microsoft.portable-executable'
      : 'application/vnd.android.package-archive';
  const etag = `"ota-${platform}-${row.version_code}-${row.size_bytes}"`;

  if (request.headers.get('If-None-Match') === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'public, max-age=31536000, immutable',
        ...CORS_HEADERS,
      },
    });
  }

  const rangeHeader = request.headers.get('Range');
  const byteRange = parseByteRange(rangeHeader, row.size_bytes);
  if (rangeHeader && !byteRange) {
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Range': `bytes */${row.size_bytes}`,
        ...CORS_HEADERS,
      },
    });
  }

  const startByte = byteRange ? byteRange.start : 0;
  const endByte = byteRange ? byteRange.end : row.size_bytes - 1;
  const responseLen = endByte - startByte + 1;

  const baseHeaders = new Headers({
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${row.file_name.replace(/"/g, '')}"`,
    'Content-Length': String(responseLen),
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-MXD-OTA-Source': 'cloudflare-kv',
    ...CORS_HEADERS,
  });
  if (byteRange) {
    baseHeaders.set('Content-Range', `bytes ${startByte}-${endByte}/${row.size_bytes}`);
  }
  if (request.method === 'HEAD') {
    return new Response(null, { status: byteRange ? 206 : 200, headers: baseHeaders });
  }

  const firstChunkIdx = Math.floor(startByte / row.chunk_size);
  const lastChunkIdx = Math.floor(endByte / row.chunk_size);
  // Stream straight from KV (no caches.default): KV is global & fast, and an edge-cache
  // layer previously served poisoned/partial fragments causing SHA-256 failures.
  baseHeaders.set('X-MXD-OTA-Cache', 'KV');

  const kv = env.OTA_KV;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (let idx = firstChunkIdx; idx <= lastChunkIdx; idx++) {
          const chunkStartAbs = idx * row.chunk_size;
          const chunkEndAbs = Math.min(row.size_bytes - 1, chunkStartAbs + row.chunk_size - 1);
          const expectLen = chunkEndAbs - chunkStartAbs + 1;
          const sliceStart = Math.max(0, startByte - chunkStartAbs);
          const sliceEnd = Math.min(chunkEndAbs - chunkStartAbs, endByte - chunkStartAbs) + 1;

          const ab = await kv.get(otaChunkKey(platform, row.version_code, idx), { type: 'arrayBuffer' });
          if (!ab || ab.byteLength !== expectLen) {
            controller.error(new Error(`OTA chunk ${idx} missing/short in KV (${ab ? ab.byteLength : 0}/${expectLen}).`));
            return;
          }
          controller.enqueue(new Uint8Array(ab, sliceStart, sliceEnd - sliceStart));
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  return new Response(stream, { status: byteRange ? 206 : 200, headers: baseHeaders });
}

export default {
  async scheduled(_controller: ScheduledController, _env: Env, _ctx: ExecutionContext): Promise<void> {
    // Scheduled cron triggers are intentionally disabled to stay well within Cloudflare D1 free limits.
    // OTA mirroring is triggered directly by GitHub Actions, and metadata syncs incrementally on change.
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // Public health endpoint (consolidated into 2 D1 queries + 15s isolate & edge cache)
      if (request.method === 'GET' && path === '/api/health') {
        const nowMs = Date.now();
        if (cachedHealth && nowMs < cachedHealth.expiresAt) {
          return new Response(cachedHealth.json, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=10, s-maxage=30',
              'X-MXD-Cache': 'MEM',
              ...CORS_HEADERS,
            },
          });
        }
        const metaKeys = [
          'item_count',
          'timeline_updated_at',
          'hf_last_sync_at',
          'render_keepalive_status',
        ];
        const [metaMap, otaRows] = await Promise.all([
          getVaultMetaMap(env.DB, metaKeys),
          env.DB.prepare('SELECT platform, version_code, version_name, size_bytes, ready_at FROM ota_releases').all<{
            platform: string;
            version_code: number;
            version_name: string;
            size_bytes: number;
            ready_at: number;
          }>(),
        ]);
        let itemCount: number;
        if (metaMap.has('item_count')) {
          const parsed = Number(metaMap.get('item_count'));
          itemCount = Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : await getCachedItemCount(env.DB);
        } else {
          itemCount = await getCachedItemCount(env.DB);
        }
        const updatedAt = Number(metaMap.get('timeline_updated_at') ?? 0) || 0;
        const hfLastSyncAt = Number(metaMap.get('hf_last_sync_at') ?? 0) || 0;
        const rawRenderUrl = (env.RENDER_BACKUP_URL || '').trim().replace(/\/+$/, '');
        let renderBackup: KeepAliveStatus = {
          configured: false,
          url: '',
          lastPingOk: false,
          lastStatus: 0,
          lastLatencyMs: 0,
          lastCheckedAt: 0,
          lastError: '',
        };
        if (rawRenderUrl) {
          const rawStatus = metaMap.get('render_keepalive_status');
          if (rawStatus) {
            try {
              renderBackup = JSON.parse(rawStatus) as KeepAliveStatus;
            } catch {
              renderBackup = { ...renderBackup, configured: true, url: rawRenderUrl };
            }
          } else {
            renderBackup = { ...renderBackup, configured: true, url: rawRenderUrl, lastError: 'Pending first ping' };
          }
        }
        const cf = (request as Request & { cf?: { colo?: string; country?: string } }).cf;
        const json = JSON.stringify({
          ok: true,
          mode: 'cloudflare-d1',
          cloudMode: true,
          vaultRoot: 'cloudflare-d1://maxxendata-vault-db',
          region: cf?.colo || 'edge',
          hfProxyConfigured: hasHfProxy(env),
          hfLastSyncAt,
          itemCount,
          updatedAt,
          otaKvConfigured: Boolean(env.OTA_KV),
          otaReleases: otaRows.results || [],
          renderBackup,
          cronKeepAlive: 'disabled',
        });
        cachedHealth = { json, expiresAt: nowMs + HEALTH_CACHE_TTL_MS };
        return new Response(json, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=10, s-maxage=30',
            'X-MXD-Cache': 'MISS',
            ...CORS_HEADERS,
          },
        });
      }

      // Public Cloudflare OTA CDN endpoints (ONLY serve releases fully downloaded to Cloudflare KV!)
      if (
        (request.method === 'GET' || request.method === 'HEAD') &&
        (path === '/api/ota/latest' || path === '/api/latest')
      ) {
        const platform = resolveOtaPlatform(url.searchParams.get('platform'));
        const nowMs = Date.now();
        const memKey = `${url.origin}:${platform}`;
        const hit = cachedOtaLatest.get(memKey);
        if (hit && nowMs < hit.expiresAt) {
          return new Response(request.method === 'HEAD' ? null : hit.json, {
            status: hit.status,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': hit.status === 200 ? 'public, max-age=15, s-maxage=30' : 'no-store',
              'X-MXD-Cache': 'MEM',
              ...CORS_HEADERS,
            },
          });
        }
        const [readyRow, jobRow] = await Promise.all([
          env.DB.prepare('SELECT * FROM ota_releases WHERE platform = ?')
            .bind(platform)
            .first<OtaReleaseRow>(),
          env.DB.prepare('SELECT version_code, version_name, next_chunk, total_chunks, status FROM ota_sync_jobs WHERE platform = ?')
            .bind(platform)
            .first<{ version_code: number; version_name: string; next_chunk: number; total_chunks: number; status: string }>(),
        ]);
        if (!readyRow) {
          const missJson = JSON.stringify({
            error:
              jobRow?.status === 'downloading'
                ? `Latest ${platform} v${jobRow.version_name} is still downloading to Cloudflare (${jobRow.next_chunk}/${jobRow.total_chunks} chunks).`
                : `No ${platform} release is mirrored on Cloudflare yet.`,
            syncing: jobRow?.status === 'downloading',
            mirrorStatus: jobRow?.status === 'downloading' ? 'syncing' : 'empty',
          });
          cachedOtaLatest.set(memKey, { json: missJson, status: 404, expiresAt: nowMs + 10_000 });
          return new Response(request.method === 'HEAD' ? null : missJson, {
            status: 404,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              ...CORS_HEADERS,
            },
          });
        }
        const okJson = JSON.stringify(otaRowToPayload(readyRow, url.origin));
        cachedOtaLatest.set(memKey, { json: okJson, status: 200, expiresAt: nowMs + OTA_LATEST_CACHE_TTL_MS });
        return new Response(request.method === 'HEAD' ? null : okJson, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=15, s-maxage=30',
            'X-MXD-Cache': 'MISS',
            ...CORS_HEADERS,
          },
        });
      }

      if (
        (request.method === 'GET' || request.method === 'HEAD') &&
        (path === '/api/ota/download' || path === '/api/download')
      ) {
        return handleOtaDownload(request, env, ctx, url);
      }

      if (request.method === 'GET' && path === '/api/ota/status') {
        const nowMs = Date.now();
        if (cachedOtaStatus && nowMs < cachedOtaStatus.expiresAt) {
          return new Response(cachedOtaStatus.json, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=10, s-maxage=15',
              'X-MXD-Cache': 'MEM',
              ...CORS_HEADERS,
            },
          });
        }
        const [releasesRes, jobsRes] = await Promise.all([
          env.DB.prepare('SELECT * FROM ota_releases').all<OtaReleaseRow>(),
          env.DB.prepare('SELECT * FROM ota_sync_jobs').all<OtaSyncJobRow>(),
        ]);
        const releases: Record<string, unknown> = {};
        for (const r of releasesRes.results || []) {
          releases[r.platform] = otaRowToPayload(r, url.origin);
        }
        const jobs: Record<string, unknown> = {};
        for (const j of jobsRes.results || []) {
          jobs[j.platform] = {
            versionCode: j.version_code,
            versionName: j.version_name,
            status: j.status,
            nextChunk: j.next_chunk,
            totalChunks: j.total_chunks,
            receivedBytes: j.received_bytes,
            sizeBytes: j.size_bytes,
            error: j.error_msg,
            updatedAt: j.updated_at,
          };
        }
        const statusJson = JSON.stringify({
          ok: true,
          kvConfigured: Boolean(env.OTA_KV),
          chunkSizeBytes: OTA_CHUNK_SIZE,
          releases,
          jobs,
        });
        cachedOtaStatus = { json: statusJson, expiresAt: nowMs + OTA_STATUS_CACHE_TTL_MS };
        return new Response(statusJson, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=10, s-maxage=15',
            'X-MXD-Cache': 'MISS',
            ...CORS_HEADERS,
          },
        });
      }

      if (request.method === 'POST' && path === '/api/ota/sync') {
        const platform = resolveOtaPlatform(url.searchParams.get('platform'));
        const res = await syncOtaPlatform(env, platform, ctx);
        invalidateOtaCaches();
        return jsonResponse(res, res.ok ? 200 : 502);
      }

      if (path === '/') {
        return jsonResponse({
          service: 'MAXXENDATA Edge Worker',
          mode: 'cloudflare-d1',
          zeroKnowledge: true,
          cronKeepAlive: 'disabled',
          health: '/api/health',
        });
      }

      // Authenticate all vault endpoints with constant-time Bearer token comparison
      if (!env.COMPANION_TOKEN) {
        return jsonResponse({ error: 'COMPANION_TOKEN secret is not configured.' }, 503);
      }
      const provided = extractBearer(request, url);
      const authorized = await timingSafeTokenEqual(provided, env.COMPANION_TOKEN);
      if (!authorized) {
        return jsonResponse({ error: 'Invalid or missing Bearer token.' }, 401);
      }

      // GET /api/companion/keepalive & POST /api/companion/keepalive/ping
      if (request.method === 'GET' && path === '/api/companion/keepalive') {
        return jsonResponse(await getKeepAliveStatus(env));
      }
      if (request.method === 'POST' && path === '/api/companion/keepalive/ping') {
        return jsonResponse(await pingRenderBackup(env));
      }

      // POST /api/companion/sync-hf (list HF S3 bucket and index new .mxd keys into D1)
      if (request.method === 'POST' && path === '/api/companion/sync-hf') {
        const res = await syncHfBucketToD1(env);
        return jsonResponse({ ok: true, ...res });
      }

      // POST /api/check-dedup
      if (request.method === 'POST' && path === '/api/check-dedup') {
        const body = (await request.json().catch(() => null)) as { dedupIds?: unknown } | null;
        if (!body || !Array.isArray(body.dedupIds)) {
          return jsonResponse({ error: 'dedupIds array is required.' }, 400);
        }
        const cleanIds = Array.from(
          new Set(
            body.dedupIds
              .filter((x): x is string => typeof x === 'string')
              .map((x) => sanitizeDedupId(x))
              .filter((x): x is string => x !== null)
          )
        );
        if (cleanIds.length === 0) {
          return jsonResponse({ existing: [] });
        }

        const existing: string[] = [];
        for (let i = 0; i < cleanIds.length; i += 80) {
          const slice = cleanIds.slice(i, i + 80);
          const placeholders = slice.map(() => '?').join(',');
          const rows = await env.DB.prepare(
            `SELECT dedup_id FROM media_items WHERE trashed_at IS NULL AND dedup_id IN (${placeholders})`
          )
            .bind(...slice)
            .all<{ dedup_id: string }>();
          for (const r of rows.results || []) {
            existing.push(r.dedup_id);
          }
        }
        return jsonResponse({ existing });
      }

      // GET /api/upload/status
      if (request.method === 'GET' && path === '/api/upload/status') {
        const dedupId = sanitizeDedupId(url.searchParams.get('dedupId') || '');
        if (dedupId) {
          const row = await env.DB.prepare(
            'SELECT dedup_id FROM media_items WHERE dedup_id = ? AND trashed_at IS NULL'
          )
            .bind(dedupId)
            .first<{ dedup_id: string }>();
          if (row) {
            return jsonResponse({ uploadedChunks: 0, completed: true });
          }
        }
        return jsonResponse({ uploadedChunks: 0, completed: false });
      }

      // GET /api/companion/timeline?since= (1 meta query for ETag + index-friendly incremental ?since=)
      if (request.method === 'GET' && path === '/api/companion/timeline') {
        const since = Math.max(0, Number(url.searchParams.get('since') || 0) || 0);
        const metaMap = await getVaultMetaMap(env.DB, ['timeline_updated_at', 'item_count']);
        const updatedAt = Number(metaMap.get('timeline_updated_at') ?? 0) || 0;
        const itemCount = metaMap.has('item_count')
          ? Math.max(0, Math.round(Number(metaMap.get('item_count')) || 0))
          : await getCachedItemCount(env.DB);
        const etag = `"d1-tl-${updatedAt}-${itemCount}-${since}"`;
        if (request.headers.get('If-None-Match') === etag) {
          return new Response(null, {
            status: 304,
            headers: { ETag: etag, 'Cache-Control': 'private, no-cache', ...CORS_HEADERS },
          });
        }

        const itemQuery =
          since > 0
            ? env.DB.prepare(
                'SELECT * FROM media_items INDEXED BY idx_media_active_updated WHERE trashed_at IS NULL AND updated_at >= ?'
              ).bind(since)
            : env.DB.prepare(
                'SELECT * FROM media_items WHERE trashed_at IS NULL ORDER BY capture_timestamp DESC'
              );
        const tombQuery =
          since > 0
            ? env.DB.prepare(
                'SELECT dedup_id FROM deleted_tombstones WHERE deleted_at >= ? ORDER BY deleted_at DESC LIMIT 5000'
              ).bind(since)
            : env.DB.prepare(
                'SELECT dedup_id FROM deleted_tombstones ORDER BY deleted_at DESC LIMIT 5000'
              );

        const [itemsRes, tombRes] = await Promise.all([
          itemQuery.all<MediaRow>(),
          tombQuery.all<{ dedup_id: string }>(),
        ]);
        const itemRows = itemsRes.results || [];
        if (since > 0 && itemRows.length > 1) {
          itemRows.sort((a, b) => b.capture_timestamp - a.capture_timestamp);
        }

        return jsonResponse(
          {
            items: itemRows.map(rowToTimelineItem),
            deletedDedupIds: (tombRes.results || []).map((t) => t.dedup_id),
            updatedAt,
          },
          200,
          { ETag: etag, 'Cache-Control': 'private, no-cache' }
        );
      }

      // POST /api/companion/items/upsert (diffs against existing D1 rows so unchanged items incur 0 writes)
      if (request.method === 'POST' && path === '/api/companion/items/upsert') {
        const body = (await request.json().catch(() => null)) as {
          items?: IncomingMediaItem[];
        } | null;
        if (!body || !Array.isArray(body.items)) {
          return jsonResponse({ error: 'items array is required.' }, 400);
        }

        const now = Date.now();
        const dedupedRaw: Array<{ dedupId: string; raw: IncomingMediaItem }> = [];
        const seenInReq = new Set<string>();
        for (const raw of body.items.slice(0, 200)) {
          const dedupId = sanitizeDedupId(String(raw?.dedupId || ''));
          if (!dedupId || seenInReq.has(dedupId)) continue;
          seenInReq.add(dedupId);
          dedupedRaw.push({ dedupId, raw });
        }

        const existingMap = new Map<string, MediaRow>();
        const ids = dedupedRaw.map((e) => e.dedupId);
        for (let i = 0; i < ids.length; i += 80) {
          const slice = ids.slice(i, i + 80);
          const placeholders = slice.map(() => '?').join(',');
          const rows = await env.DB.prepare(
            `SELECT * FROM media_items WHERE dedup_id IN (${placeholders})`
          )
            .bind(...slice)
            .all<MediaRow>();
          for (const r of rows.results || []) {
            existingMap.set(r.dedup_id.toLowerCase(), r);
          }
        }

        const stmts: D1PreparedStatement[] = [];
        let applied = 0;
        let skippedUnchanged = 0;
        let activeCountDelta = 0;

        for (const { dedupId, raw } of dedupedRaw) {
          const uuid = String(raw.uuid || dedupId).slice(0, 128);
          const originalFilename = String(raw.originalFilename || `${dedupId}.mxd`).slice(0, 512);
          const mimeType = String(raw.mimeType || 'application/octet-stream').slice(0, 128);
          const captureTimestamp = Number(raw.captureTimestamp || now);
          const importedAt = Number(raw.importedAt || now);
          const originalSizeBytes = Number(raw.originalSizeBytes || 0);
          const encryptedSizeBytes = Number(raw.encryptedSizeBytes || 0);
          const thumbSizeBytes = Number(raw.thumbSizeBytes || 0);
          const blobSha256 = String(raw.blobSha256 || '').slice(0, 128);
          const isVideo = raw.isVideo ? 1 : 0;
          const durationMs = Number(raw.durationMs || 0);
          const width = Number(raw.width || 0);
          const height = Number(raw.height || 0);
          const pcSynced = raw.pcSynced ? 1 : 0;
          const hfSynced = raw.hfSynced ? 1 : 0;
          const latitude = typeof raw.latitude === 'number' ? raw.latitude : null;
          const longitude = typeof raw.longitude === 'number' ? raw.longitude : null;
          const placeName = String(raw.placeName || '').slice(0, 256);
          const cameraModel = String(raw.cameraModel || '').slice(0, 256);
          const subSecTimeMs = Number(raw.subSecTimeMs || 0);
          const burstGroupId = String(raw.burstGroupId || '').slice(0, 128);
          const aiTags = Array.isArray(raw.aiTags) ? raw.aiTags.map(String).slice(0, 12) : [];
          const aiTagsJson = JSON.stringify(aiTags);
          const aiCaption = String(raw.aiCaption || '').slice(0, 1024);
          const aiCategory = String(raw.aiCategory || '').slice(0, 128);
          const aestheticScore =
            typeof raw.aestheticScore === 'number' && Number.isFinite(raw.aestheticScore)
              ? raw.aestheticScore
              : 0.5;
          const highlightStartMs = Number(raw.highlightStartMs || 0);
          const highlightEndMs = Number(raw.highlightEndMs || 0);
          const is3DCapable = raw.is3DCapable ? 1 : 0;
          const subjectBoxJson =
            Array.isArray(raw.subjectBox) && raw.subjectBox.length === 4
              ? JSON.stringify(raw.subjectBox.map(Number))
              : null;
          const aiIndexedAt = typeof raw.aiIndexedAt === 'number' ? raw.aiIndexedAt : null;
          const trashedAt = typeof raw.trashedAt === 'number' ? raw.trashedAt : null;

          const ex = existingMap.get(dedupId);
          if (ex) {
            const nextCaptureTs = Math.min(ex.capture_timestamp, captureTimestamp);
            const nextOrigSize = Math.max(ex.original_size_bytes, originalSizeBytes);
            const nextEncSize = Math.max(ex.encrypted_size_bytes, encryptedSizeBytes);
            const nextThumbSize = Math.max(ex.thumb_size_bytes, thumbSizeBytes);
            const nextSha = blobSha256 !== '' ? blobSha256 : ex.blob_sha256;
            const nextDur = Math.max(ex.duration_ms, durationMs);
            const nextW = Math.max(ex.width, width);
            const nextH = Math.max(ex.height, height);
            const nextPc = Math.max(ex.pc_synced, pcSynced);
            const nextHf = Math.max(ex.hf_synced, hfSynced);
            const nextLat = latitude !== null ? latitude : ex.latitude;
            const nextLon = longitude !== null ? longitude : ex.longitude;
            const nextPlace = placeName !== '' ? placeName : ex.place_name;
            const nextCam = cameraModel !== '' ? cameraModel : ex.camera_model;
            const nextSub = Math.max(ex.subsec_time_ms, subSecTimeMs);
            const nextBurst = burstGroupId !== '' ? burstGroupId : ex.burst_group_id;
            const nextTags = aiTagsJson !== '[]' ? aiTagsJson : ex.ai_tags_json;
            const nextCaption = aiCaption !== '' ? aiCaption : ex.ai_caption;
            const nextCat = aiCategory !== '' ? aiCategory : ex.ai_category;
            const nextAes = aestheticScore;
            const nextHlStart = Math.max(ex.highlight_start_ms, highlightStartMs);
            const nextHlEnd = Math.max(ex.highlight_end_ms, highlightEndMs);
            const next3d = Math.max(ex.is_3d_capable, is3DCapable);
            const nextBox = subjectBoxJson !== null ? subjectBoxJson : ex.subject_box_json;
            const nextAiTs = aiIndexedAt !== null ? aiIndexedAt : ex.ai_indexed_at;
            const nextTrashed = trashedAt;

            const changed =
              ex.original_filename !== originalFilename ||
              ex.mime_type !== mimeType ||
              ex.capture_timestamp !== nextCaptureTs ||
              ex.original_size_bytes !== nextOrigSize ||
              ex.encrypted_size_bytes !== nextEncSize ||
              ex.thumb_size_bytes !== nextThumbSize ||
              ex.blob_sha256 !== nextSha ||
              ex.is_video !== isVideo ||
              ex.duration_ms !== nextDur ||
              ex.width !== nextW ||
              ex.height !== nextH ||
              ex.pc_synced !== nextPc ||
              ex.hf_synced !== nextHf ||
              ex.latitude !== nextLat ||
              ex.longitude !== nextLon ||
              ex.place_name !== nextPlace ||
              ex.camera_model !== nextCam ||
              ex.subsec_time_ms !== nextSub ||
              ex.burst_group_id !== nextBurst ||
              ex.ai_tags_json !== nextTags ||
              ex.ai_caption !== nextCaption ||
              ex.ai_category !== nextCat ||
              ex.aesthetic_score !== nextAes ||
              ex.highlight_start_ms !== nextHlStart ||
              ex.highlight_end_ms !== nextHlEnd ||
              ex.is_3d_capable !== next3d ||
              ex.subject_box_json !== nextBox ||
              ex.ai_indexed_at !== nextAiTs ||
              ex.trashed_at !== nextTrashed;

            if (!changed) {
              skippedUnchanged++;
              continue;
            }
            if (ex.trashed_at === null && nextTrashed !== null) activeCountDelta--;
            else if (ex.trashed_at !== null && nextTrashed === null) activeCountDelta++;
          } else {
            if (trashedAt === null) activeCountDelta++;
          }

          stmts.push(
            env.DB.prepare(
              `INSERT INTO media_items (
                dedup_id, uuid, original_filename, mime_type, capture_timestamp, imported_at,
                original_size_bytes, encrypted_size_bytes, thumb_size_bytes, blob_sha256,
                is_video, duration_ms, width, height, pc_synced, hf_synced,
                latitude, longitude, place_name, camera_model, subsec_time_ms, burst_group_id,
                ai_tags_json, ai_caption, ai_category, aesthetic_score,
                highlight_start_ms, highlight_end_ms, is_3d_capable, subject_box_json,
                ai_indexed_at, trashed_at, updated_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(dedup_id) DO UPDATE SET
                original_filename = excluded.original_filename,
                mime_type = excluded.mime_type,
                capture_timestamp = MIN(media_items.capture_timestamp, excluded.capture_timestamp),
                original_size_bytes = MAX(media_items.original_size_bytes, excluded.original_size_bytes),
                encrypted_size_bytes = MAX(media_items.encrypted_size_bytes, excluded.encrypted_size_bytes),
                thumb_size_bytes = MAX(media_items.thumb_size_bytes, excluded.thumb_size_bytes),
                blob_sha256 = CASE WHEN excluded.blob_sha256 != '' THEN excluded.blob_sha256 ELSE media_items.blob_sha256 END,
                is_video = excluded.is_video,
                duration_ms = MAX(media_items.duration_ms, excluded.duration_ms),
                width = MAX(media_items.width, excluded.width),
                height = MAX(media_items.height, excluded.height),
                pc_synced = MAX(media_items.pc_synced, excluded.pc_synced),
                hf_synced = MAX(media_items.hf_synced, excluded.hf_synced),
                latitude = COALESCE(excluded.latitude, media_items.latitude),
                longitude = COALESCE(excluded.longitude, media_items.longitude),
                place_name = CASE WHEN excluded.place_name != '' THEN excluded.place_name ELSE media_items.place_name END,
                camera_model = CASE WHEN excluded.camera_model != '' THEN excluded.camera_model ELSE media_items.camera_model END,
                subsec_time_ms = MAX(media_items.subsec_time_ms, excluded.subsec_time_ms),
                burst_group_id = CASE WHEN excluded.burst_group_id != '' THEN excluded.burst_group_id ELSE media_items.burst_group_id END,
                ai_tags_json = CASE WHEN excluded.ai_tags_json != '[]' THEN excluded.ai_tags_json ELSE media_items.ai_tags_json END,
                ai_caption = CASE WHEN excluded.ai_caption != '' THEN excluded.ai_caption ELSE media_items.ai_caption END,
                ai_category = CASE WHEN excluded.ai_category != '' THEN excluded.ai_category ELSE media_items.ai_category END,
                aesthetic_score = COALESCE(excluded.aesthetic_score, media_items.aesthetic_score),
                highlight_start_ms = MAX(media_items.highlight_start_ms, excluded.highlight_start_ms),
                highlight_end_ms = MAX(media_items.highlight_end_ms, excluded.highlight_end_ms),
                is_3d_capable = MAX(media_items.is_3d_capable, excluded.is_3d_capable),
                subject_box_json = COALESCE(excluded.subject_box_json, media_items.subject_box_json),
                ai_indexed_at = COALESCE(excluded.ai_indexed_at, media_items.ai_indexed_at),
                trashed_at = excluded.trashed_at,
                updated_at = excluded.updated_at`
            ).bind(
              dedupId,
              uuid,
              originalFilename,
              mimeType,
              captureTimestamp,
              importedAt,
              originalSizeBytes,
              encryptedSizeBytes,
              thumbSizeBytes,
              blobSha256,
              isVideo,
              durationMs,
              width,
              height,
              pcSynced,
              hfSynced,
              latitude,
              longitude,
              placeName,
              cameraModel,
              subSecTimeMs,
              burstGroupId,
              aiTagsJson,
              aiCaption,
              aiCategory,
              aestheticScore,
              highlightStartMs,
              highlightEndMs,
              is3DCapable,
              subjectBoxJson,
              aiIndexedAt,
              trashedAt,
              now
            )
          );
          applied++;
        }

        if (stmts.length > 0) {
          if (activeCountDelta !== 0) {
            const currentCount = await getCachedItemCount(env.DB);
            stmts.push(setItemCountStmt(env.DB, currentCount + activeCountDelta, now));
          }
          stmts.push(touchTimelineStmt(env.DB, now));
          await env.DB.batch(stmts);
          invalidateHealthCache();
        }
        return jsonResponse({
          ok: true,
          applied,
          skippedUnchanged,
          updatedAt: stmts.length > 0 ? now : await getTimelineUpdatedAt(env.DB),
        });
      }

      // POST /api/companion/ai-sync (diffs against existing rows so unchanged AI metadata writes 0 rows)
      if (request.method === 'POST' && path === '/api/companion/ai-sync') {
        const body = (await request.json().catch(() => null)) as {
          updates?: IncomingMediaItem[];
        } | null;
        if (!body || !Array.isArray(body.updates)) {
          return jsonResponse({ error: 'updates array is required.' }, 400);
        }

        const dedupedUpdates: Array<{ dedupId: string; u: IncomingMediaItem }> = [];
        const seen = new Set<string>();
        for (const u of body.updates.slice(0, 200)) {
          const dedupId = sanitizeDedupId(String(u?.dedupId || ''));
          if (!dedupId || seen.has(dedupId)) continue;
          seen.add(dedupId);
          dedupedUpdates.push({ dedupId, u });
        }

        const existingMap = new Map<string, MediaRow>();
        const ids = dedupedUpdates.map((e) => e.dedupId);
        for (let i = 0; i < ids.length; i += 80) {
          const slice = ids.slice(i, i + 80);
          const placeholders = slice.map(() => '?').join(',');
          const rows = await env.DB.prepare(
            `SELECT * FROM media_items WHERE dedup_id IN (${placeholders})`
          )
            .bind(...slice)
            .all<MediaRow>();
          for (const r of rows.results || []) {
            existingMap.set(r.dedup_id.toLowerCase(), r);
          }
        }

        const now = Date.now();
        const stmts: D1PreparedStatement[] = [];
        let applied = 0;
        let skippedUnchanged = 0;

        for (const { dedupId, u } of dedupedUpdates) {
          const ex = existingMap.get(dedupId);
          if (!ex) continue;

          const capTs =
            typeof u.captureTimestamp === 'number' && u.captureTimestamp > 0 ? u.captureTimestamp : null;
          const nextCapTs = capTs !== null && capTs < ex.capture_timestamp ? capTs : ex.capture_timestamp;
          const lat = typeof u.latitude === 'number' ? u.latitude : null;
          const lon = typeof u.longitude === 'number' ? u.longitude : null;
          const nextLat = lat !== null ? lat : ex.latitude;
          const nextLon = lon !== null ? lon : ex.longitude;
          const place = typeof u.placeName === 'string' ? u.placeName.trim() : '';
          const nextPlace = place !== '' ? place : ex.place_name;
          const cam = typeof u.cameraModel === 'string' ? u.cameraModel.trim() : '';
          const nextCam = cam !== '' ? cam : ex.camera_model;
          const tagsJson =
            Array.isArray(u.aiTags) && u.aiTags.length > 0
              ? JSON.stringify(Array.from(new Set(u.aiTags.map(String))).slice(0, 12))
              : null;
          const nextTags = tagsJson !== null ? tagsJson : ex.ai_tags_json;
          const caption = typeof u.aiCaption === 'string' ? u.aiCaption.trim() : '';
          const nextCaption = caption !== '' ? caption : ex.ai_caption;
          const category = typeof u.aiCategory === 'string' ? u.aiCategory.trim() : '';
          const nextCategory = category !== '' ? category : ex.ai_category;
          const aes =
            typeof u.aestheticScore === 'number' && Number.isFinite(u.aestheticScore)
              ? u.aestheticScore
              : null;
          const nextAes = aes !== null ? aes : ex.aesthetic_score;
          const hlStart =
            typeof u.highlightStartMs === 'number' ? Math.max(0, Math.round(u.highlightStartMs)) : null;
          const nextHlStart = hlStart !== null ? hlStart : ex.highlight_start_ms;
          const hlEnd =
            typeof u.highlightEndMs === 'number' ? Math.max(0, Math.round(u.highlightEndMs)) : null;
          const nextHlEnd = hlEnd !== null ? hlEnd : ex.highlight_end_ms;
          const next3d = u.is3DCapable === true ? 1 : ex.is_3d_capable;
          const boxJson =
            Array.isArray(u.subjectBox) && u.subjectBox.length === 4
              ? JSON.stringify(u.subjectBox.map(Number))
              : null;
          const nextBox = boxJson !== null ? boxJson : ex.subject_box_json;
          const aiTs = typeof u.aiIndexedAt === 'number' ? u.aiIndexedAt : null;
          const nextAiTs = aiTs !== null ? aiTs : ex.ai_indexed_at;

          const changed =
            ex.capture_timestamp !== nextCapTs ||
            ex.latitude !== nextLat ||
            ex.longitude !== nextLon ||
            ex.place_name !== nextPlace ||
            ex.camera_model !== nextCam ||
            ex.ai_tags_json !== nextTags ||
            ex.ai_caption !== nextCaption ||
            ex.ai_category !== nextCategory ||
            ex.aesthetic_score !== nextAes ||
            ex.highlight_start_ms !== nextHlStart ||
            ex.highlight_end_ms !== nextHlEnd ||
            ex.is_3d_capable !== next3d ||
            ex.subject_box_json !== nextBox ||
            ex.ai_indexed_at !== nextAiTs;

          if (!changed) {
            skippedUnchanged++;
            continue;
          }

          stmts.push(
            env.DB.prepare(
              `UPDATE media_items SET
                capture_timestamp = ?,
                latitude = ?,
                longitude = ?,
                place_name = ?,
                camera_model = ?,
                ai_tags_json = ?,
                ai_caption = ?,
                ai_category = ?,
                aesthetic_score = ?,
                highlight_start_ms = ?,
                highlight_end_ms = ?,
                is_3d_capable = ?,
                subject_box_json = ?,
                ai_indexed_at = ?,
                updated_at = ?
              WHERE dedup_id = ?`
            ).bind(
              nextCapTs,
              nextLat,
              nextLon,
              nextPlace,
              nextCam,
              nextTags,
              nextCaption,
              nextCategory,
              nextAes,
              nextHlStart,
              nextHlEnd,
              next3d,
              nextBox,
              nextAiTs,
              now,
              dedupId
            )
          );
          applied++;
        }

        if (stmts.length > 0) {
          stmts.push(touchTimelineStmt(env.DB, now));
          await env.DB.batch(stmts);
          invalidateHealthCache();
        }
        return jsonResponse({ ok: true, applied, skippedUnchanged });
      }

      // DELETE /api/companion/media/:dedupId
      const delMatch = /^\/api\/companion\/media\/([^/]+)$/.exec(path);
      if (request.method === 'DELETE' && delMatch) {
        const alsoDeleteHf = url.searchParams.get('hf') !== 'false';
        const result = await deleteEverywhere(env, [delMatch[1]], alsoDeleteHf);
        return jsonResponse({ ok: true, ...result });
      }

      // POST /api/companion/delete-batch
      if (request.method === 'POST' && path === '/api/companion/delete-batch') {
        const body = (await request.json().catch(() => null)) as {
          dedupIds?: unknown;
          alsoDeleteHf?: boolean;
        } | null;
        if (!body || !Array.isArray(body.dedupIds)) {
          return jsonResponse({ error: 'dedupIds array is required.' }, 400);
        }
        const ids = body.dedupIds.filter((x): x is string => typeof x === 'string');
        const result = await deleteEverywhere(env, ids, body.alsoDeleteHf !== false);
        return jsonResponse({ ok: true, ...result });
      }

      // GET / PUT /api/companion/profile (ETag + 304 skips re-downloading unchanged bundles)
      if (path === '/api/companion/profile') {
        if (request.method === 'GET') {
          const row = await env.DB.prepare(
            "SELECT value, updated_at FROM vault_meta WHERE key = 'customization_bundle'"
          ).first<{ value: string; updated_at: number }>();
          const updatedAt = row?.updated_at ?? 0;
          const etag = `"profile-${updatedAt}"`;
          if (request.headers.get('If-None-Match') === etag) {
            return new Response(null, {
              status: 304,
              headers: { ETag: etag, 'Cache-Control': 'private, no-cache', ...CORS_HEADERS },
            });
          }
          return jsonResponse(
            {
              updatedAt,
              bundleJson: row?.value ?? '',
            },
            200,
            { ETag: etag, 'Cache-Control': 'private, no-cache' }
          );
        }
        if (request.method === 'PUT') {
          const body = (await request.json().catch(() => null)) as {
            updatedAt?: number;
            bundleJson?: string;
          } | null;
          if (!body || typeof body.bundleJson !== 'string' || body.bundleJson.length > 250_000) {
            return jsonResponse({ error: 'Valid bundleJson string (<=250KB) is required.' }, 400);
          }
          const incomingTs =
            typeof body.updatedAt === 'number' && Number.isFinite(body.updatedAt)
              ? body.updatedAt
              : Date.now();
          const existing = await env.DB.prepare(
            "SELECT updated_at FROM vault_meta WHERE key = 'customization_bundle'"
          ).first<{ updated_at: number }>();
          if (!existing || incomingTs > existing.updated_at) {
            await env.DB.prepare(
              "INSERT INTO vault_meta (key, value, updated_at) VALUES ('customization_bundle', ?, ?) " +
                'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
            )
              .bind(body.bundleJson, incomingTs)
              .run();
            return jsonResponse({ ok: true, updatedAt: incomingTs });
          }
          return jsonResponse({ ok: true, updatedAt: existing.updated_at });
        }
      }

      // GET /api/thumbs/:dedupId and /api/blobs/:dedupId (streaming HF S3 proxy)
      const mediaMatch = /^\/api\/(thumbs|blobs)\/([^/]+)$/.exec(path);
      if (request.method === 'GET' && mediaMatch) {
        const kind = mediaMatch[1] === 'thumbs' ? 'thumb' : 'blob';
        const dedupId = sanitizeDedupId(mediaMatch[2]);
        if (!dedupId) {
          return jsonResponse({ error: 'Invalid dedupId.' }, 400);
        }
        if (!hasHfProxy(env)) {
          return jsonResponse(
            {
              error:
                'HF S3 proxy secrets (HF_BUCKET, HF_ACCESS_KEY, HF_SECRET_KEY) are not configured on this Worker. Clients should fetch encrypted objects directly from HF S3.',
            },
            501
          );
        }
        const etag = `"enc-${kind}-${dedupId}"`;
        if (request.headers.get('If-None-Match') === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              'Cache-Control': 'private, max-age=31536000, immutable',
              ...CORS_HEADERS,
            },
          });
        }

        // Edge cache immutable encrypted thumbnails (checked AFTER Bearer auth above)
        const edgeCache = kind === 'thumb' ? (caches as unknown as { default?: Cache }).default : undefined;
        const cacheReq = edgeCache
          ? new Request(`https://cache.maxxendata.internal/thumbs/${dedupId}`)
          : null;
        if (edgeCache && cacheReq) {
          const cached = await edgeCache.match(cacheReq);
          if (cached) {
            const hitHeaders = new Headers({
              'Content-Type': 'application/octet-stream',
              'Cache-Control': 'private, max-age=31536000, immutable',
              ETag: etag,
              'X-MXD-Cache': 'HIT',
              ...CORS_HEADERS,
            });
            const cLen = cached.headers.get('Content-Length');
            if (cLen) hitHeaders.set('Content-Length', cLen);
            return new Response(cached.body, { status: 200, headers: hitHeaders });
          }
        }

        const upstream = await signedHfFetch(env, 'GET', buildHfKey(env, kind, dedupId));
        if (!upstream.ok) {
          return jsonResponse(
            { error: `Encrypted ${kind} not found in HF Bucket (HTTP ${upstream.status}).` },
            upstream.status === 404 ? 404 : 502
          );
        }

        const clientHeaders = new Headers({
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'private, max-age=31536000, immutable',
          ETag: etag,
          'X-MXD-Cache': kind === 'thumb' ? 'MISS' : 'BYPASS',
          ...CORS_HEADERS,
        });
        const cl = upstream.headers.get('Content-Length');
        if (cl) clientHeaders.set('Content-Length', cl);

        if (edgeCache && cacheReq && upstream.body) {
          const [clientBody, cacheBody] = upstream.body.tee();
          const storeHeaders = new Headers({
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'public, max-age=31536000, immutable',
            ETag: etag,
          });
          if (cl) storeHeaders.set('Content-Length', cl);
          ctx.waitUntil(
            edgeCache.put(cacheReq, new Response(cacheBody, { status: 200, headers: storeHeaders }))
          );
          return new Response(clientBody, { status: 200, headers: clientHeaders });
        }

        return new Response(upstream.body, { status: 200, headers: clientHeaders });
      }

      return jsonResponse({ error: 'Not found.' }, 404);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Internal edge error.' },
        500
      );
    }
  },
};
