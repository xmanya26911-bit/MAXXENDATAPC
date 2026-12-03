import type {
  AndroidPairingPayload,
  MediaItem,
  ScrubberReport,
  VaultHealth,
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

export function mediaThumbUrl(id: string): string {
  const st = inMemorySessionToken ? `?st=${encodeURIComponent(inMemorySessionToken)}` : '';
  return `/api/media/${encodeURIComponent(id)}/thumb${st}`;
}

export function mediaStreamUrl(id: string, download = false): string {
  const params = new URLSearchParams();
  if (inMemorySessionToken) params.set('st', inMemorySessionToken);
  if (download) params.set('download', '1');
  const qs = params.toString();
  return `/api/media/${encodeURIComponent(id)}/stream${qs ? `?${qs}` : ''}`;
}

export async function fetchAuthStatus(): Promise<VaultHealth> {
  return apiFetch<VaultHealth>('/api/auth/status');
}

export async function setupVault(params: {
  passphrase: string;
  confirmPassphrase: string;
  importedSaltBase64?: string;
  includeSamples: boolean;
}): Promise<{ sessionToken: string; health: VaultHealth }> {
  const res = await apiFetch<{ sessionToken: string; health: VaultHealth }>('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify(params),
  });
  setSessionToken(res.sessionToken);
  return res;
}

export async function unlockVault(passphrase: string): Promise<{ sessionToken: string; health: VaultHealth }> {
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

export async function uploadFileResumable(
  file: File,
  albums: string[],
  onProgress?: (pct: number) => void
): Promise<{ item: MediaItem; health: VaultHealth }> {
  const { sessionId } = await apiFetch<{ sessionId: string }>('/api/upload/init', {
    method: 'POST',
    body: JSON.stringify({
      filename: file.name,
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: file.size,
      capturedAt: file.lastModified || Date.now(),
      isPreEncrypted: false,
      albums,
    }),
  });

  const CHUNK_SIZE = 2 * 1024 * 1024;
  let offset = 0;

  while (offset < file.size || (file.size === 0 && offset === 0)) {
    const slice = file.slice(offset, offset + CHUNK_SIZE);
    const buf = await slice.arrayBuffer();
    const headers = new Headers();
    if (inMemorySessionToken) headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
    headers.set('Content-Type', 'application/octet-stream');

    const chunkRes = await fetch(
      `/api/upload/chunk?sessionId=${encodeURIComponent(sessionId)}&offset=${offset}`,
      {
        method: 'PUT',
        headers,
        body: buf,
      }
    );

    if (!chunkRes.ok) {
      const errJson = (await chunkRes.json().catch(() => ({}))) as { error?: string };
      throw new Error(errJson.error || 'Chunk upload failed.');
    }

    offset += buf.byteLength;
    if (onProgress && file.size > 0) {
      onProgress(Math.min(95, Math.round((offset / file.size) * 95)));
    }
    if (file.size === 0) break;
  }

  const completed = await apiFetch<{ item: MediaItem; health: VaultHealth }>('/api/upload/complete', {
    method: 'POST',
    body: JSON.stringify({ sessionId, albums, fromPhone: false }),
  });

  if (onProgress) onProgress(100);
  return completed;
}

export async function updateMediaItem(
  id: string,
  patch: {
    favorite?: boolean;
    albums?: string[];
    action?: 'trash' | 'restore';
    filename?: string;
  }
): Promise<{ item: MediaItem; albums?: string[]; health: VaultHealth }> {
  return apiFetch(`/api/media/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export async function purgeMediaPermanently(id: string): Promise<{ health: VaultHealth }> {
  return apiFetch(`/api/media/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function runAiTagging(id: string): Promise<{ item: MediaItem }> {
  return apiFetch(`/api/media/${encodeURIComponent(id)}/ai-tag`, {
    method: 'POST',
  });
}

export interface SanitizedSettingsResponse {
  config: {
    autoLockMinutes: number;
    hfBucket: {
      bucketName: string;
      endpoint: string;
      accessKeyId: string;
      secretAccessKey: string;
      hasSecretAccessKey: boolean;
    };
    githubLedger: {
      owner: string;
      repo: string;
      branch: string;
      token: string;
      hasToken: boolean;
    };
  };
  pairingPayload: AndroidPairingPayload;
}

export async function fetchSettings(): Promise<SanitizedSettingsResponse> {
  return apiFetch('/api/settings');
}

export async function saveSettings(payload: {
  autoLockMinutes: number;
  hfBucket: {
    bucketName: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey?: string;
  };
  githubLedger: {
    owner: string;
    repo: string;
    branch: string;
    token?: string;
  };
}): Promise<{ ok: boolean; health: VaultHealth }> {
  return apiFetch('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function runScrubber(): Promise<{ report: ScrubberReport; health: VaultHealth }> {
  return apiFetch('/api/scrubber/run', { method: 'POST' });
}

export async function repairCorruptedBlob(id: string): Promise<{ item: MediaItem; health: VaultHealth }> {
  return apiFetch(`/api/scrubber/repair/${encodeURIComponent(id)}`, { method: 'POST' });
}

export async function syncPendingToHF(): Promise<{
  uploaded: number;
  failed: Array<{ id: string; error: string }>;
  health: VaultHealth;
}> {
  return apiFetch('/api/sync/hf', { method: 'POST' });
}

export async function restoreFromHF(): Promise<{
  restored: number;
  errors: string[];
  health: VaultHealth;
}> {
  return apiFetch('/api/sync/hf/restore', { method: 'POST' });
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
  albumsCount: number;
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
