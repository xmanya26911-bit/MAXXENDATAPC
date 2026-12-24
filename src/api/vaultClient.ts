import type {
  AiDirectorEdl,
  MediaItem,
  MemoryCluster,
  PcOtaStatusResponse,
  ScrubberReport,
  VaultHealth,
  VaultPairingPayload,
} from '../types/vault';

let inMemorySessionToken: string | null = null;

export function setSessionToken(token: string | null): void {
  inMemorySessionToken = token;
}

export function getSessionToken(): string | null {
  return inMemorySessionToken;
}

async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (inMemorySessionToken) {
    headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
  }
  if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || `HTTP ${res.status}` };
  }

  if (!res.ok) {
    const errObj = data as { error?: string; message?: string; duplicate?: boolean };
    const err = new Error(errObj.message || errObj.error || `Request failed (${res.status})`);
    (err as Error & { status?: number; duplicate?: boolean }).status = res.status;
    (err as Error & { duplicate?: boolean }).duplicate = Boolean(errObj.duplicate);
    throw err;
  }

  return data as T;
}

export function mediaThumbUrl(dedupId: string): string {
  const st = inMemorySessionToken ? `?st=${encodeURIComponent(inMemorySessionToken)}` : '';
  return `/api/media/${encodeURIComponent(dedupId)}/thumb${st}`;
}

export function mediaStreamUrl(dedupId: string, download = false): string {
  const params = new URLSearchParams();
  if (inMemorySessionToken) params.set('st', inMemorySessionToken);
  if (download) params.set('download', '1');
  const qs = params.toString();
  return `/api/media/${encodeURIComponent(dedupId)}/stream${qs ? `?${qs}` : ''}`;
}

/**
 * Downloads a normal, decrypted copy of a vault item after re-verifying the
 * Master Passphrase on the server. Returns the plaintext file as a Blob.
 */
