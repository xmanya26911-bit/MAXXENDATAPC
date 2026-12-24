import type { MediaItem, VaultConfig } from '../types/vault';
import type { VaultStore } from './store';

export const DEFAULT_EDGE_SERVER_URL = 'https://maxxendata-edge.maxxen-brain.workers.dev';

export interface EdgeSyncStatus {
  enabled: boolean;
  edgeUrl: string;
  renderBackupUrl: string;
  syncing: boolean;
  lastSyncAt: number;
  lastPushedCount: number;
  lastPulledCount: number;
  lastError: string;
}

const edgeState: EdgeSyncStatus = {
  enabled: false,
  edgeUrl: DEFAULT_EDGE_SERVER_URL,
  renderBackupUrl: '',
  syncing: false,
  lastSyncAt: 0,
  lastPushedCount: 0,
  lastPulledCount: 0,
  lastError: '',
};

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let syncInFlight: Promise<EdgeSyncStatus> | null = null;

function resolveEdgeTarget(config: VaultConfig): {
  url: string;
  token: string;
  renderBackupUrl: string;
} {
  const url = (process.env.EDGE_SERVER_URL || config.edgeServerUrl || DEFAULT_EDGE_SERVER_URL)
    .trim()
    .replace(/\/+$/, '');
  const token = (process.env.EDGE_TOKEN || config.edgeToken || '').trim();
  const renderBackupUrl = (process.env.RENDER_BACKUP_URL || config.renderBackupUrl || '')
    .trim()
    .replace(/\/+$/, '');
  return { url, token, renderBackupUrl };
}

export function getEdgeSyncStatus(store: VaultStore): EdgeSyncStatus {
  try {
    const target = resolveEdgeTarget(store.getDatabase().config);
    return {
      ...edgeState,
      enabled: Boolean(target.url && target.token),
      edgeUrl: target.url,
      renderBackupUrl: target.renderBackupUrl,
    };
  } catch {
    return { ...edgeState };
  }
}

function serializeItemForEdge(item: MediaItem) {
  return {
    uuid: item.uuid,
    dedupId: item.dedupId,
    originalFilename: item.originalFilename,
    mimeType: item.mimeType,
    captureTimestamp: item.captureTimestamp,
    importedAt: item.importedAt,
    originalSizeBytes: item.originalSizeBytes,
    encryptedSizeBytes: item.encryptedSizeBytes,
    thumbSizeBytes: item.thumbSizeBytes,
    blobSha256: item.blobSha256,
    isVideo: item.isVideo,
    durationMs: item.durationMs,
    width: item.width,
    height: item.height,
    pcSynced: item.pcSynced,
    hfSynced: item.hfSynced,
    latitude: item.latitude ?? null,
    longitude: item.longitude ?? null,
    placeName: item.placeName ?? '',
    cameraModel: item.cameraModel ?? '',
    subSecTimeMs: item.subSecTimeMs ?? 0,
    burstGroupId: item.burstGroupId ?? '',
    aiTags: item.aiTags ?? [],
    aiCaption: item.aiCaption ?? '',
    aiCategory: item.aiCategory ?? '',
    aestheticScore: item.aestheticScore ?? 0.5,
    highlightStartMs: item.highlightStartMs ?? 0,
    highlightEndMs: item.highlightEndMs ?? 0,
    is3DCapable: Boolean(item.is3DCapable),
    subjectBox: item.subjectBox ?? null,
    aiIndexedAt: item.aiIndexedAt ?? null,
    trashedAt: item.trashedAt ?? null,
  };
}

/**
 * Bidirectional PC <-> Cloudflare Edge D1 metadata sync (Zero-Knowledge).
 * - Never sends Master Passphrase or Master Key.
 * - Pushes all local PC vault metadata rows + tombstones to D1.
 * - Pulls new Phone/HF-indexed rows back into local PC vault.json (without overwriting richer local metadata).
 */
