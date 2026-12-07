import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOtaLatestPayload,
  getRepoCandidatesForPlatform,
  pickLatestApkRelease,
  pickLatestReleaseForPlatform,
  resolveOtaPlatform,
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

  assert.equal(payload.platform, 'android');
  assert.equal(payload.versionCode, 103);
  assert.equal(payload.sha256, 'a'.repeat(64));
  assert.equal(payload.downloadUrl, 'https://maxxendata-ota.vercel.app/api/download?assetId=30');
});

test('pickLatestReleaseForPlatform resolves Windows .exe releases and platform query param', () => {
  const releases: GitHubRelease[] = [
    {
      id: 11,
      tag_name: 'pc-v1.0.4',
      draft: false,
      prerelease: false,
      published_at: '2026-12-07T16:00:00Z',
      assets: [
        { id: 91, name: 'MAXXENDATA-v1.0.4.exe', size: 92000000, url: 'https://api.github.com/a/91' },
        { id: 92, name: 'release-meta-pc.json', size: 320, url: 'https://api.github.com/a/92' },
      ],
    },
  ];

  assert.equal(resolveOtaPlatform('pc'), 'pc');
  assert.equal(resolveOtaPlatform('windows'), 'pc');
  assert.equal(resolveOtaPlatform(undefined), 'android');

  const picked = pickLatestReleaseForPlatform(releases, 'pc');
  assert.equal(picked?.id, 11);

  const payload = buildOtaLatestPayload(
    picked!,
    {
      platform: 'pc',
      versionCode: 104,
      versionName: '1.0.4',
      sha256: 'b'.repeat(64),
      sizeBytes: 92000000,
      commitSha: 'cafebabe',
      releaseNotes: 'Desktop EXE auto-updater',
    },
    'https://maxxendata-ota.vercel.app',
    undefined,
    'pc'
  );

  assert.equal(payload.platform, 'pc');
  assert.equal(payload.exeName, 'MAXXENDATA-v1.0.4.exe');
  assert.equal(
    payload.downloadUrl,
    'https://maxxendata-ota.vercel.app/api/download?assetId=91&platform=pc'
  );
  assert.deepEqual(
    getRepoCandidatesForPlatform({ owner: 'u', repo: 'MAXXENDATA', pcRepo: 'MAXXENDATAPC' }, 'pc'),
    ['MAXXENDATAPC', 'MAXXENDATA']
  );
});

test('verifyOtaAccessKey checks bearer, header, and query consistently', () => {
  assert.equal(verifyOtaAccessKey('', undefined, undefined, undefined), true);
  assert.equal(verifyOtaAccessKey('secret-123', 'Bearer secret-123', undefined, undefined), true);
  assert.equal(verifyOtaAccessKey('secret-123', undefined, 'secret-123', undefined), true);
  assert.equal(verifyOtaAccessKey('secret-123', undefined, undefined, 'secret-123'), true);
  assert.equal(verifyOtaAccessKey('secret-123', 'Bearer wrong', undefined, undefined), false);
  assert.equal(verifyOtaAccessKey('secret-123', undefined, undefined, undefined), false);
});
