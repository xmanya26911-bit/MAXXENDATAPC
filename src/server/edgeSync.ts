import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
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

export interface EdgeSyncOptions {
  /** Force re-sending all items regardless of local fingerprint cache (Worker still diffs before writing). */
  forceFull?: boolean;
  /** Explicitly ask Edge Worker to scan HF S3 bucket for unindexed keys (disabled by default to save D1 quota). */
  syncHf?: boolean;
}

interface PersistedEdgeSyncState {
  edgeUrl: string;
  lastTimelineEtag: string;
  lastRemoteUpdatedAt: number;
  lastSyncAt: number;
  itemHashes: Record<string, string>;
  syncedTombstones: string[];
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
let cachedPersistedState: PersistedEdgeSyncState | null = null;
let cachedStatePath = '';

function stateFilePath(store: VaultStore): string {
  return path.join(store.dbDir, 'edge-sync-state.json');
}

function loadPersistedState(store: VaultStore, edgeUrl: string): PersistedEdgeSyncState {
  const filePath = stateFilePath(store);
  if (cachedPersistedState && cachedStatePath === filePath && cachedPersistedState.edgeUrl === edgeUrl) {
    return cachedPersistedState;
  }
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as Partial<PersistedEdgeSyncState>;
      if (parsed && parsed.edgeUrl === edgeUrl) {
        cachedPersistedState = {
          edgeUrl,
          lastTimelineEtag: typeof parsed.lastTimelineEtag === 'string' ? parsed.lastTimelineEtag : '',
          lastRemoteUpdatedAt: typeof parsed.lastRemoteUpdatedAt === 'number' ? parsed.lastRemoteUpdatedAt : 0,
          lastSyncAt: typeof parsed.lastSyncAt === 'number' ? parsed.lastSyncAt : 0,
          itemHashes: parsed.itemHashes && typeof parsed.itemHashes === 'object' ? parsed.itemHashes : {},
          syncedTombstones: Array.isArray(parsed.syncedTombstones) ? parsed.syncedTombstones : [],
        };
        cachedStatePath = filePath;
        return cachedPersistedState;
      }
    }
  } catch {
    // Ignore corrupt/missing sidecar cache; we rebuild it incrementally.
  }
  cachedPersistedState = {
    edgeUrl,
    lastTimelineEtag: '',
    lastRemoteUpdatedAt: 0,
    lastSyncAt: 0,
    itemHashes: {},
    syncedTombstones: [],
  };
  cachedStatePath = filePath;
  return cachedPersistedState;
}

function savePersistedState(store: VaultStore, state: PersistedEdgeSyncState): void {
  try {
    const filePath = stateFilePath(store);
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state), 'utf8');
    fs.renameSync(tmpPath, filePath);
    cachedPersistedState = state;
    cachedStatePath = filePath;
  } catch {
    // Non-fatal; in-memory cache still prevents redundant pushes.
  }
}

function hashSerializedItem(serialized: ReturnType<typeof serializeItemForEdge>): string {
  return crypto.createHash('sha1').update(JSON.stringify(serialized)).digest('hex').slice(0, 16);
}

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
 * - Pushes only new/changed local PC vault metadata rows + tombstones to D1.
 * - Pulls new Phone/HF-indexed rows incrementally with ?since= + If-None-Match.
 */
