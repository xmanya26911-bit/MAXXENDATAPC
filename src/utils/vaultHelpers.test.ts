import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TRASH_RETENTION_DAYS,
  TRASH_RETENTION_MS,
  daysUntilPurge,
  filterMediaItems,
  formatBytes,
  groupItemsByMonthYear,
  isExpiredTrashItem,
} from './vaultHelpers';
import type { MediaItem } from '../types/vault';

function makeItem(overrides: Partial<MediaItem>): MediaItem {
  return {
    id: 'id-1',
    filename: 'IMG_001.jpg',
    mimeType: 'image/jpeg',
    mediaKind: 'photo',
    sizeBytes: 1024,
    encryptedSizeBytes: 1056,
    capturedAt: Date.UTC(2026, 10, 15),
    uploadedAt: Date.UTC(2026, 10, 15),
    year: 2026,
    month: 11,
    blobPath: 'blobs/2026/11/id-1.mxd',
    thumbPath: 'thumbs/id-1.mxd.thumb',
    dedupId: 'dedup-1',
    blobSha256: 'sha-1',
    phoneSynced: true,
    pcSynced: true,
    hfSynced: false,
    githubSynced: false,
    favorite: false,
    albums: [],
    aiTags: [],
    trashedAt: null,
    purgeAt: null,
    integrityStatus: 'verified',
    lastVerifiedAt: null,
    ...overrides,
  };
}

test('formatBytes formats human-readable storage sizes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
});

test('60-day non-destructive trash retention math', () => {
  const now = Date.UTC(2026, 11, 2);
  const freshTrash = makeItem({
    trashedAt: now,
    purgeAt: now + TRASH_RETENTION_MS,
  });
  assert.equal(daysUntilPurge(freshTrash.purgeAt, now), TRASH_RETENTION_DAYS);
  assert.equal(isExpiredTrashItem(freshTrash, now), false);

  const expiredTrash = makeItem({
    trashedAt: now - TRASH_RETENTION_MS - 1000,
    purgeAt: now - 1000,
  });
  assert.equal(daysUntilPurge(expiredTrash.purgeAt, now), 0);
  assert.equal(isExpiredTrashItem(expiredTrash, now), true);
});

test('filterMediaItems and groupItemsByMonthYear work together', () => {
  const items = [
    makeItem({ id: '1', filename: 'Kyoto.jpg', year: 2026, month: 11, capturedAt: Date.UTC(2026, 10, 20), favorite: true, albums: ['Japan'], aiTags: ['lantern'] }),
    makeItem({ id: '2', filename: 'Clip.mp4', mediaKind: 'video', year: 2026, month: 10, capturedAt: Date.UTC(2026, 9, 5), albums: ['Travel'] }),
    makeItem({ id: '3', filename: 'Deleted.jpg', trashedAt: Date.now(), purgeAt: Date.now() + TRASH_RETENTION_MS }),
  ];

  const active = filterMediaItems(items, { kind: 'all', trashed: false });
  assert.equal(active.length, 2);

  const favs = filterMediaItems(items, { kind: 'favorites', trashed: false });
  assert.equal(favs.length, 1);
  assert.equal(favs[0].id, '1');

  const searchHit = filterMediaItems(items, { search: 'lantern', trashed: false });
  assert.equal(searchHit.length, 1);
  assert.equal(searchHit[0].filename, 'Kyoto.jpg');

  const grouped = groupItemsByMonthYear(active);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].label, 'November 2026');
  assert.equal(grouped[1].label, 'October 2026');
});
