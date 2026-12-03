import type { MediaItem } from '../types/vault';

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

export function isExpiredTrashItem(item: Pick<MediaItem, 'trashedAt' | 'purgeAt'>, now = Date.now()): boolean {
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
      if (options.kind === 'photo' && item.mediaKind !== 'photo') return false;
      if (options.kind === 'video' && item.mediaKind !== 'video') return false;
      if (options.album && options.album !== 'ALL' && !item.albums.includes(options.album)) {
        return false;
      }
    }

    if (query) {
      const dateStr = new Date(item.capturedAt).toISOString().slice(0, 10);
      const monthLabel = `${MONTH_NAMES[(item.month - 1 + 12) % 12]} ${item.year}`.toLowerCase();
      const haystack = [
        item.filename,
        dateStr,
        monthLabel,
        ...item.albums,
        ...item.aiTags,
        item.aiCategory ?? '',
        item.aiCaption ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });
}

export function groupItemsByMonthYear(items: MediaItem[]): TimelineGroup[] {
  const sorted = [...items].sort((a, b) => b.capturedAt - a.capturedAt);
  const map = new Map<string, TimelineGroup>();

  for (const item of sorted) {
    const year = item.year || new Date(item.capturedAt).getUTCFullYear();
    const month = item.month || new Date(item.capturedAt).getUTCMonth() + 1;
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
