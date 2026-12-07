import fs from 'fs';
import path from 'path';
import type { EnvironmentMode } from '../types/vault';

export interface ResolvedVaultPath {
  rootDir: string;
  environment: EnvironmentMode;
}

/**
 * Resolves VAULT_ROOT_DIR strictly honoring Windows D:\ drive policy:
 * 1. process.env.VAULT_ROOT_DIR if explicitly set (never C:\ on Windows)
 * 2. On Windows (win32) with D:\ present -> D:\MAXXENDATA (never C:\)
 * 3. On Linux/macOS cloud sandbox -> ./preview_vault_sandbox
 */
export function resolveVaultRootDir(
  envVaultRootDir: string | undefined,
  platform: NodeJS.Platform,
  hasDDrive: boolean,
  cwd: string
): ResolvedVaultPath {
  const trimmedEnv = envVaultRootDir?.trim();
  if (trimmedEnv) {
    if (platform === 'win32' && /^[cC]:[/\\]/.test(trimmedEnv)) {
      throw new Error('VAULT_ROOT_DIR cannot point to C:\\ on Windows. Use D:\\MAXXENDATA.');
    }
    const isWinD = /^[dD]:[/\\]MAXXENDATA/i.test(trimmedEnv);
    return {
      rootDir: path.resolve(trimmedEnv),
      environment: isWinD ? 'windows-d' : 'custom',
    };
  }

  if (platform === 'win32') {
    if (hasDDrive) {
      return {
        rootDir: 'D:\\MAXXENDATA',
        environment: 'windows-d',
      };
    }
    throw new Error(
      'D:\\ drive not found on Windows. MAXXENDATA PC Vault refuses to store data on C:\\. Mount D:\\ or set VAULT_ROOT_DIR to a non-C:\\ drive.'
    );
  }

  return {
    rootDir: path.resolve(cwd, 'preview_vault_sandbox'),
    environment: 'cloud-sandbox',
  };
}

export function getRuntimeVaultRoot(): ResolvedVaultPath {
  const hasDDrive = process.platform === 'win32' ? fs.existsSync('D:\\') : false;
  return resolveVaultRootDir(
    process.env.VAULT_ROOT_DIR,
    process.platform,
    hasDDrive,
    process.cwd()
  );
}

export function ensureVaultDirectories(rootDir: string): {
  blobsDir: string;
  thumbsDir: string;
  dbDir: string;
  tmpDir: string;
} {
  const blobsDir = path.join(rootDir, 'blobs');
  const thumbsDir = path.join(rootDir, 'thumbs');
  const dbDir = path.join(rootDir, 'db');
  const tmpDir = path.join(rootDir, 'tmp');

  fs.mkdirSync(blobsDir, { recursive: true });
  fs.mkdirSync(thumbsDir, { recursive: true });
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  return { blobsDir, thumbsDir, dbDir, tmpDir };
}

export function safeResolveInside(baseDir: string, relativePath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relativePath);
  const normalizedBase =
    process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
  const normalizedTarget =
    process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;

  if (!normalizedTarget.startsWith(normalizedBase + path.sep)) {
    throw new Error(`Path traversal blocked for: ${relativePath}`);
  }
  return resolvedTarget;
}

export function sanitizeIdentifier(id: string, label = 'identifier'): string {
  const trimmed = String(id ?? '').trim();
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(trimmed)) {
    throw new Error(`Invalid ${label}: must be 4-128 alphanumeric/hex/dash characters.`);
  }
  return trimmed;
}

export function getDiskSpace(rootDir: string): { freeBytes: number; totalBytes: number } {
  try {
    const stats = fs.statfsSync(rootDir);
    const bsize = Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * bsize;
    const totalBytes = Number(stats.blocks) * bsize;
    return { freeBytes, totalBytes };
  } catch {
    return { freeBytes: 0, totalBytes: 0 };
  }
}

/**
 * Resolves static/bundled assets (dist/, assets/audio/, src/assets/) reliably across
 * dev `tsx server.ts`, `dist-server/server.cjs`, and packaged Electron `.exe`.
 */
export function resolveAppAssetPath(...segments: string[]): string {
  const candidates = [
    process.env.MAXXENDATA_APP_ROOT?.trim(),
    (process as unknown as { resourcesPath?: string }).resourcesPath,
    process.cwd(),
    path.resolve(__dirname, '..', '..'),
    path.resolve(__dirname, '..'),
    __dirname,
  ].filter((x): x is string => Boolean(x));

  for (const base of candidates) {
    const candidate = path.resolve(base, ...segments);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.resolve(process.env.MAXXENDATA_APP_ROOT?.trim() || process.cwd(), ...segments);
}