export async function syncWithEdgeD1(
  store: VaultStore,
  options?: EdgeSyncOptions
): Promise<EdgeSyncStatus> {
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

    const forceFull = Boolean(options?.forceFull);
    const shouldSyncHf = Boolean(options?.syncHf);
    const syncState = loadPersistedState(store, target.url);
    const syncedTombSet = new Set(syncState.syncedTombstones.map((t) => t.toLowerCase()));

    edgeState.syncing = true;
    edgeState.lastError = '';
    let pushed = 0;
    let pulled = 0;
    let stateDirty = false;

    try {
      const headers = {
        Authorization: `Bearer ${target.token}`,
        'Content-Type': 'application/json',
      };

      // 1. Push only NEW tombstones (deletes) to Edge D1
      const tombstoneIds = Object.keys(db.deletedDedupIds ?? {})
        .map((id) => id.trim().toLowerCase())
        .filter((id) => id && (forceFull || !syncedTombSet.has(id)));
      if (tombstoneIds.length > 0) {
        const delResp = await fetch(`${target.url}/api/companion/delete-batch`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ dedupIds: tombstoneIds, alsoDeleteHf: false }),
        });
        if (!delResp.ok) {
          throw new Error(`Edge delete-batch HTTP ${delResp.status}`);
        }
        for (const id of tombstoneIds) {
          syncedTombSet.add(id);
          delete syncState.itemHashes[id];
        }
        syncState.syncedTombstones = Array.from(syncedTombSet).slice(-5000);
        stateDirty = true;
      }

      // 2. Push only NEW or MODIFIED items (skips unchanged items completely!)
      const activeIds = new Set<string>();
      const changedBatch: Array<{
        dedupId: string;
        hash: string;
        payload: ReturnType<typeof serializeItemForEdge>;
      }> = [];
      for (const item of db.items) {
        const key = item.dedupId.trim().toLowerCase();
        if (!key) continue;
        activeIds.add(key);
        const payload = serializeItemForEdge(item);
        const hash = hashSerializedItem(payload);
        if (forceFull || syncState.itemHashes[key] !== hash) {
          changedBatch.push({ dedupId: key, hash, payload });
        }
      }

      // Prune deleted keys from local hash cache
      for (const cachedKey of Object.keys(syncState.itemHashes)) {
        if (!activeIds.has(cachedKey)) {
          delete syncState.itemHashes[cachedKey];
          stateDirty = true;
        }
      }

      for (let i = 0; i < changedBatch.length; i += 100) {
        const slice = changedBatch.slice(i, i + 100);
        const upResp = await fetch(`${target.url}/api/companion/items/upsert`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ items: slice.map((entry) => entry.payload) }),
        });
        if (!upResp.ok) {
          throw new Error(`Edge upsert HTTP ${upResp.status}`);
        }
        for (const entry of slice) {
          syncState.itemHashes[entry.dedupId] = entry.hash;
        }
        pushed += slice.length;
        stateDirty = true;
      }

      // 3. Pull timeline incrementally with ?since= + If-None-Match (304 = 2 D1 rows read, delta = only changed rows!)
      const tlHeaders: Record<string, string> = {
        Authorization: `Bearer ${target.token}`,
      };
      if (!forceFull && syncState.lastTimelineEtag) {
        tlHeaders['If-None-Match'] = syncState.lastTimelineEtag;
      }
      const sinceParam =
        !forceFull && syncState.lastRemoteUpdatedAt > 0
          ? `?since=${syncState.lastRemoteUpdatedAt}`
          : '';
      const tlResp = await fetch(`${target.url}/api/companion/timeline${sinceParam}`, {
        method: 'GET',
        headers: tlHeaders,
      });
      if (tlResp.status === 304) {
        // Nothing changed on Edge D1 since last pull.
      } else if (tlResp.ok) {
        const nextEtag = tlResp.headers.get('ETag') || '';
        if (nextEtag && nextEtag !== syncState.lastTimelineEtag) {
          syncState.lastTimelineEtag = nextEtag;
          stateDirty = true;
        }
        const payload = (await tlResp.json()) as {
          items?: Array<Partial<MediaItem> & { dedupId: string }>;
          deletedDedupIds?: string[];
          updatedAt?: number;
        };
        if (typeof payload.updatedAt === 'number' && payload.updatedAt > syncState.lastRemoteUpdatedAt) {
          syncState.lastRemoteUpdatedAt = payload.updatedAt;
          stateDirty = true;
        }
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
              delete syncState.itemHashes[key];
              stateDirty = true;
            } else {
              surviving.push(item);
            }
          }
          if (mutated) {
            freshDb.items = surviving;
            freshDb.deletedDedupIds = nextTombs;
          }
          for (const t of remoteTombs) {
            if (!syncedTombSet.has(t)) {
              syncedTombSet.add(t);
              stateDirty = true;
            }
          }
          syncState.syncedTombstones = Array.from(syncedTombSet).slice(-5000);
        }

        const localByDedup = new Map(freshDb.items.map((i) => [i.dedupId.toLowerCase(), i]));
        for (const r of payload.items ?? []) {
          const key = (r.dedupId || '').trim().toLowerCase();
          if (!key || remoteTombs.has(key)) continue;
          if (!localByDedup.has(key)) {
            const addedItem: MediaItem = {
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
            };
            freshDb.items.push(addedItem);
            syncState.itemHashes[key] = hashSerializedItem(serializeItemForEdge(addedItem));
            pulled++;
            mutated = true;
            stateDirty = true;
          }
        }

        if (mutated) {
          store.saveDatabase(freshDb, { skipEdgeHook: true });
        }
      }

      // 4. Only sweep Hugging Face bucket into D1 when explicitly requested (never on automatic saves!)
      if (shouldSyncHf) {
        await fetch(`${target.url}/api/companion/sync-hf`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${target.token}` },
        }).catch(() => {});
      }

      const now = Date.now();
      syncState.lastSyncAt = now;
      if (stateDirty || pushed > 0 || pulled > 0) {
        savePersistedState(store, syncState);
      }
      edgeState.lastSyncAt = now;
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
 * Debounced incremental background sync triggered when the local PC vault database changes.
 */
export function scheduleEdgeSync(store: VaultStore, delayMs = 5000): void {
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
