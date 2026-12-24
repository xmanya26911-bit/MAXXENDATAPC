import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  buildGitHubHeaders,
  buildOtaLatestPayload,
  getGitHubConfig,
  getRepoCandidatesForPlatform,
  pickLatestReleaseForPlatform,
  resolveOtaPlatform,
  verifyOtaAccessKey,
  type GitHubRelease,
  type ReleaseMetaJson,
} from '../lib/releaseParser.js';

const CF_OTA_BASE_URL = (process.env.CLOUDFLARE_OTA_URL || 'https://maxxendata-edge.maxxen-brain.workers.dev')
  .trim()
  .replace(/\/+$/, '');

async function fetchCloudflareReadyRelease(platform: 'android' | 'pc'): Promise<Record<string, unknown> | null> {
  try {
    const resp = await fetch(`${CF_OTA_BASE_URL}/api/ota/latest?platform=${platform}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'MAXXENDATA-OTA-Vercel-Proxy' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as Record<string, unknown>;
    if (typeof data?.versionCode === 'number' && typeof data?.downloadUrl === 'string' && data.mirrorStatus === 'ready') {
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

function triggerCloudflareSyncInBackground(platform: 'android' | 'pc'): void {
  void fetch(`${CF_OTA_BASE_URL}/api/ota/sync?platform=${platform}`, {
    method: 'POST',
    headers: { 'User-Agent': 'MAXXENDATA-OTA-Vercel-Proxy' },
    signal: AbortSignal.timeout(4_000),
  }).catch(() => undefined);
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const cfg = getGitHubConfig();
  if (
    !verifyOtaAccessKey(
      cfg.otaAccessKey,
      req.headers.authorization,
      req.headers['x-ota-key'],
      req.query.key
    )
  ) {
    res.status(401).json({ error: 'Invalid or missing OTA_ACCESS_KEY.' });
    return;
  }

  const platform = resolveOtaPlatform(req.query.platform);

  // Strict Cloudflare-ready gate: only advertise releases after Cloudflare finishes mirroring them.
  const cfReady = await fetchCloudflareReadyRelease(platform);
  if (cfReady) {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-MXD-OTA-Source', 'cloudflare-kv');
    res.status(200).json(cfReady);
    return;
  }

  // Not yet mirrored on Cloudflare -> kick off sync right now and withhold un-mirrored GitHub release.
  triggerCloudflareSyncInBackground(platform);
  res.setHeader('Cache-Control', 'no-store');
  res.status(404).json({
    error: `Latest ${platform} release is still syncing to Cloudflare CDN. Please try again in a moment.`,
    mirrorStatus: 'syncing',
    cdnProvider: 'cloudflare-kv',
  });
}