export async function syncWithEdgeD1(store: VaultStore): Promise<EdgeSyncStatus> {
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    const db = store.getDatabase();
    const target = resolveEdgeTarget(db.config);
    edgeState.edgeUrl = target.url;
    edgeState.renderBackupUrl = target.renderBackupUrl;
    edgeState.enabled = Boolean(target.url && target.token);

    if (!target.url || !target.token) {
      return { ...edgeState };
    }

    edgeState.syncing = true;
    edgeState.lastError = '';
    let pushed = 0;
    let pulled = 0;

    try {
      const headers = {
        Authorization: `Bearer ${target.token}`,
        'Content-Type': 'application/json',
      };

      // 1. Push tombstones (deletes) to Edge D1
      const tombstoneIds = Object.keys(db.deletedDedupIds ?? {});
      if (tombstoneIds.length > 0) {
        const delResp = await fetch(`${target.url}/api/companion/delete-batch`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ dedupIds: tombstoneIds, alsoDeleteHf: false }),
        });
        if (!delResp.ok) {
          throw new Error(`Edge delete-batch HTTP ${delResp.status}`);
        }
      }

      // 2. Push local items in batches of 100
      const serialized = db.items.map(serializeItemForEdge);
      for (let i = 0; i < serialized.length; i += 100) {
        const batch = serialized.slice(i, i + 100);
        const upResp = await fetch(`${target.url}/api/companion/items/upsert`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ items: batch }),
        });
        if (!upResp.ok) {
          throw new Error(`Edge upsert HTTP ${upResp.status}`);
        }
        pushed += batch.length;
      }

      // 3. Pull any new items / tombstones indexed by Phone or HF S3 on Edge D1
      const tlResp = await fetch(`${target.url}/api/companion/timeline`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${target.token}` },
      });
      if (tlResp.ok) {
        const payload = (await tlResp.json()) as {
          items?: Array<Partial<MediaItem> & { dedupId: string }>;
          deletedDedupIds?: string[];
        };
        const freshDb = store.getDatabase();
        const remoteTombs = new Set((payload.deletedDedupIds ?? []).map((x) => x.toLowerCase()));
        let mutated = false;

        if (remoteTombs.size > 0) {
          const nextTombs = { ...(freshDb.deletedDedupIds ?? {}) };
          const surviving: MediaItem[] = [];
          for (const item of freshDb.items) {
            const key = item.dedupId.toLowerCase();
            if (remoteTombs.has(key)) {
              mutated = true;
              nextTombs[key] = nextTombs[key] ?? Date.now();
            } else {
              surviving.push(item);
            }
          }
          if (mutated) {
            freshDb.items = surviving;
            freshDb.deletedDedupIds = nextTombs;
          }
        }

        const localByDedup = new Map(freshDb.items.map((i) => [i.dedupId.toLowerCase(), i]));
        for (const r of payload.items ?? []) {
          const key = (r.dedupId || '').trim().toLowerCase();
          if (!key || remoteTombs.has(key)) continue;
          if (!localByDedup.has(key)) {
            freshDb.items.push({
              uuid: r.uuid || key,
              originalFilename: r.originalFilename || `IMG_${key.slice(0, 12)}.jpg`,
              mimeType: r.mimeType || 'application/octet-stream',
              captureTimestamp: r.captureTimestamp || Date.now(),
              importedAt: r.importedAt || Date.now(),
              originalSizeBytes: r.originalSizeBytes || 0,
              encryptedSizeBytes: r.encryptedSizeBytes || 0,
              thumbSizeBytes: r.thumbSizeBytes || 0,
              dedupId: key,
              blobSha256: r.blobSha256 || '',
              isVideo: Boolean(r.isVideo),
              durationMs: r.durationMs || 0,
              width: r.width || 0,
              height: r.height || 0,
              pcSynced: Boolean(r.pcSynced),
              hfSynced: Boolean(r.hfSynced),
              phoneSynced: true,
              githubSynced: false,
              favorite: false,
              albums: [],
              aiTags: Array.isArray(r.aiTags) ? r.aiTags : [],
              aiCaption: r.aiCaption || '',
              aiCategory: r.aiCategory || '',
              aestheticScore: r.aestheticScore ?? 0.5,
              highlightStartMs: r.highlightStartMs ?? 0,
              highlightEndMs: r.highlightEndMs ?? 0,
              is3DCapable: Boolean(r.is3DCapable),
              subjectBox: r.subjectBox ?? null,
              aiIndexedAt: r.aiIndexedAt ?? null,
              latitude: r.latitude ?? null,
              longitude: r.longitude ?? null,
              placeName: r.placeName ?? '',
              cameraModel: r.cameraModel ?? '',
              subSecTimeMs: r.subSecTimeMs ?? 0,
              burstGroupId: r.burstGroupId ?? '',
              trashedAt: null,
              purgeAt: null,
              integrityStatus: 'unverified',
              lastVerifiedAt: null,
            });
            pulled++;
            mutated = true;
          }
        }

        if (mutated) {
          store.saveDatabase(freshDb, { skipEdgeHook: true });
        }
      }

      // 4. Ask Edge to sweep Hugging Face bucket into D1 if configured (best-effort)
      await fetch(`${target.url}/api/companion/sync-hf`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${target.token}` },
      }).catch(() => {});

      edgeState.lastSyncAt = Date.now();
      edgeState.lastPushedCount = pushed;
      edgeState.lastPulledCount = pulled;
    } catch (err) {
      edgeState.lastError = err instanceof Error ? err.message : 'Edge D1 sync failed';
    } finally {
      edgeState.syncing = false;
      syncInFlight = null;
    }

    return { ...edgeState };
  })();

  return syncInFlight;
}

/**
 * Debounced background sync triggered whenever the local PC vault database changes.
 */
export function scheduleEdgeSync(store: VaultStore, delayMs = 2000): void {
  try {
    const target = resolveEdgeTarget(store.getDatabase().config);
    if (!target.url || !target.token) return;
  } catch {
    return;
  }
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    syncWithEdgeD1(store).catch(() => {});
  }, delayMs);
}
