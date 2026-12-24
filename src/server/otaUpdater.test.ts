import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWindowsSelfReplaceScript,
  DEFAULT_PC_OTA_SERVER_URL,
  isNewerPcRelease,
  normalizeOtaBaseUrl,
  resolveOtaConfigFromVault,
  sanitizeOtaFeedOrigin,
} from './otaUpdater';

test('normalizeOtaBaseUrl defaults cleanly and enforces https scheme', () => {
  assert.equal(normalizeOtaBaseUrl(''), DEFAULT_PC_OTA_SERVER_URL);
  assert.equal(normalizeOtaBaseUrl('  https://maxxendata-ota.vercel.app/// '), 'https://maxxendata-ota.vercel.app');
  assert.equal(normalizeOtaBaseUrl('maxxendata-ota.vercel.app'), 'https://maxxendata-ota.vercel.app');
  assert.equal(sanitizeOtaFeedOrigin('http://localhost:3000'), 'http://localhost:3000');
});

test('isNewerPcRelease compares monotonic versionCode safely', () => {
  assert.equal(isNewerPcRelease(105, 100), true);
  assert.equal(isNewerPcRelease(100, 100), false);
  assert.equal(isNewerPcRelease(99, 100), false);
  assert.equal(isNewerPcRelease(Number.NaN, 100), false);
});

test('buildWindowsSelfReplaceScript waits for pid, swaps target exe, and relaunches cleanly', () => {
  const script = buildWindowsSelfReplaceScript(
    'D:\\MAXXENDATA\\tmp\\ota\\MAXXENDATA-update-105.exe',
    'D:\\Downloads\\MAXXENDATA.exe',
    4242
  );
  assert.ok(script.includes('PID eq 4242'));
  assert.ok(script.includes('MAXXENDATA-update-105.exe'));
  assert.ok(script.includes('copy /Y "%SRC%" "%DST%"'));
  assert.ok(script.includes('start "" "%DST%"'));
});

test('resolveOtaConfigFromVault disables Windows auto-check in cloud/Render mode', () => {
  const prev = process.env.MAXXENDATA_CLOUD_MODE;
  try {
    process.env.MAXXENDATA_CLOUD_MODE = '1';
    assert.equal(resolveOtaConfigFromVault({ autoCheckUpdates: true }).autoCheckUpdates, false);
    process.env.MAXXENDATA_CLOUD_MODE = '0';
    assert.equal(resolveOtaConfigFromVault({ autoCheckUpdates: true }).autoCheckUpdates, true);
    assert.equal(resolveOtaConfigFromVault({ autoCheckUpdates: false }).autoCheckUpdates, false);
  } finally {
    if (prev === undefined) delete process.env.MAXXENDATA_CLOUD_MODE;
    else process.env.MAXXENDATA_CLOUD_MODE = prev;
  }
});
