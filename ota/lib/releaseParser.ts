import crypto from 'crypto';

export interface GitHubAsset {
  id: number;
  name: string;
  size: number;
  url: string;
  browser_download_url?: string;
}

export interface GitHubRelease {
  id: number;
  tag_name: string;
  name?: string;
  body?: string;
  draft: boolean;
  prerelease: boolean;
  published_at?: string;
  assets: GitHubAsset[];
}

export interface ReleaseMetaJson {
  versionCode?: number;
  versionName?: string;
  sha256?: string;
  sizeBytes?: number;
  commitSha?: string;
  releaseNotes?: string;
}

export interface OtaLatestPayload {
  versionCode: number;
  versionName: string;
  sha256: string;
  sizeBytes: number;
  apkName: string;
  assetId: number;
  tagName: string;
  releaseNotes: string;
  publishedAt: string;
  commitSha: string;
  downloadUrl: string;
}

export function getGitHubConfig() {
  return {
    owner: (process.env.GITHUB_OWNER || 'xmanya26911-bit').trim(),
    repo: (process.env.GITHUB_REPO || 'MAXXENDATA').trim(),
    token: (process.env.GITHUB_TOKEN || '').trim(),
    otaAccessKey: (process.env.OTA_ACCESS_KEY || '').trim(),
  };
}

export function buildGitHubHeaders(token: string, accept = 'application/vnd.github+json'): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': 'MAXXENDATA-OTA-Vercel',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export function verifyOtaAccessKey(
  configuredKey: string,
  authHeader?: string | string[],
  headerKey?: string | string[],
  queryKey?: string | string[]
): boolean {
  const expected = configuredKey.trim();
  if (!expected) return true;

  const bearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const xKey = typeof headerKey === 'string' ? headerKey.trim() : '';
  const qKey = typeof queryKey === 'string' ? queryKey.trim() : '';
  const candidate = bearer || xKey || qKey;
  if (!candidate) return false;

  const a = new Uint8Array(crypto.createHash('sha256').update(candidate, 'utf8').digest());
  const b = new Uint8Array(crypto.createHash('sha256').update(expected, 'utf8').digest());
  return crypto.timingSafeEqual(a, b);
}

/**
 * Fallback parser if release-meta.json is absent: extracts versionCode/sha256 from tag/body.
 */
export function parseVersionCodeFromTagOrBody(tagName: string, body = ''): number {
  const codeMatch = /versionCode[:=\s]+(\d+)/i.exec(body);
  if (codeMatch) return Number(codeMatch[1]);

  const semverParts = tagName.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10));
  if (semverParts.length === 3 && semverParts.every((n) => Number.isFinite(n) && n >= 0)) {
    return semverParts[0] * 10000 + semverParts[1] * 100 + semverParts[2];
  }
  return 1;
}

export function parseSha256FromBody(body = ''): string {
  const m = /sha256[:=\s]+([0-9a-f]{64})/i.exec(body);
  return m ? m[1].toLowerCase() : '';
}

export function pickLatestApkRelease(releases: GitHubRelease[]): GitHubRelease | null {
  for (const rel of releases) {
    if (rel.draft) continue;
    if (rel.assets?.some((a) => a.name.toLowerCase().endsWith('.apk'))) {
      return rel;
    }
  }
  return null;
}

export function buildOtaLatestPayload(
  release: GitHubRelease,
  meta: ReleaseMetaJson | null,
  originUrl: string,
  queryKey?: string
): OtaLatestPayload {
  const apkAsset = release.assets.find((a) => a.name.toLowerCase().endsWith('.apk'));
  if (!apkAsset) {
    throw new Error(`Release ${release.tag_name} does not contain an .apk asset.`);
  }

  const versionCode =
    typeof meta?.versionCode === 'number' && meta.versionCode > 0
      ? meta.versionCode
      : parseVersionCodeFromTagOrBody(release.tag_name, release.body);

  const versionName = (meta?.versionName || release.tag_name.replace(/^v/i, '') || '1.0').trim();
  const sha256 = (meta?.sha256 || parseSha256FromBody(release.body)).toLowerCase();
  const keyParam = queryKey ? `&key=${encodeURIComponent(queryKey)}` : '';

  return {
    versionCode,
    versionName,
    sha256,
    sizeBytes: meta?.sizeBytes || apkAsset.size,
    apkName: apkAsset.name,
    assetId: apkAsset.id,
    tagName: release.tag_name,
    releaseNotes: (meta?.releaseNotes || release.body || '').trim(),
    publishedAt: release.published_at || new Date().toISOString(),
    commitSha: meta?.commitSha || '',
    downloadUrl: `${originUrl.replace(/\/+$/, '')}/api/download?assetId=${apkAsset.id}${keyParam}`,
  };
}
