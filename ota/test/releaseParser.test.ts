import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOtaLatestPayload,
  pickLatestApkRelease,
  verifyOtaAccessKey,
  type GitHubRelease,
} from '../lib/releaseParser.ts';

test('pickLatestApkRelease skips drafts and picks newest release with .apk asset', () => {
  const releases: GitHubRelease[] = [
    {
      id: 1,
      tag_name: 'v1.0.5',
      draft: true,
      prerelease: false,
      assets: [{ id: 10, name: 'MAXXENDATA-v1.0.5.apk', size: 1000, url: 'https://api.github.com/a/10' }],
    },
    {
      id: 2,
      tag_name: 'v1.0.4',
      draft: false,
      prerelease: false,
      assets: [{ id: 20, name: 'notes.txt', size: 50, url: 'https://api.github.com/a/20' }],
    },
    {
      id: 3,
      tag_name: 'v1.0.3',
      draft: false,
      prerelease: false,
      published_at: '2026-12-03T10:00:00Z',
      assets: [{ id: 30, name: 'MAXXENDATA-v1.0.3.apk', size: 53000000, url: 'https://api.github.com/a/30' }],
    },
  ];

  const picked = pickLatestApkRelease(releases);
  assert.equal(picked?.id, 3);

  const payload = buildOtaLatestPayload(
    picked!,
    {
      versionCode: 103,
      versionName: '1.0.3',
      sha256: 'a'.repeat(64),
      sizeBytes: 53000000,
      commitSha: 'deadbeef',
      releaseNotes: 'Auto build',
    },
    'https://maxxendata-ota.vercel.app'
  );

  assert.equal(payload.versionCode, 103);
  assert.equal(payload.sha256, 'a'.repeat(64));
  assert.equal(payload.downloadUrl, 'https://maxxendata-ota.vercel.app/api/download?assetId=30');
});

test('verifyOtaAccessKey checks bearer, header, and query consistently', () => {
  assert.equal(verifyOtaAccessKey('', undefined, undefined, undefined), true);
  assert.equal(verifyOtaAccessKey('secret-123', 'Bearer secret-123', undefined, undefined), true);
  assert.equal(verifyOtaAccessKey('secret-123', undefined, 'secret-123', undefined), true);
  assert.equal(verifyOtaAccessKey('secret-123', undefined, undefined, 'secret-123'), true);
  assert.equal(verifyOtaAccessKey('secret-123', 'Bearer wrong', undefined, undefined), false);
  assert.equal(verifyOtaAccessKey('secret-123', undefined, undefined, undefined), false);
});
