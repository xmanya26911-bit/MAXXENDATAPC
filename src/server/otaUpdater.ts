import { spawn } from 'child_process';
import crypto from 'crypto';
import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { OtaReleaseInfo, PcBuildMeta, PcOtaStatusResponse, VaultConfig } from '../types/vault';
import { resolveAppAssetPath } from './paths';

export const DEFAULT_PC_OTA_SERVER_URL = 'https://maxxendata-edge.maxxen-brain.workers.dev';
export const DEFAULT_PC_VERSION_CODE = 100;
export const DEFAULT_PC_VERSION_NAME = '1.0.0';

export function normalizeOtaBaseUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_PC_OTA_SERVER_URL;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function isNewerPcRelease(remoteVersionCode: number, currentVersionCode: number): boolean {
  return Number.isFinite(remoteVersionCode) && remoteVersionCode > currentVersionCode;
}

export function loadCurrentPcBuildMeta(): PcBuildMeta {
  let versionCode = DEFAULT_PC_VERSION_CODE;
  let versionName = DEFAULT_PC_VERSION_NAME;

  const envCode = Number(process.env.APP_VERSION_CODE);
  const envName = process.env.APP_VERSION_NAME?.trim();
  if (Number.isFinite(envCode) && envCode > 0) {
    versionCode = envCode;
  }
  if (envName) {
    versionName = envName;
  }

  const metaCandidates = [
    resolveAppAssetPath('dist-server', 'build-meta.json'),
    resolveAppAssetPath('build-meta.json'),
  ];

  for (const candidate of metaCandidates) {
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
          versionCode?: number;
          versionName?: string;
        };
        if (typeof parsed.versionCode === 'number' && parsed.versionCode > 0) {
          versionCode = parsed.versionCode;
        }
        if (typeof parsed.versionName === 'string' && parsed.versionName.trim()) {
          versionName = parsed.versionName.trim();
        }
        break;
      } catch {
        // fallback to package.json
      }
    }
  }

  if (versionCode === DEFAULT_PC_VERSION_CODE) {
    const pkgPath = resolveAppAssetPath('package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
          version?: string;
          maxxendataVersionCode?: number;
        };
        if (typeof pkg.maxxendataVersionCode === 'number' && pkg.maxxendataVersionCode > 0) {
          versionCode = pkg.maxxendataVersionCode;
        }
        if (typeof pkg.version === 'string' && pkg.version.trim() && pkg.version !== '0.0.0') {
          versionName = pkg.version.trim();
        }
      } catch {
        // ignore
      }
    }
  }

  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE?.trim() || '';
  const explicitExe = process.env.MAXXENDATA_EXE_PATH?.trim() || '';
  const isPackagedExe =
    process.env.MAXXENDATA_IS_PACKAGED === '1' ||
    Boolean(portableExe) ||
    Boolean(explicitExe);

  const executablePath = portableExe || explicitExe || (isPackagedExe ? process.execPath : '');

  return {
    versionCode,
    versionName,
    isPackagedExe,
    executablePath,
  };
}

export function resolveOtaConfigFromVault(config?: Partial<VaultConfig> | null): {
  otaServerUrl: string;
  otaAccessKey: string;
  autoCheckUpdates: boolean;
} {
  const isCloudMode = process.env.MAXXENDATA_CLOUD_MODE === '1';
  return {
    otaServerUrl: normalizeOtaBaseUrl(config?.otaServerUrl || DEFAULT_PC_OTA_SERVER_URL),
    otaAccessKey: (config?.otaAccessKey || '').trim(),
    autoCheckUpdates: isCloudMode ? false : config?.autoCheckUpdates !== false,
  };
}

export function sanitizeOtaFeedOrigin(rawUrl: string): string {
  const base = normalizeOtaBaseUrl(rawUrl);
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('OTA URL must use http or https.');
    }
    return base;
  } catch {
    throw new Error('Invalid Vercel OTA server URL.');
  }
}

