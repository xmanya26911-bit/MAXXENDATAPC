import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  buildGitHubHeaders,
  buildOtaLatestPayload,
  getGitHubConfig,
  pickLatestApkRelease,
  verifyOtaAccessKey,
  type GitHubRelease,
  type ReleaseMetaJson,
} from '../lib/releaseParser.js';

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
    const releasesUrl = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/releases?per_page=10`;
    const ghResp = await fetch(releasesUrl, {
      headers: buildGitHubHeaders(cfg.token),
    });

    if (!ghResp.ok) {
      const detail = await ghResp.text();
      res.status(ghResp.status === 404 ? 404 : 502).json({
        error: `GitHub Releases lookup failed (${ghResp.status}). Check GITHUB_OWNER, GITHUB_REPO, and GITHUB_TOKEN.`,
        detail: detail.slice(0, 200),
      });
      return;
    }

    const releases = (await ghResp.json()) as GitHubRelease[];
    const release = pickLatestApkRelease(releases);
    if (!release) {
      res.status(404).json({ error: 'No published APK release found yet.' });
      return;
    }

    let meta: ReleaseMetaJson | null = null;
    const metaAsset = release.assets.find((a) => a.name === 'release-meta.json');
    if (metaAsset) {
      const metaResp = await fetch(metaAsset.url, {
        headers: buildGitHubHeaders(cfg.token, 'application/octet-stream'),
      });
      if (metaResp.ok) {
        meta = (await metaResp.json()) as ReleaseMetaJson;
      }
    }

    const proto = String(req.headers['x-forwarded-proto'] || 'https');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost');
    const originUrl = `${proto}://${host}`;
    const qKey = typeof req.query.key === 'string' ? req.query.key : undefined;

    res.status(200).json(buildOtaLatestPayload(release, meta, originUrl, qKey));
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to resolve latest APK release.',
    });
  }
}
