import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  buildGitHubHeaders,
  getGitHubConfig,
  getRepoCandidatesForPlatform,
  pickLatestReleaseForPlatform,
  resolveOtaPlatform,
  verifyOtaAccessKey,
  type GitHubRelease,
} from '../lib/releaseParser.js';

/**
 * Resolves a private GitHub Release asset (.apk or .exe) into a short-lived signed S3 redirect URL.
 * Redirecting avoids Vercel's 4.5 MB serverless body payload limit while keeping GITHUB_TOKEN strictly server-side.
 */
const CF_OTA_BASE_URL = (process.env.CLOUDFLARE_OTA_URL || 'https://maxxendata-edge.maxxen-brain.workers.dev')
  .trim()
  .replace(/\/+$/, '');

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

  // Prefer Cloudflare KV CDN binary directly for maximum download speed
  try {
    const cfCheck = await fetch(`${CF_OTA_BASE_URL}/api/ota/latest?platform=${platform}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'MAXXENDATA-OTA-Vercel-Proxy' },
      signal: AbortSignal.timeout(4_000),
    });
    if (cfCheck.ok) {
      const data = (await cfCheck.json()) as { downloadUrl?: string; mirrorStatus?: string };
      if (data?.mirrorStatus === 'ready' && typeof data.downloadUrl === 'string' && data.downloadUrl.startsWith(CF_OTA_BASE_URL)) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-MXD-OTA-Source', 'cloudflare-kv');
        res.redirect(302, data.downloadUrl);
        return;
      }
    }
  } catch {
    // fallback to GitHub asset redirect only if Cloudflare check fails unexpectedly
  }

  const repos = getRepoCandidatesForPlatform(cfg, platform);
  const ext = platform === 'pc' ? '.exe' : '.apk';

  try {
    let assetId = typeof req.query.assetId === 'string' ? req.query.assetId.trim() : '';
    let preferredRepo = '';

    if (!assetId) {
      for (const repoName of repos) {
        const releasesUrl = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(repoName)}/releases?per_page=15`;
        const ghResp = await fetch(releasesUrl, {
          headers: buildGitHubHeaders(cfg.token),
        });
        if (!ghResp.ok) continue;
        const releases = (await ghResp.json()) as GitHubRelease[];
        const release = pickLatestReleaseForPlatform(releases, platform);
        const binaryAsset = release?.assets.find((a) => a.name.toLowerCase().endsWith(ext));
        if (binaryAsset) {
          assetId = String(binaryAsset.id);
          preferredRepo = repoName;
          break;
        }
      }
      if (!assetId) {
        res.status(404).json({ error: `No ${ext} asset found in releases.` });
        return;
      }
    }

    if (!/^\d+$/.test(assetId)) {
      res.status(400).json({ error: 'Invalid numeric assetId.' });
      return;
    }

    const searchRepos = preferredRepo
      ? [preferredRepo]
      : Array.from(new Set([...repos, cfg.pcRepo, cfg.repo].filter(Boolean)));

    let lastStatus = 404;
    let lastTxt = '';

    for (const repoName of searchRepos) {
      const assetApiUrl = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(repoName)}/releases/assets/${assetId}`;
      const assetResp = await fetch(assetApiUrl, {
        headers: buildGitHubHeaders(cfg.token, 'application/octet-stream'),
        redirect: 'manual',
      });

      const signedLocation = assetResp.headers.get('location');
      if ((assetResp.status === 301 || assetResp.status === 302) && signedLocation) {
        res.setHeader('Cache-Control', 'no-store');
        res.redirect(302, signedLocation);
        return;
      }

      lastStatus = assetResp.status;
      lastTxt = await assetResp.text();
      if (assetResp.status !== 404) {
        break;
      }
    }

    res.status(lastStatus === 404 ? 404 : 502).json({
      error: `Failed to resolve GitHub ${ext} asset (${lastStatus}).`,
      detail: lastTxt.slice(0, 200),
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Download redirect failed.',
    });
  }
}