export function buildWindowsSelfReplaceScript(
  downloadedExePath: string,
  targetExePath: string,
  waitPid: number
): string {
  const src = path.resolve(downloadedExePath).replace(/"/g, '');
  const dst = path.resolve(targetExePath).replace(/"/g, '');
  const safePid = Math.max(0, Math.floor(Number(waitPid) || 0));

  return [
    '@echo off',
    'setlocal enabledelayedexpansion',
    `set "SRC=${src}"`,
    `set "DST=${dst}"`,
    `set /a TRIES=0`,
    ':waitloop',
    `if ${safePid} LEQ 0 goto copyexe`,
    `tasklist /FI "PID eq ${safePid}" 2>nul | find "${safePid}" >nul`,
    'if errorlevel 1 goto copyexe',
    'set /a TRIES+=1',
    'if !TRIES! GEQ 45 goto copyexe',
    'ping -n 1 127.0.0.1 >nul',
    'powershell -NoProfile -Command "Start-Sleep -Milliseconds 350" >nul 2>&1',
    'goto waitloop',
    ':copyexe',
    'set /a COPYTRIES=0',
    ':copyloop',
    'copy /Y "%SRC%" "%DST%" >nul 2>&1',
    'if not errorlevel 1 goto launch',
    'set /a COPYTRIES+=1',
    'if !COPYTRIES! GEQ 30 goto cleanup',
    'powershell -NoProfile -Command "Start-Sleep -Milliseconds 500" >nul 2>&1',
    'goto copyloop',
    ':launch',
    'del /F /Q "%SRC%" >nul 2>&1',
    'start "" "%DST%"',
    ':cleanup',
    '(goto) 2>nul & del "%~f0"',
    '',
  ].join('\r\n');
}

export class PcOtaUpdaterManager {
  private checking = false;
  private downloading = false;
  private downloadProgress = 0;
  private phase: PcOtaStatusResponse['phase'] = 'idle';
  private availableRelease: OtaReleaseInfo | null = null;
  private lastCheckedAt: number | null = null;
  private downloadedFilePath: string | null = null;
  private error: string | null = null;

  public getStatus(config?: Partial<VaultConfig> | null): PcOtaStatusResponse {
    const otaCfg = resolveOtaConfigFromVault(config);
    return {
      current: loadCurrentPcBuildMeta(),
      otaServerUrl: otaCfg.otaServerUrl,
      hasOtaAccessKey: Boolean(otaCfg.otaAccessKey),
      autoCheckUpdates: otaCfg.autoCheckUpdates,
      checking: this.checking,
      downloading: this.downloading,
      downloadProgress: this.downloadProgress,
      phase: this.phase,
      availableRelease: this.availableRelease,
      lastCheckedAt: this.lastCheckedAt,
      downloadedFilePath: this.downloadedFilePath,
      error: this.error,
    };
  }

  public async checkForUpdate(config?: Partial<VaultConfig> | null): Promise<{
    updateAvailable: boolean;
    status: PcOtaStatusResponse;
  }> {
    if (this.checking) {
      return {
        updateAvailable: Boolean(this.availableRelease),
        status: this.getStatus(config),
      };
    }

    const otaCfg = resolveOtaConfigFromVault(config);
    const current = loadCurrentPcBuildMeta();
    const base = sanitizeOtaFeedOrigin(otaCfg.otaServerUrl);

    this.checking = true;
    this.phase = 'checking';
    this.error = null;

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': `MAXXENDATA-PC/${current.versionName}`,
      };
      if (otaCfg.otaAccessKey) {
        headers.Authorization = `Bearer ${otaCfg.otaAccessKey}`;
      }

      const resp = await fetch(`${base}/api/latest?platform=pc`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(15_000),
      });

      const text = await resp.text();
      const parsed = (text ? JSON.parse(text) : {}) as Partial<OtaReleaseInfo> & { error?: string };
      if (!resp.ok) {
        throw new Error(parsed.error || `OTA check failed (HTTP ${resp.status})`);
      }

      if (typeof parsed.versionCode !== 'number' || !parsed.downloadUrl) {
        throw new Error('Invalid PC OTA JSON response from Vercel server.');
      }

      this.lastCheckedAt = Date.now();
      const release = parsed as OtaReleaseInfo;
      if (isNewerPcRelease(release.versionCode, current.versionCode)) {
        this.availableRelease = release;
        this.phase = 'idle';
        return { updateAvailable: true, status: this.getStatus(config) };
      }

      this.availableRelease = null;
      this.phase = 'idle';
      return { updateAvailable: false, status: this.getStatus(config) };
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'OTA check failed.';
      this.phase = 'error';
      throw err;
    } finally {
      this.checking = false;
    }
  }

  public async downloadAndInstall(
    config: Partial<VaultConfig> | null | undefined,
    tmpDir: string,
    onRequestAppShutdown?: () => void
  ): Promise<PcOtaStatusResponse> {
    if (this.downloading) {
      return this.getStatus(config);
    }

    const otaCfg = resolveOtaConfigFromVault(config);
    const current = loadCurrentPcBuildMeta();
    let release = this.availableRelease;

    if (!release) {
      const checkRes = await this.checkForUpdate(config);
      release = checkRes.status.availableRelease;
    }

    if (!release) {
      throw new Error(`MAXXENDATA v${current.versionName} (${current.versionCode}) is already up to date.`);
    }

    // Re-resolve authoritative download URL under configured Vercel origin so redirect stays pinned
    const baseOrigin = sanitizeOtaFeedOrigin(otaCfg.otaServerUrl);
    const targetDownloadUrl = new URL(release.downloadUrl, baseOrigin).toString();

    this.downloading = true;
    this.downloadProgress = 0;
    this.phase = 'downloading';
    this.error = null;
    this.downloadedFilePath = null;

    const otaDir = path.join(tmpDir, 'ota');
    fs.mkdirSync(otaDir, { recursive: true });
    for (const existing of fs.readdirSync(otaDir)) {
      const full = path.join(otaDir, existing);
      try {
        if (fs.statSync(full).isFile()) fs.unlinkSync(full);
      } catch {
        // ignore locked leftovers
      }
    }

    const safeFileName = `MAXXENDATA-update-${release.versionCode}.exe`;
    const partPath = path.join(otaDir, `${safeFileName}.part`);
    const stagedExePath = path.join(otaDir, safeFileName);

    try {
      const headers: Record<string, string> = {
        'User-Agent': `MAXXENDATA-PC/${current.versionName}`,
      };
      // Only attach OTA access key when downloading from the configured feed origin itself
      if (otaCfg.otaAccessKey && new URL(targetDownloadUrl).origin === new URL(baseOrigin).origin) {
        headers.Authorization = `Bearer ${otaCfg.otaAccessKey}`;
      }

      const resp = await fetch(targetDownloadUrl, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(180_000),
      });

      if (!resp.ok || !resp.body) {
        throw new Error(`EXE download failed (HTTP ${resp.status}).`);
      }

      const expectedTotal = Number(resp.headers.get('content-length') || release.sizeBytes || 0);
      const hash = crypto.createHash('sha256');
      const ws = fs.createWriteStream(partPath, { highWaterMark: 1024 * 1024 });
      let received = 0;

      try {
        const reader = resp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const buf = Buffer.from(value);
            hash.update(buf);
            if (!ws.write(buf)) {
              await once(ws, 'drain');
            }
            received += buf.byteLength;
            if (expectedTotal > 0) {
              this.downloadProgress = Math.min(98, Math.max(1, Math.round((received * 100) / expectedTotal)));
            }
          }
        }
      } finally {
        await new Promise<void>((resolve) => ws.end(resolve));
      }

      this.phase = 'verifying';
      this.downloadProgress = 99;
      const actualSha = hash.digest('hex').toLowerCase();
      if (release.sha256 && actualSha !== release.sha256.trim().toLowerCase()) {
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {
          // ignore
        }
        throw new Error(
          `EXE SHA-256 verification failed. Expected ${release.sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…`
        );
      }

      if (fs.existsSync(stagedExePath)) fs.unlinkSync(stagedExePath);
      fs.renameSync(partPath, stagedExePath);
      this.downloadProgress = 100;
      this.downloadedFilePath = stagedExePath;

      if (
        process.platform === 'win32' &&
        current.isPackagedExe &&
        current.executablePath &&
        fs.existsSync(current.executablePath)
      ) {
        this.phase = 'restarting';
        const scriptPath = path.join(os.tmpdir(), `maxxendata-ota-${Date.now()}.cmd`);
        fs.writeFileSync(
          scriptPath,
          buildWindowsSelfReplaceScript(stagedExePath, current.executablePath, process.pid),
          'utf8'
        );

        setTimeout(() => {
          const child = spawn('cmd.exe', ['/c', scriptPath], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          });
          child.unref();
          if (onRequestAppShutdown) {
            onRequestAppShutdown();
          } else {
            process.exit(0);
          }
        }, 450);
      } else {
        this.phase = 'downloaded';
        // In local web server mode (`start-windows.bat`), also copy verified .exe to D:\Downloads if present
        if (process.platform === 'win32' && fs.existsSync('D:\\Downloads')) {
          try {
            const dlDest = path.join('D:\\Downloads', `MAXXENDATA.exe`);
            fs.copyFileSync(stagedExePath, dlDest);
            this.downloadedFilePath = dlDest;
          } catch {
            // keep stagedExePath
          }
        }
      }

      return this.getStatus(config);
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'PC OTA update failed.';
      this.phase = 'error';
      throw err;
    } finally {
      this.downloading = false;
    }
  }
}