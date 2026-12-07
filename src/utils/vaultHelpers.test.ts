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
  mergeLedgerItems,
} from './vaultHelpers';
import { assignBurstGroups, parseTimestampFromFilename } from './mediaMetadata';
import { MUSIC_TRACKS, buildDeterministicEdl, buildMemoryClusters } from './memories';
import { resolveOfflinePlaceName } from './offlinePlaces';
import { extractJsonFromModelText } from '../server/ai';
import type { MediaItem, VaultLedgerItem } from '../types/vault';

function makeItem(overrides: Partial<MediaItem>): MediaItem {
  return {
    uuid: 'uuid-1',
    originalFilename: 'IMG_001.jpg',
    mimeType: 'image/jpeg',
    captureTimestamp: Date.UTC(2026, 10, 15),
    importedAt: Date.UTC(2026, 10, 15),
    originalSizeBytes: 1024,
    encryptedSizeBytes: 1056,
    thumbSizeBytes: 512,
    dedupId: 'a'.repeat(64),
    blobSha256: 'b'.repeat(64),
    isVideo: false,
    durationMs: 0,
    width: 1920,
    height: 1080,
    pcSynced: true,
    hfSynced: false,
    phoneSynced: true,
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

test('filterMediaItems and groupItemsByMonthYear work with VaultLedgerItem fields', () => {
  const items = [
    makeItem({
      dedupId: '1'.repeat(64),
      originalFilename: 'Kyoto.jpg',
      captureTimestamp: Date.UTC(2026, 10, 20),
      favorite: true,
      albums: ['Japan'],
      aiTags: ['lantern'],
    }),
    makeItem({
      dedupId: '2'.repeat(64),
      originalFilename: 'Clip.mp4',
      isVideo: true,
      captureTimestamp: Date.UTC(2026, 9, 5),
      albums: ['Travel'],
    }),
    makeItem({
      dedupId: '3'.repeat(64),
      originalFilename: 'Deleted.jpg',
      trashedAt: Date.now(),
      purgeAt: Date.now() + TRASH_RETENTION_MS,
    }),
  ];

  assert.equal(filterMediaItems(items, { kind: 'all', trashed: false }).length, 2);
  assert.equal(filterMediaItems(items, { kind: 'favorites', trashed: false }).length, 1);
  assert.equal(filterMediaItems(items, { search: 'lantern', trashed: false })[0].originalFilename, 'Kyoto.jpg');

  const grouped = groupItemsByMonthYear(filterMediaItems(items, { kind: 'all', trashed: false }));
  assert.equal(grouped[0].label, 'November 2026');
  assert.equal(grouped[1].label, 'October 2026');
});

test('mergeLedgerItems preserves pcSynced and hfSynced true flags across Android and PC', () => {
  const dedupA = 'a'.repeat(64);
  const dedupB = 'b'.repeat(64);

  const local: MediaItem[] = [
    makeItem({ dedupId: dedupA, pcSynced: true, hfSynced: false, favorite: true }),
  ];

  const remote: VaultLedgerItem[] = [
    {
      uuid: 'u1',
      originalFilename: 'IMG_001.jpg',
      mimeType: 'image/jpeg',
      captureTimestamp: Date.UTC(2026, 10, 15),
      importedAt: Date.UTC(2026, 10, 15),
      originalSizeBytes: 1024,
      encryptedSizeBytes: 1056,
      thumbSizeBytes: 512,
      dedupId: dedupA,
      blobSha256: 'x'.repeat(64),
      isVideo: false,
      durationMs: 0,
      width: 1920,
      height: 1080,
      pcSynced: false,
      hfSynced: true,
    },
    {
      uuid: 'u2',
      originalFilename: 'ANDROID_ONLY.jpg',
      mimeType: 'image/jpeg',
      captureTimestamp: Date.UTC(2026, 11, 1),
      importedAt: Date.UTC(2026, 11, 1),
      originalSizeBytes: 2048,
      encryptedSizeBytes: 2080,
      thumbSizeBytes: 600,
      dedupId: dedupB,
      blobSha256: 'y'.repeat(64),
      isVideo: false,
      durationMs: 0,
      width: 1920,
      height: 1080,
      pcSynced: false,
      hfSynced: true,
    },
  ];

  const merged = mergeLedgerItems(local, remote, (id) => id === dedupA);
  assert.equal(merged.length, 2);

  const itemA = merged.find((i) => i.dedupId === dedupA)!;
  assert.equal(itemA.pcSynced, true);
  assert.equal(itemA.hfSynced, true);
  assert.equal(itemA.favorite, true);

  const itemB = merged.find((i) => i.dedupId === dedupB)!;
  assert.equal(itemB.pcSynced, false);
  assert.equal(itemB.hfSynced, true);
  assert.equal(itemB.integrityStatus, 'missing');
});

test('offline places, filename dates, burst clustering, memories & EDL beat-snapping work together', () => {
  assert.equal(resolveOfflinePlaceName(15.2993, 74.124), 'Goa, India');
  assert.equal(resolveOfflinePlaceName(32.2432, 77.1892), 'Manali, India');

  const ts = parseTimestampFromFilename('IMG_20251014_183045.jpg');
  assert.ok(ts && new Date(ts).getFullYear() === 2025 && new Date(ts).getMonth() === 9);

  const baseTs = Date.UTC(2026, 8, 10, 17, 0, 0);
  const items = assignBurstGroups([
    makeItem({
      dedupId: 'a1'.repeat(32),
      captureTimestamp: baseTs,
      placeName: 'Goa, India',
      aiTags: ['beach', 'sunset'],
      is3DCapable: true,
      aestheticScore: 0.9,
    }),
    makeItem({
      dedupId: 'a2'.repeat(32),
      captureTimestamp: baseTs + 800,
      placeName: 'Goa, India',
      aiTags: ['beach', 'waves'],
      is3DCapable: true,
      aestheticScore: 0.85,
    }),
    makeItem({
      dedupId: 'a3'.repeat(32),
      captureTimestamp: baseTs + 1500,
      placeName: 'Goa, India',
      aiTags: ['beach', 'friends'],
      aestheticScore: 0.8,
    }),
  ]);

  assert.ok(items.every((i) => i.burstGroupId && i.burstGroupId.startsWith('burst_')));

  const clusters = buildMemoryClusters(items, Date.UTC(2026, 11, 7));
  assert.ok(clusters.some((c) => c.kind === 'trip' && c.title.includes('Goa')));
  assert.ok(clusters.some((c) => c.kind === 'burst'));
  assert.ok(clusters.some((c) => c.kind === 'cinematic_3d'));
  assert.ok(Object.keys(MUSIC_TRACKS).includes('song_sunflower'));
  assert.ok(Object.keys(MUSIC_TRACKS).includes('song_warm_memories'));

  const edl = buildDeterministicEdl(items, { title: 'Goa Cut' });
  assert.equal(edl.clips.length, 3);
  assert.ok(edl.totalDurationMs > 3000);
});

test('extractJsonFromModelText handles Markdown code fences around Nemotron JSON', () => {
  const raw = '```json\n{"category":"Bike","caption":"Night ride","tags":["bike","night"]}\n```';
  const parsed = JSON.parse(extractJsonFromModelText(raw)) as { category: string; tags: string[] };
  assert.equal(parsed.category, 'Bike');
  assert.deepEqual(parsed.tags, ['bike', 'night']);
});
