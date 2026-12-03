import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  buildGitHubHeaders,
  getGitHubConfig,
  pickLatestApkRelease,
  verifyOtaAccessKey,
  type GitHubRelease,
} from '../lib/releaseParser.js';

/**
 * Resolves a private GitHub Release APK asset into a short-lived signed S3 redirect URL.
 * Redirecting avoids Vercel's 4.5 MB serverless body payload limit for ~50 MB APKs
 * while keeping GITHUB_TOKEN strictly server-side.
 */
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

  try {
    let assetId = typeof req.query.assetId === 'string' ? req.query.assetId.trim() : '';

    if (!assetId) {
      const releasesUrl = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/releases?per_page=10`;
      const ghResp = await fetch(releasesUrl, {
        headers: buildGitHubHeaders(cfg.token),
      });
      if (!ghResp.ok) {
        res.status(502).json({ error: `GitHub lookup failed (${ghResp.status})` });
        return;
      }
      const releases = (await ghResp.json()) as GitHubRelease[];
      const release = pickLatestApkRelease(releases);
      const apkAsset = release?.assets.find((a) => a.name.toLowerCase().endsWith('.apk'));
      if (!apkAsset) {
        res.status(404).json({ error: 'No APK asset found in releases.' });
        return;
      }
      assetId = String(apkAsset.id);
    }

    if (!/^\d+$/.test(assetId)) {
      res.status(400).json({ error: 'Invalid numeric assetId.' });
      return;
    }

    const assetApiUrl = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/releases/assets/${assetId}`;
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

    if (!assetResp.ok) {
      const txt = await assetResp.text();
      res.status(assetResp.status === 404 ? 404 : 502).json({
        error: `Failed to resolve GitHub APK asset (${assetResp.status}).`,
        detail: txt.slice(0, 200),
      });
      return;
    }

    res.status(502).json({ error: 'Expected signed redirect from GitHub Release asset API.' });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Download redirect failed.',
    });
  }
}
