/**
 * MAXXENDATA Edge Worker (Cloudflare Workers + D1)
 *
 * Zero-Knowledge global edge companion API compatible 1:1 with Android `PcVaultClient.kt`.
 * - Encrypted `.mxd` blobs & `.thumb.mxd` thumbnails remain in Hugging Face S3.
 * - Master Passphrase / Master Key NEVER leave the user's devices.
 * - Metadata, dedup checks, tombstones, AI sync, and profile sync run in D1 (APAC).
 */

export interface Env {
  DB: D1Database;
  COMPANION_TOKEN: string;
  HF_ENDPOINT?: string;
  HF_BUCKET?: string;
  HF_PREFIX?: string;
  HF_REGION?: string;
  HF_ACCESS_KEY?: string;
  HF_SECRET_KEY?: string;
}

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

const DEDUP_RE = /^[a-z0-9_-]{8,128}$/i;
const encoder = new TextEncoder();

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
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
  objectKey: string
): Promise<Response> {
  const endpointRaw = (env.HF_ENDPOINT || 'https://s3.hf.co').trim().replace(/\/+$/, '');
  const endpointUrl = new URL(endpointRaw);
  const bucket = env.HF_BUCKET!.trim();
  const region = (env.HF_REGION || 'us-east-1').trim();
  const accessKey = env.HF_ACCESS_KEY!.trim();
  const secretKey = env.HF_SECRET_KEY!.trim();

  const encodedKey = objectKey.split('/').map(encodeRfc3986).join('/');
  const canonicalUri = `/${encodeRfc3986(bucket)}/${encodedKey}`;
  const targetUrl = `${endpointUrl.origin}${canonicalUri}`;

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
    '',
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

  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  for (const id of cleanIds) {
    stmts.push(
      env.DB.prepare(
        'INSERT INTO deleted_tombstones (dedup_id, deleted_at) VALUES (?, ?) ' +
          'ON CONFLICT(dedup_id) DO UPDATE SET deleted_at = excluded.deleted_at'
      ).bind(id, now)
    );
    stmts.push(env.DB.prepare('DELETE FROM media_items WHERE dedup_id = ?').bind(id));
  }
  stmts.push(touchTimelineStmt(env.DB, now));
  await env.DB.batch(stmts);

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

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // Public health endpoint (zero sensitive data)
      if (request.method === 'GET' && path === '/api/health') {
        const [countRow, updatedAt] = await Promise.all([
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM media_items WHERE trashed_at IS NULL').first<{
            cnt: number;
          }>(),
          getTimelineUpdatedAt(env.DB),
        ]);
        const cf = (request as Request & { cf?: { colo?: string; country?: string } }).cf;
        return jsonResponse({
          ok: true,
          mode: 'cloudflare-d1',
          cloudMode: true,
          vaultRoot: 'cloudflare-d1://maxxendata-vault-db',
          region: cf?.colo || 'edge',
          hfProxyConfigured: hasHfProxy(env),
          itemCount: countRow?.cnt ?? 0,
          updatedAt,
        });
      }

      if (path === '/') {
        return jsonResponse({
          service: 'MAXXENDATA Edge Worker',
          mode: 'cloudflare-d1',
          zeroKnowledge: true,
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

      // GET /api/companion/timeline?since=
      if (request.method === 'GET' && path === '/api/companion/timeline') {
        const since = Number(url.searchParams.get('since') || 0);
        const [updatedAt, countRow] = await Promise.all([
          getTimelineUpdatedAt(env.DB),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM media_items WHERE trashed_at IS NULL').first<{
            cnt: number;
          }>(),
        ]);
        const itemCount = countRow?.cnt ?? 0;
        const etag = `"d1-tl-${updatedAt}-${itemCount}-${since}"`;
        if (request.headers.get('If-None-Match') === etag) {
          return new Response(null, {
            status: 304,
            headers: { ETag: etag, 'Cache-Control': 'no-cache', ...CORS_HEADERS },
          });
        }

        const itemQuery =
          since > 0
            ? env.DB.prepare(
                'SELECT * FROM media_items WHERE trashed_at IS NULL AND (imported_at >= ? OR updated_at >= ? OR COALESCE(ai_indexed_at, 0) >= ?) ORDER BY capture_timestamp DESC'
              ).bind(since, since, since)
            : env.DB.prepare(
                'SELECT * FROM media_items WHERE trashed_at IS NULL ORDER BY capture_timestamp DESC'
              );

        const [itemsRes, tombRes] = await Promise.all([
          itemQuery.all<MediaRow>(),
          env.DB.prepare('SELECT dedup_id FROM deleted_tombstones ORDER BY deleted_at DESC LIMIT 5000').all<{
            dedup_id: string;
          }>(),
        ]);

        return jsonResponse(
          {
            items: (itemsRes.results || []).map(rowToTimelineItem),
            deletedDedupIds: (tombRes.results || []).map((t) => t.dedup_id),
            updatedAt,
          },
          200,
          { ETag: etag, 'Cache-Control': 'no-cache' }
        );
      }

      // POST /api/companion/items/upsert (PC/Android pushes encrypted vault metadata into D1)
      if (request.method === 'POST' && path === '/api/companion/items/upsert') {
        const body = (await request.json().catch(() => null)) as {
          items?: IncomingMediaItem[];
        } | null;
        if (!body || !Array.isArray(body.items)) {
          return jsonResponse({ error: 'items array is required.' }, 400);
        }

        const now = Date.now();
        const stmts: D1PreparedStatement[] = [];
        let applied = 0;

        for (const raw of body.items.slice(0, 200)) {
          const dedupId = sanitizeDedupId(String(raw?.dedupId || ''));
          if (!dedupId) continue;
          const uuid = String(raw.uuid || dedupId).slice(0, 128);
          const aiTags = Array.isArray(raw.aiTags) ? raw.aiTags.map(String).slice(0, 12) : [];
          const subjectBoxJson =
            Array.isArray(raw.subjectBox) && raw.subjectBox.length === 4
              ? JSON.stringify(raw.subjectBox.map(Number))
              : null;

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
              String(raw.originalFilename || `${dedupId}.mxd`).slice(0, 512),
              String(raw.mimeType || 'application/octet-stream').slice(0, 128),
              Number(raw.captureTimestamp || now),
              Number(raw.importedAt || now),
              Number(raw.originalSizeBytes || 0),
              Number(raw.encryptedSizeBytes || 0),
              Number(raw.thumbSizeBytes || 0),
              String(raw.blobSha256 || '').slice(0, 128),
              raw.isVideo ? 1 : 0,
              Number(raw.durationMs || 0),
              Number(raw.width || 0),
              Number(raw.height || 0),
              raw.pcSynced ? 1 : 0,
              raw.hfSynced ? 1 : 0,
              typeof raw.latitude === 'number' ? raw.latitude : null,
              typeof raw.longitude === 'number' ? raw.longitude : null,
              String(raw.placeName || '').slice(0, 256),
              String(raw.cameraModel || '').slice(0, 256),
              Number(raw.subSecTimeMs || 0),
              String(raw.burstGroupId || '').slice(0, 128),
              JSON.stringify(aiTags),
              String(raw.aiCaption || '').slice(0, 1024),
              String(raw.aiCategory || '').slice(0, 128),
              typeof raw.aestheticScore === 'number' && Number.isFinite(raw.aestheticScore)
                ? raw.aestheticScore
                : 0.5,
              Number(raw.highlightStartMs || 0),
              Number(raw.highlightEndMs || 0),
              raw.is3DCapable ? 1 : 0,
              subjectBoxJson,
              typeof raw.aiIndexedAt === 'number' ? raw.aiIndexedAt : null,
              typeof raw.trashedAt === 'number' ? raw.trashedAt : null,
              now
            )
          );
          applied++;
        }

        if (stmts.length > 0) {
          stmts.push(touchTimelineStmt(env.DB, now));
          await env.DB.batch(stmts);
        }
        return jsonResponse({ ok: true, applied, updatedAt: now });
      }

      // POST /api/companion/ai-sync
      if (request.method === 'POST' && path === '/api/companion/ai-sync') {
        const body = (await request.json().catch(() => null)) as {
          updates?: IncomingMediaItem[];
        } | null;
        if (!body || !Array.isArray(body.updates)) {
          return jsonResponse({ error: 'updates array is required.' }, 400);
        }

        const now = Date.now();
        const stmts: D1PreparedStatement[] = [];
        let applied = 0;

        for (const u of body.updates.slice(0, 200)) {
          const dedupId = sanitizeDedupId(String(u?.dedupId || ''));
          if (!dedupId) continue;

          const tagsJson =
            Array.isArray(u.aiTags) && u.aiTags.length > 0
              ? JSON.stringify(Array.from(new Set(u.aiTags.map(String))).slice(0, 12))
              : null;
          const boxJson =
            Array.isArray(u.subjectBox) && u.subjectBox.length === 4
              ? JSON.stringify(u.subjectBox.map(Number))
              : null;

          stmts.push(
            env.DB.prepare(
              `UPDATE media_items SET
                capture_timestamp = CASE WHEN ? IS NOT NULL AND ? < capture_timestamp THEN ? ELSE capture_timestamp END,
                latitude = COALESCE(?, latitude),
                longitude = COALESCE(?, longitude),
                place_name = CASE WHEN ? != '' THEN ? ELSE place_name END,
                camera_model = CASE WHEN ? != '' THEN ? ELSE camera_model END,
                ai_tags_json = COALESCE(?, ai_tags_json),
                ai_caption = CASE WHEN ? != '' THEN ? ELSE ai_caption END,
                ai_category = CASE WHEN ? != '' THEN ? ELSE ai_category END,
                aesthetic_score = COALESCE(?, aesthetic_score),
                highlight_start_ms = COALESCE(?, highlight_start_ms),
                highlight_end_ms = COALESCE(?, highlight_end_ms),
                is_3d_capable = CASE WHEN ? = 1 THEN 1 ELSE is_3d_capable END,
                subject_box_json = COALESCE(?, subject_box_json),
                ai_indexed_at = COALESCE(?, ai_indexed_at),
                updated_at = ?
              WHERE dedup_id = ?`
            ).bind(
              typeof u.captureTimestamp === 'number' && u.captureTimestamp > 0 ? u.captureTimestamp : null,
              typeof u.captureTimestamp === 'number' && u.captureTimestamp > 0 ? u.captureTimestamp : null,
              typeof u.captureTimestamp === 'number' && u.captureTimestamp > 0 ? u.captureTimestamp : null,
              typeof u.latitude === 'number' ? u.latitude : null,
              typeof u.longitude === 'number' ? u.longitude : null,
              typeof u.placeName === 'string' ? u.placeName.trim() : '',
              typeof u.placeName === 'string' ? u.placeName.trim() : '',
              typeof u.cameraModel === 'string' ? u.cameraModel.trim() : '',
              typeof u.cameraModel === 'string' ? u.cameraModel.trim() : '',
              tagsJson,
              typeof u.aiCaption === 'string' ? u.aiCaption.trim() : '',
              typeof u.aiCaption === 'string' ? u.aiCaption.trim() : '',
              typeof u.aiCategory === 'string' ? u.aiCategory.trim() : '',
              typeof u.aiCategory === 'string' ? u.aiCategory.trim() : '',
              typeof u.aestheticScore === 'number' && Number.isFinite(u.aestheticScore) ? u.aestheticScore : null,
              typeof u.highlightStartMs === 'number' ? Math.max(0, Math.round(u.highlightStartMs)) : null,
              typeof u.highlightEndMs === 'number' ? Math.max(0, Math.round(u.highlightEndMs)) : null,
              u.is3DCapable === true ? 1 : 0,
              boxJson,
              typeof u.aiIndexedAt === 'number' ? u.aiIndexedAt : null,
              now,
              dedupId
            )
          );
          applied++;
        }

        if (stmts.length > 0) {
          stmts.push(touchTimelineStmt(env.DB, now));
          await env.DB.batch(stmts);
        }
        return jsonResponse({ ok: true, applied });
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

      // GET / PUT /api/companion/profile
      if (path === '/api/companion/profile') {
        if (request.method === 'GET') {
          const row = await env.DB.prepare(
            "SELECT value, updated_at FROM vault_meta WHERE key = 'customization_bundle'"
          ).first<{ value: string; updated_at: number }>();
          return jsonResponse({
            updatedAt: row?.updated_at ?? 0,
            bundleJson: row?.value ?? '',
          });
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
          if (!existing || incomingTs >= existing.updated_at) {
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
              'Cache-Control': 'private, max-age=86400, immutable',
              ...CORS_HEADERS,
            },
          });
        }
        const upstream = await signedHfFetch(env, 'GET', buildHfKey(env, kind, dedupId));
        if (!upstream.ok) {
          return jsonResponse(
            { error: `Encrypted ${kind} not found in HF Bucket (HTTP ${upstream.status}).` },
            upstream.status === 404 ? 404 : 502
          );
        }
        const headers = new Headers({
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'private, max-age=86400, immutable',
          ETag: etag,
          ...CORS_HEADERS,
        });
        const cl = upstream.headers.get('Content-Length');
        if (cl) headers.set('Content-Length', cl);
        return new Response(upstream.body, { status: 200, headers });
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