export async function exportMediaOriginal(
  dedupId: string,
  passphrase: string
): Promise<{ blob: Blob; filename: string; mimeType: string }> {
  const headers = new Headers();
  if (inMemorySessionToken) {
    headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
  }
  headers.set('Content-Type', 'application/json');

  const res = await fetch(`/api/media/${encodeURIComponent(dedupId)}/export`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ passphrase }),
  });

  if (!res.ok) {
    let message = `Download failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      // non-JSON error body
    }
    throw new Error(message);
  }

  const disposition = res.headers.get('Content-Disposition') ?? '';
  const filenameMatch = /filename="([^"]+)"/.exec(disposition);
  const filename = filenameMatch ? filenameMatch[1] : `maxxendata-${dedupId.slice(0, 8)}`;
  const mimeType = res.headers.get('Content-Type') || 'application/octet-stream';

  return { blob: await res.blob(), filename, mimeType };
}

export async function fetchAuthStatus(): Promise<VaultHealth> {
  return apiFetch<VaultHealth>('/api/auth/status');
}

export async function setupVault(params: {
  passphrase: string;
  confirmPassphrase: string;
  saltHex?: string;
  includeSamples: boolean;
}): Promise<{ sessionToken: string; health: VaultHealth }> {
  const res = await apiFetch<{ sessionToken: string; health: VaultHealth }>('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify(params),
  });
  setSessionToken(res.sessionToken);
  return res;
}

export async function unlockVault(
  passphrase: string
): Promise<{ sessionToken: string; health: VaultHealth }> {
  const res = await apiFetch<{ sessionToken: string; health: VaultHealth }>('/api/auth/unlock', {
    method: 'POST',
    body: JSON.stringify({ passphrase }),
  });
  setSessionToken(res.sessionToken);
  return res;
}

export async function lockVault(): Promise<VaultHealth> {
  const res = await apiFetch<{ locked: boolean; health: VaultHealth }>('/api/auth/lock', {
    method: 'POST',
  });
  setSessionToken(null);
  return res.health;
}

export async function fetchTimeline(): Promise<{
  items: MediaItem[];
  albums: string[];
  health: VaultHealth;
}> {
  return apiFetch('/api/timeline');
}

export async function uploadFileWeb(
  file: File,
  albums: string[],
  onProgress?: (pct: number) => void
): Promise<{ item: MediaItem; health: VaultHealth }> {
  if (onProgress) onProgress(25);
  const buffer = await file.arrayBuffer();
  if (onProgress) onProgress(60);

  const headers = new Headers();
  if (inMemorySessionToken) headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
  headers.set('Content-Type', 'application/octet-stream');
  headers.set('X-Original-Filename', encodeURIComponent(file.name));
  headers.set('X-Mime-Type', file.type || 'application/octet-stream');
  headers.set('X-Capture-Timestamp', String(file.lastModified || Date.now()));
  if (albums.length > 0) {
    headers.set('X-Albums', albums.map((a) => encodeURIComponent(a)).join(','));
  }

  const res = await fetch('/api/web-upload', {
    method: 'POST',
    headers,
    body: buffer,
  });

  const data = (await res.json().catch(() => ({}))) as {
    item?: MediaItem;
    health?: VaultHealth;
    error?: string;
    message?: string;
  };

  if (!res.ok) {
    throw new Error(data.message || data.error || `Upload failed (${res.status})`);
  }

  if (onProgress) onProgress(100);
  return { item: data.item!, health: data.health! };
}

export async function updateMediaItem(
  dedupId: string,
  patch: {
    favorite?: boolean;
    albums?: string[];
    action?: 'trash' | 'restore';
    originalFilename?: string;
  }
): Promise<{ item: MediaItem; albums?: string[]; health: VaultHealth }> {
  return apiFetch(`/api/media/${encodeURIComponent(dedupId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export async function purgeMediaPermanently(dedupId: string): Promise<{
  deletedCount?: number;
  hfDeletedCount?: number;
  hfErrors?: string[];
  health: VaultHealth;
}> {
  return apiFetch(`/api/media/${encodeURIComponent(dedupId)}`, {
    method: 'DELETE',
  });
}

export async function purgeMediaBatchPermanently(dedupIds: string[]): Promise<{
  deletedDedupIds: string[];
  deletedCount: number;
  hfDeletedCount: number;
  hfErrors: string[];
  health: VaultHealth;
}> {
  return apiFetch('/api/media/delete-batch', {
    method: 'POST',
    body: JSON.stringify({ dedupIds }),
  });
}

export interface MusicTrackMeta {
  id: string;
  title: string;
  artist: string;
  vibe: string;
  bpm: number;
  durationMs: number;
  format: 'mp3' | 'wav';
  beatsMs: number[];
}

export function trackAudioUrl(trackId: string, format: 'mp3' | 'wav' = 'mp3'): string {
  return `/api/audio/${encodeURIComponent(trackId)}.${format}`;
}

export async function runAiTagging(dedupId: string): Promise<{ item: MediaItem }> {
  return apiFetch(`/api/media/${encodeURIComponent(dedupId)}/ai-tag`, {
    method: 'POST',
  });
}

export async function runMetadataBackfill(): Promise<{
  ok: boolean;
  scanned: number;
  updated: number;
  burstGroups: number;
  health: VaultHealth;
}> {
  return apiFetch('/api/metadata/backfill', { method: 'POST' });
}

export async function indexVaultAiBatch(limit = 10): Promise<{
  indexed: number;
  remaining: number;
  errors: string[];
}> {
  return apiFetch('/api/ai/index-batch', {
    method: 'POST',
    body: JSON.stringify({ limit }),
  });
}

export async function expandAiSearch(query: string): Promise<{
  expandedTerms: string[];
  wantVideo?: boolean;
  wantPhoto?: boolean;
}> {
  return apiFetch('/api/ai/search', {
    method: 'POST',
    body: JSON.stringify({ query }),
  });
}

export async function testAiConnection(): Promise<{
  ok: boolean;
  model: string;
  latencyMs: number;
  reply: string;
}> {
  return apiFetch('/api/ai/test', { method: 'POST' });
}

export async function fetchMemories(): Promise<{
  memories: MemoryCluster[];
  tracks: Record<string, MusicTrackMeta>;
}> {
  return apiFetch('/api/memories');
}

export async function buildMemoryEdl(params: {
  dedupIds?: string[];
  title?: string;
  prompt?: string;
  trackId?: string;
}): Promise<{ edl: AiDirectorEdl }> {
  return apiFetch('/api/memories/edl', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function exportMemoryReelMp4(params: {
  dedupIds?: string[];
  title?: string;
  prompt?: string;
  trackId?: string;
  edl?: AiDirectorEdl;
}): Promise<{ item: MediaItem; edl: AiDirectorEdl; health: VaultHealth }> {
  return apiFetch('/api/memories/export-mp4', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export interface SanitizedSettingsResponse {
  config: {
    autoLockMinutes: number;
    pcToken: string;
    hfEndpoint: string;
    hfBucket: string;
    hfPrefix: string;
    hfRegion: string;
    hfAccessKey: string;
    hasHfSecretKey: boolean;
    githubOwner: string;
    githubRepo: string;
    githubBranch: string;
    githubManifestPath: string;
    hasGithubPat: boolean;
    aiEnabled?: boolean;
    aiApiBaseUrl?: string;
    aiModel?: string;
    hasAiApiKey?: boolean;
    otaServerUrl?: string;
    hasOtaAccessKey?: boolean;
    autoCheckUpdates?: boolean;
    edgeServerUrl?: string;
    hasEdgeToken?: boolean;
    renderBackupUrl?: string;
  };
  pairingPayload: VaultPairingPayload;
}

export async function fetchSettings(): Promise<SanitizedSettingsResponse> {
  return apiFetch('/api/settings');
}

export async function saveSettings(payload: {
  autoLockMinutes: number;
  pcToken: string;
  hfEndpoint: string;
  hfBucket: string;
  hfPrefix: string;
  hfRegion: string;
  hfAccessKey: string;
  hfSecretKey?: string;
  githubOwner: string;
  githubRepo: string;
  githubBranch: string;
  githubManifestPath: string;
  githubPat?: string;
  aiEnabled?: boolean;
  aiApiBaseUrl?: string;
  aiModel?: string;
  aiApiKey?: string;
  otaServerUrl?: string;
  otaAccessKey?: string;
  autoCheckUpdates?: boolean;
  edgeServerUrl?: string;
  edgeToken?: string;
  renderBackupUrl?: string;
}): Promise<{ ok: boolean; health: VaultHealth }> {
  return apiFetch('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function runScrubber(): Promise<{ report: ScrubberReport; health: VaultHealth }> {
  return apiFetch('/api/scrubber/run', { method: 'POST' });
}

export async function repairCorruptedBlob(
  dedupId: string
): Promise<{ item: MediaItem; health: VaultHealth }> {
  return apiFetch(`/api/scrubber/repair/${encodeURIComponent(dedupId)}`, { method: 'POST' });
}

export async function syncPendingToHF(): Promise<{
  uploaded: number;
  failed: Array<{ dedupId: string; error: string }>;
  health: VaultHealth;
}> {
  return apiFetch('/api/sync/hf', { method: 'POST' });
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

export async function fetchHfSyncStatus(): Promise<{
  status: HfPullStatus;
  health: VaultHealth;
}> {
  return apiFetch('/api/sync/hf/status');
}

export async function restoreFromHF(): Promise<{
  restored: number;
  indexed?: number;
  totalRemote?: number;
  skippedExisting?: number;
  backgroundRunning?: boolean;
  status?: HfPullStatus;
  errors: string[];
  health: VaultHealth;
}> {
  return apiFetch('/api/sync/hf/restore', { method: 'POST' });
}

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

export async function fetchEdgeSyncStatus(): Promise<{ status: EdgeSyncStatus; health: VaultHealth }> {
  return apiFetch('/api/sync/edge/status');
}

export async function syncWithEdgeD1(): Promise<{ ok: boolean; status: EdgeSyncStatus; health: VaultHealth }> {
  return apiFetch('/api/sync/edge', { method: 'POST' });
}

export async function pushGitHubLedger(): Promise<{
  commitSha: string;
  itemCount: number;
  health: VaultHealth;
}> {
  return apiFetch('/api/sync/github', { method: 'POST' });
}

export async function restoreGitHubLedger(): Promise<{
  restoredItems: number;
  health: VaultHealth;
}> {
  return apiFetch('/api/sync/github/restore', { method: 'POST' });
}

export async function importSampleMedia(): Promise<{
  importedCount: number;
  skippedCount: number;
  health: VaultHealth;
}> {
  return apiFetch('/api/samples/import', { method: 'POST' });
}

export async function fetchOtaStatus(): Promise<PcOtaStatusResponse> {
  return apiFetch('/api/ota/status');
}

export async function saveOtaConfig(payload: {
  otaServerUrl: string;
  otaAccessKey?: string;
  autoCheckUpdates: boolean;
}): Promise<{ ok: boolean; status: PcOtaStatusResponse }> {
  return apiFetch('/api/ota/config', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function checkPcOtaUpdate(): Promise<{
  updateAvailable: boolean;
  status: PcOtaStatusResponse;
}> {
  return apiFetch('/api/ota/check', { method: 'POST' });
}

export async function installPcOtaUpdate(): Promise<{
  ok: boolean;
  status: PcOtaStatusResponse;
}> {
  return apiFetch('/api/ota/install', { method: 'POST' });
}
