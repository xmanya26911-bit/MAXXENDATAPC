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
  const repos = getRepoCandidatesForPlatform(cfg, platform);
  const preferredMetaName = platform === 'pc' ? 'release-meta-pc.json' : 'release-meta.json';

  try {
    let matchedRepo = '';
    let matchedRelease: GitHubRelease | null = null;
    let lastErrorStatus = 404;
    let lastErrorDetail = '';

    for (const repoName of repos) {
      const releasesUrl = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(repoName)}/releases?per_page=15`;
      const ghResp = await fetch(releasesUrl, {
        headers: buildGitHubHeaders(cfg.token),
      });

      if (!ghResp.ok) {
        lastErrorStatus = ghResp.status === 404 ? 404 : 502;
        lastErrorDetail = (await ghResp.text()).slice(0, 200);
        continue;
      }

      const releases = (await ghResp.json()) as GitHubRelease[];
      const release = pickLatestReleaseForPlatform(releases, platform);
      if (release) {
        matchedRepo = repoName;
        matchedRelease = release;
        break;
      }
    }

    if (!matchedRelease) {
      res.status(lastErrorStatus === 502 && !matchedRepo ? 502 : 404).json({
        error:
          platform === 'pc'
            ? 'No published Windows PC .exe release found yet.'
            : 'No published APK release found yet.',
        detail: lastErrorDetail || undefined,
      });
      return;
    }

    let meta: ReleaseMetaJson | null = null;
    const metaAsset =
      matchedRelease.assets.find((a) => a.name === preferredMetaName) ||
      matchedRelease.assets.find((a) => a.name === 'release-meta.json');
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

    res.status(200).json(buildOtaLatestPayload(matchedRelease, meta, originUrl, qKey, platform));
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : `Failed to resolve latest ${platform} release.`,
    });
  }
}
