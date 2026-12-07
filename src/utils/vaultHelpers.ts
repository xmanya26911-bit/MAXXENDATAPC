import type { MediaItem, VaultLedgerItem } from '../types/vault';

export const TRASH_RETENTION_DAYS = 60;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface TimelineGroup {
  key: string;
  label: string;
  year: number;
  month: number;
  items: MediaItem[];
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, i);
  return `${value >= 10 || i === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

export function daysUntilPurge(purgeAt: number | null, now = Date.now()): number {
  if (!purgeAt) return TRASH_RETENTION_DAYS;
  const diff = purgeAt - now;
  if (diff <= 0) return 0;
  return Math.ceil(diff / (24 * 60 * 60 * 1000));
}

export function isExpiredTrashItem(
  item: Pick<MediaItem, 'trashedAt' | 'purgeAt'>,
  now = Date.now()
): boolean {
  if (!item.trashedAt) return false;
  const effectivePurge = item.purgeAt ?? item.trashedAt + TRASH_RETENTION_MS;
  return now >= effectivePurge;
}

export function filterMediaItems(
  items: MediaItem[],
  options: {
    search?: string;
    kind?: 'all' | 'photo' | 'video' | 'favorites';
    album?: string;
    trashed?: boolean;
  }
): MediaItem[] {
  const query = (options.search ?? '').trim().toLowerCase();
  const wantTrashed = Boolean(options.trashed);

  return items.filter((item) => {
    const isTrashed = item.trashedAt !== null;
    if (isTrashed !== wantTrashed) return false;

    if (!wantTrashed) {
      if (options.kind === 'favorites' && !item.favorite) return false;
      if (options.kind === 'photo' && item.isVideo) return false;
      if (options.kind === 'video' && !item.isVideo) return false;
      if (options.album && options.album !== 'ALL' && !item.albums.includes(options.album)) {
        return false;
      }
    }

    if (query) {
      const dt = new Date(item.captureTimestamp);
      const dateStr = dt.toISOString().slice(0, 10);
      const monthLabel = `${MONTH_NAMES[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`.toLowerCase();
      const extraFlags = [
        item.isVideo ? 'video mp4 clip' : 'photo image',
        item.is3DCapable ? '3d cinematic depth' : '',
        item.burstGroupId ? 'burst animation' : '',
      ].join(' ');
      const haystack = [
        item.originalFilename,
        item.dedupId,
        dateStr,
        monthLabel,
        item.placeName ?? '',
        item.cameraModel ?? '',
        extraFlags,
        ...item.albums,
        ...item.aiTags,
        item.aiCategory ?? '',
        item.aiCaption ?? '',
      ]
        .join(' ')
        .toLowerCase();
      const terms = query.split(/\s+/).filter(Boolean);
      if (!terms.every((term) => haystack.includes(term))) return false;
    }

    return true;
  });
}

export function groupItemsByMonthYear(items: MediaItem[]): TimelineGroup[] {
  const sorted = [...items].sort((a, b) => b.captureTimestamp - a.captureTimestamp);
  const map = new Map<string, TimelineGroup>();

  for (const item of sorted) {
    const dt = new Date(item.captureTimestamp || item.importedAt);
    const year = dt.getUTCFullYear();
    const month = dt.getUTCMonth() + 1;
    const key = `${year}-${String(month).padStart(2, '0')}`;
    let group = map.get(key);
    if (!group) {
      const monthName = MONTH_NAMES[(month - 1 + 12) % 12] ?? 'Unknown';
      group = {
        key,
        label: `${monthName} ${year}`,
        year,
        month,
        items: [],
      };
      map.set(key, group);
    }
    group.items.push(item);
  }

  return Array.from(map.values());
}

/**
 * Merges remote VaultLedgerItem entries from GitHub manifest.enc into local MediaItem[]
 * by dedupId, preserving pcSynced / hfSynced true flags across Android and PC.
 */
export function mergeLedgerItems(
  localItems: MediaItem[],
  remoteItems: VaultLedgerItem[],
  checkBlobExists: (dedupId: string) => boolean
): MediaItem[] {
  const byDedup = new Map<string, MediaItem>(
    localItems.map((item) => [item.dedupId, { ...item }])
  );

  for (const remote of remoteItems) {
    const existing = byDedup.get(remote.dedupId);
    const localBlobOnDisk = checkBlobExists(remote.dedupId);

    if (existing) {
      byDedup.set(remote.dedupId, {
        ...existing,
        originalFilename: existing.originalFilename || remote.originalFilename,
        mimeType: existing.mimeType || remote.mimeType,
        captureTimestamp: existing.captureTimestamp || remote.captureTimestamp,
        originalSizeBytes: existing.originalSizeBytes || remote.originalSizeBytes,
        encryptedSizeBytes: existing.encryptedSizeBytes || remote.encryptedSizeBytes,
        thumbSizeBytes: Math.max(existing.thumbSizeBytes, remote.thumbSizeBytes || 0),
        durationMs: existing.durationMs || remote.durationMs || 0,
        width: existing.width || remote.width || 0,
        height: existing.height || remote.height || 0,
        pcSynced: existing.pcSynced || localBlobOnDisk,
        hfSynced: Boolean(existing.hfSynced || remote.hfSynced),
        githubSynced: true,
        phoneSynced: Boolean(existing.phoneSynced || remote.hfSynced || remote.pcSynced),
      });
    } else {
      byDedup.set(remote.dedupId, {
        ...remote,
        pcSynced: localBlobOnDisk,
        hfSynced: Boolean(remote.hfSynced),
        githubSynced: true,
        phoneSynced: true,
        favorite: false,
        albums: [],
        aiTags: [],
        trashedAt: null,
        purgeAt: null,
        integrityStatus: localBlobOnDisk ? 'unverified' : 'missing',
        lastVerifiedAt: null,
      });
    }
  }

  return Array.from(byDedup.values());
}

export function toLedgerItem(item: MediaItem): VaultLedgerItem {
  return {
    uuid: item.uuid,
    originalFilename: item.originalFilename,
    mimeType: item.mimeType,
    captureTimestamp: item.captureTimestamp,
    importedAt: item.importedAt,
    originalSizeBytes: item.originalSizeBytes,
    encryptedSizeBytes: item.encryptedSizeBytes,
    thumbSizeBytes: item.thumbSizeBytes,
    dedupId: item.dedupId,
    blobSha256: item.blobSha256,
    isVideo: item.isVideo,
    durationMs: item.durationMs,
    width: item.width,
    height: item.height,
    pcSynced: item.pcSynced,
    hfSynced: item.hfSynced,
  };
}
