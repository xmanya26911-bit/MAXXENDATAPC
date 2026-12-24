import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  KeyMeta,
  MediaItem,
  VaultConfig,
  VaultDatabase,
  VaultHealth,
} from '../types/vault';
import {
  DEFAULT_SALT_HEX,
  PBKDF2_ITERATIONS,
  createKeyVerifierHex,
  deriveMasterKey,
  generateSaltHex,
  normalizeSaltHex,
  verifyMasterKeyHex,
} from './crypto';
import {
  ensureVaultDirectories,
  getDiskSpace,
  getRuntimeVaultRoot,
  safeResolveInside,
  sanitizeIdentifier,
} from './paths';
import { TRASH_RETENTION_MS, isExpiredTrashItem } from '../utils/vaultHelpers';

export const SERVER_VERSION = '2.0.0-mxd1';

const DEFAULT_CONFIG: VaultConfig = {
  autoLockMinutes: 30,
  pcToken: '',
  hfEndpoint: 'https://s3.hf.co',
  hfBucket: '',
  hfPrefix: 'maxxendata',
  hfRegion: 'us-east-1',
  hfAccessKey: '',
  hfSecretKey: '',
  githubOwner: '',
  githubRepo: '',
  githubBranch: 'main',
  githubManifestPath: 'manifest.enc',
  githubPat: '',
  aiEnabled: true,
  aiApiBaseUrl: 'https://api.bluesminds.com/v1',
  aiApiKey: '',
  aiModel: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  otaServerUrl: 'https://maxxendata-ota.vercel.app',
  otaAccessKey: '',
  autoCheckUpdates: true,
  edgeServerUrl: 'https://maxxendata-edge.maxxen-brain.workers.dev',
  edgeToken: '',
  renderBackupUrl: '',
};

export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  );
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function writeBufferAtomic(filePath: string, data: Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  );
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

export class VaultStore {
  public readonly rootDir: string;
  public readonly environment: VaultHealth['environment'];
  public readonly blobsDir: string;
  public readonly thumbsDir: string;
  public readonly dbDir: string;
  public readonly tmpDir: string;
  public readonly vaultJsonPath: string;
  public readonly keyMetaPath: string;

  private masterKey: Buffer | null = null;
  private activeSessions = new Set<string>();
  private lastActivityAt: number = 0;

  // In-memory DB cache + O(1) dedupId index (invalidated on saveDatabase or external mtime/size change)
  private cachedDb: VaultDatabase | null = null;
  private cachedDbMtimeMs: number = -1;
  private cachedDbSize: number = -1;
  private itemByDedup = new Map<string, MediaItem>();
  private onLockHandlers: Array<() => void> = [];
  private onSaveHandlers: Array<() => void> = [];

  public onLock(handler: () => void): void {
    this.onLockHandlers.push(handler);
  }

  public onSave(handler: () => void): void {
    this.onSaveHandlers.push(handler);
  }

  private rebuildItemIndex(db: VaultDatabase): void {
    const next = new Map<string, MediaItem>();
    for (const item of db.items) {
      next.set(item.dedupId.toLowerCase(), item);
    }
    this.itemByDedup = next;
  }

  public getItemByDedupId(dedupId: string): MediaItem | undefined {
    this.getDatabase();
    return this.itemByDedup.get(dedupId.trim().toLowerCase());
  }

  public getDatabaseUpdatedAt(): number {
    return this.getDatabase().updatedAt;
  }

  constructor(customRootDir?: string) {
    if (customRootDir) {
      this.rootDir = path.resolve(customRootDir);
      this.environment = 'custom';
    } else {
      const resolved = getRuntimeVaultRoot();
      this.rootDir = resolved.rootDir;
      this.environment = resolved.environment;
    }

    const dirs = ensureVaultDirectories(this.rootDir);
    this.blobsDir = dirs.blobsDir;
    this.thumbsDir = dirs.thumbsDir;
    this.dbDir = dirs.dbDir;
    this.tmpDir = dirs.tmpDir;
    this.vaultJsonPath = path.join(this.dbDir, 'vault.json');
    this.keyMetaPath = path.join(this.dbDir, 'keymeta.json');

    this.cleanStaleTempDirs();
  }

  public blobPathFor(dedupId: string): string {
    const clean = sanitizeIdentifier(dedupId, 'dedupId');
    return safeResolveInside(this.rootDir, path.join('blobs', `${clean}.mxd`));
  }

  public thumbPathFor(dedupId: string): string {
    const clean = sanitizeIdentifier(dedupId, 'dedupId');
    return safeResolveInside(this.rootDir, path.join('thumbs', `${clean}.thumb.mxd`));
  }

  public tmpDirForUpload(uploadUuid: string): string {
    const clean = sanitizeIdentifier(uploadUuid, 'uploadUuid');
    return safeResolveInside(this.rootDir, path.join('tmp', clean));
  }

  public cleanStaleTempDirs(): void {
    try {
      if (!fs.existsSync(this.tmpDir)) return;
      const now = Date.now();
      for (const entry of fs.readdirSync(this.tmpDir)) {
        const full = path.join(this.tmpDir, entry);
        try {
          const stat = fs.statSync(full);
          if (now - stat.mtimeMs > 12 * 60 * 60 * 1000) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  public isInitialized(): boolean {
    return fs.existsSync(this.keyMetaPath);
  }

  public getKeyMeta(): KeyMeta | null {
    if (!fs.existsSync(this.keyMetaPath)) return null;
    try {
      const raw = fs.readFileSync(this.keyMetaPath, 'utf8');
      return JSON.parse(raw) as KeyMeta;
    } catch {
      return null;
    }
  }

  public getDatabase(): VaultDatabase {
    if (!fs.existsSync(this.vaultJsonPath)) {
      const keyMeta = this.getKeyMeta();
      const initial: VaultDatabase = {
        vaultId: keyMeta?.vaultId ?? crypto.randomUUID(),
        version: 1,
        updatedAt: Date.now(),
        albums: ['Alpine Landscapes', 'Street & Travel', 'Studio Gear'],
        items: [],
        config: { ...DEFAULT_CONFIG, pcToken: crypto.randomBytes(16).toString('hex') },
      };
      writeJsonAtomic(this.vaultJsonPath, initial);
      const stat = fs.statSync(this.vaultJsonPath);
      this.cachedDb = initial;
      this.cachedDbMtimeMs = stat.mtimeMs;
      this.cachedDbSize = stat.size;
      this.rebuildItemIndex(initial);
      return initial;
    }

    // Fast path: reuse parsed DB in RAM if vault.json mtime & size have not changed
    if (this.cachedDb !== null) {
      try {
        const stat = fs.statSync(this.vaultJsonPath);
        if (stat.mtimeMs === this.cachedDbMtimeMs && stat.size === this.cachedDbSize) {
          return this.cachedDb;
        }
      } catch {
        // fall through to re-read
      }
    }

    const raw = fs.readFileSync(this.vaultJsonPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as VaultDatabase;
    parsed.config = {
      ...DEFAULT_CONFIG,
      ...(parsed.config ?? {}),
    };
    parsed.albums = Array.isArray(parsed.albums) ? parsed.albums : [];
    parsed.items = Array.isArray(parsed.items) ? parsed.items : [];
    parsed.deletedDedupIds =
      parsed.deletedDedupIds && typeof parsed.deletedDedupIds === 'object'
        ? parsed.deletedDedupIds
        : {};
    try {
      const stat = fs.statSync(this.vaultJsonPath);
      this.cachedDbMtimeMs = stat.mtimeMs;
      this.cachedDbSize = stat.size;
    } catch {
      this.cachedDbMtimeMs = -1;
      this.cachedDbSize = -1;
    }
    this.cachedDb = parsed;
    this.rebuildItemIndex(parsed);
    return parsed;
  }

  public saveDatabase(db: VaultDatabase, options?: { skipEdgeHook?: boolean }): void {
    db.updatedAt = Date.now();
    if (db.deletedDedupIds) {
      const cutoff = db.updatedAt - 180 * 24 * 60 * 60 * 1000;
      const cleaned: Record<string, number> = {};
      for (const [key, ts] of Object.entries(db.deletedDedupIds)) {
        if (typeof ts === 'number' && ts >= cutoff) {
          cleaned[key.toLowerCase()] = ts;
        }
      }
      db.deletedDedupIds = cleaned;
    }
    writeJsonAtomic(this.vaultJsonPath, db);
    try {
      const stat = fs.statSync(this.vaultJsonPath);
      this.cachedDbMtimeMs = stat.mtimeMs;
      this.cachedDbSize = stat.size;
    } catch {
      this.cachedDbMtimeMs = -1;
      this.cachedDbSize = -1;
    }
    this.cachedDb = db;
    this.rebuildItemIndex(db);
    if (!options?.skipEdgeHook) {
      for (const fn of this.onSaveHandlers) {
        try {
          fn();
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  public checkAutoLock(): void {
    if (!this.masterKey) return;
    const db = this.getDatabase();
    const timeoutMs = Math.max(1, db.config.autoLockMinutes) * 60 * 1000;
    if (Date.now() - this.lastActivityAt > timeoutMs) {
      this.lock();
    }
  }

  public isUnlocked(): boolean {
    this.checkAutoLock();
    return this.masterKey !== null;
  }

  public getMasterKey(): Buffer {
    this.checkAutoLock();
    if (!this.masterKey) {
      throw new Error('Vault is locked. Unlock with Master Passphrase first.');
    }
    this.lastActivityAt = Date.now();
    return this.masterKey;
  }

  public setupVault(
    passphrase: string,
    saltHexInput?: string
  ): { sessionToken: string; keyMeta: KeyMeta } {
    if (this.isInitialized()) {
      throw new Error('Vault is already initialized.');
    }

    const saltHex = saltHexInput?.trim()
      ? normalizeSaltHex(saltHexInput)
      : DEFAULT_SALT_HEX || generateSaltHex();

    const masterKey = deriveMasterKey(passphrase, saltHex, PBKDF2_ITERATIONS);
    const keyMeta: KeyMeta = {
      vaultId: crypto.randomUUID(),
      kdf: 'pbkdf2',
      pbkdf2Iterations: PBKDF2_ITERATIONS,
      saltHex,
      keyVerifierHex: createKeyVerifierHex(masterKey),
      createdAt: Date.now(),
    };
    writeJsonAtomic(this.keyMetaPath, keyMeta);

    const db: VaultDatabase = {
      vaultId: keyMeta.vaultId,
      version: 1,
      updatedAt: Date.now(),
      albums: ['Alpine Landscapes', 'Street & Travel', 'Studio Gear'],
      items: [],
      config: {
        ...DEFAULT_CONFIG,
        pcToken: crypto.randomBytes(16).toString('hex'),
      },
    };
    writeJsonAtomic(this.vaultJsonPath, db);
    try {
      const stat = fs.statSync(this.vaultJsonPath);
      this.cachedDbMtimeMs = stat.mtimeMs;
      this.cachedDbSize = stat.size;
    } catch {
      this.cachedDbMtimeMs = -1;
      this.cachedDbSize = -1;
    }
    this.cachedDb = db;
    this.rebuildItemIndex(db);

    this.masterKey = masterKey;
    this.lastActivityAt = Date.now();
    const sessionToken = crypto.randomBytes(32).toString('hex');
    this.activeSessions.add(sessionToken);

    return { sessionToken, keyMeta };
  }

  public unlock(passphrase: string): { sessionToken: string } {
    const meta = this.getKeyMeta();
    if (!meta) {
      throw new Error('Vault not initialized. Create a Master Passphrase first.');
    }
    const candidate = deriveMasterKey(passphrase, meta.saltHex, meta.pbkdf2Iterations);
    if (!verifyMasterKeyHex(candidate, meta.keyVerifierHex)) {
      candidate.fill(0);
      throw new Error('Incorrect Master Passphrase.');
    }
    if (this.masterKey) {
      this.masterKey.fill(0);
    }
    this.masterKey = candidate;
    this.lastActivityAt = Date.now();
    const sessionToken = crypto.randomBytes(32).toString('hex');
    this.activeSessions.add(sessionToken);
    return { sessionToken };
  }

  /**
   * Re-verifies the Master Passphrase against the stored key verifier without
   * replacing the active in-memory master key (used to gate file downloads).
   */
  public verifyPassphrase(passphrase: string): boolean {
    if (!passphrase || passphrase.length < 4) return false;
    const meta = this.getKeyMeta();
    if (!meta) {
      throw new Error('Vault not initialized. Create a Master Passphrase first.');
    }
    const candidate = deriveMasterKey(passphrase, meta.saltHex, meta.pbkdf2Iterations);
    try {
      return verifyMasterKeyHex(candidate, meta.keyVerifierHex);
    } finally {
      candidate.fill(0);
    }
  }

  public lock(): void {
    if (this.masterKey) {
      this.masterKey.fill(0);
      this.masterKey = null;
    }
    this.activeSessions.clear();
    for (const handler of this.onLockHandlers) {
      try {
        handler();
      } catch {
        // ignore cache wipe errors
      }
    }
  }

  public validateBrowserSession(token: string | undefined | null): boolean {
    if (!token || !this.isUnlocked()) return false;
    if (this.activeSessions.has(token)) {
      this.lastActivityAt = Date.now();
      return true;
    }
    return false;
  }

  public validateCompanionAuth(token: string | undefined | null): boolean {
    const envToken = (process.env.COMPANION_TOKEN || '').trim();
    const db = this.getDatabase();
    const configuredPcToken = envToken || db.config.pcToken.trim();
    if (!configuredPcToken) {
      return true; // Optional pcToken not configured
    }
    if (!token) return false;
    const providedBuf = Buffer.from(token, 'utf8');
    const expectedBuf = Buffer.from(configuredPcToken, 'utf8');
    if (providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return true;
    }
    if (envToken && db.config.pcToken.trim()) {
      const localBuf = Buffer.from(db.config.pcToken.trim(), 'utf8');
      if (providedBuf.length === localBuf.length && crypto.timingSafeEqual(providedBuf, localBuf)) {
        return true;
      }
    }
    return this.validateBrowserSession(token);
  }

  public getHealth(): VaultHealth {
    const unlocked = this.isUnlocked();
    const meta = this.getKeyMeta();
    const db = this.getDatabase();
    const { freeBytes, totalBytes } = getDiskSpace(this.rootDir);

    const activeItems = db.items.filter((i) => i.trashedAt === null);
    const trashedItems = db.items.filter((i) => i.trashedAt !== null);
    const autoLockRemainingSec = unlocked
      ? Math.max(
          0,
          Math.floor(
            (db.config.autoLockMinutes * 60 * 1000 - (Date.now() - this.lastActivityAt)) / 1000
          )
        )
      : null;

    return {
      ok: true,
      vaultId: meta?.vaultId ?? db.vaultId,
      environment: this.environment,
      vaultRoot: this.rootDir,
      freeBytes,
      totalBytes,
      serverVersion: SERVER_VERSION,
      initialized: meta !== null,
      unlocked,
      autoLockMinutes: db.config.autoLockMinutes,
      autoLockRemainingSec,
      counts: {
        total: db.items.length,
        active: activeItems.length,
        trashed: trashedItems.length,
        favorites: activeItems.filter((i) => i.favorite).length,
        phoneSynced: activeItems.filter((i) => i.phoneSynced).length,
        pcSynced: activeItems.filter((i) => i.pcSynced).length,
        hfSynced: activeItems.filter((i) => i.hfSynced).length,
        githubSynced: activeItems.filter((i) => i.githubSynced).length,
        corrupted: activeItems.filter(
          (i) => i.integrityStatus === 'corrupted' || i.integrityStatus === 'missing'
        ).length,
      },
      hfConfigured: Boolean(
        db.config.hfBucket && db.config.hfAccessKey && db.config.hfSecretKey
      ),
      githubConfigured: Boolean(
        db.config.githubOwner && db.config.githubRepo && db.config.githubPat
      ),
      aiConfigured: Boolean(
        db.config.aiEnabled !== false && (db.config.aiApiKey?.trim() || process.env.AI_API_KEY)
      ),
    };
  }

  public getDeletedDedupIds(): string[] {
    const db = this.getDatabase();
    return Object.keys(db.deletedDedupIds ?? {});
  }

  public clearDeletedDedupId(dedupId: string): void {
    const clean = sanitizeIdentifier(dedupId, 'dedupId').toLowerCase();
    const db = this.getDatabase();
    if (db.deletedDedupIds && clean in db.deletedDedupIds) {
      delete db.deletedDedupIds[clean];
      this.saveDatabase(db);
    }
  }

  public purgeExpiredTrash(): string[] {
    const db = this.getDatabase();
    const now = Date.now();
    const keep: MediaItem[] = [];
    const purgedIds: string[] = [];
    const tombstones = { ...(db.deletedDedupIds ?? {}) };

    for (const item of db.items) {
      if (isExpiredTrashItem(item, now)) {
        this.deleteItemFiles(item.dedupId);
        tombstones[item.dedupId.toLowerCase()] = now;
        purgedIds.push(item.dedupId.toLowerCase());
      } else {
        keep.push(item);
      }
    }

    if (purgedIds.length > 0) {
      db.items = keep;
      db.deletedDedupIds = tombstones;
      this.saveDatabase(db);
    }
    return purgedIds;
  }

  public deleteItemFiles(dedupId: string): void {
    try {
      const blobFull = this.blobPathFor(dedupId);
      if (fs.existsSync(blobFull)) fs.unlinkSync(blobFull);
    } catch {
      // ignore
    }
    try {
      const thumbFull = this.thumbPathFor(dedupId);
      if (fs.existsSync(thumbFull)) fs.unlinkSync(thumbFull);
    } catch {
      // ignore
    }
  }

  public moveItemToTrash(dedupId: string): MediaItem {
    const db = this.getDatabase();
    const item = db.items.find((i) => i.dedupId === dedupId);
    if (!item) throw new Error('Media item not found.');
    const now = Date.now();
    item.trashedAt = now;
    item.purgeAt = now + TRASH_RETENTION_MS;
    this.saveDatabase(db);
    return item;
  }

  public restoreItemFromTrash(dedupId: string): MediaItem {
    const db = this.getDatabase();
    const item = db.items.find((i) => i.dedupId === dedupId);
    if (!item) throw new Error('Media item not found.');
    item.trashedAt = null;
    item.purgeAt = null;
    this.saveDatabase(db);
    return item;
  }

  public purgeItemPermanently(dedupId: string): void {
    const clean = sanitizeIdentifier(dedupId, 'dedupId').toLowerCase();
    const db = this.getDatabase();
    const idx = db.items.findIndex((i) => i.dedupId.toLowerCase() === clean);
    if (idx === -1) throw new Error('Media item not found.');
    const [removed] = db.items.splice(idx, 1);
    this.deleteItemFiles(removed.dedupId);
    db.deletedDedupIds = {
      ...(db.deletedDedupIds ?? {}),
      [clean]: Date.now(),
    };
    this.saveDatabase(db);
  }

  /**
   * Idempotently purges one or more dedupIds from D:\MAXXENDATA storage & vault.json
   * and records tombstones so phones & HF sync never resurrect deleted items.
   */
  public purgeDedupIdsLocally(dedupIds: string[]): string[] {
    if (dedupIds.length === 0) return [];
    const normalized = Array.from(
      new Set(
        dedupIds
          .map((id) => sanitizeIdentifier(id, 'dedupId').toLowerCase())
          .filter(Boolean)
      )
    );
    if (normalized.length === 0) return [];

    const targetSet = new Set(normalized);
    const db = this.getDatabase();
    const now = Date.now();
    const tombstones = { ...(db.deletedDedupIds ?? {}) };
    const remaining: MediaItem[] = [];

    for (const item of db.items) {
      const id = item.dedupId.toLowerCase();
      if (targetSet.has(id)) {
        this.deleteItemFiles(id);
      } else {
        remaining.push(item);
      }
    }
    for (const id of normalized) {
      this.deleteItemFiles(id);
      tombstones[id] = now;
    }

    db.items = remaining;
    db.deletedDedupIds = tombstones;
    this.saveDatabase(db);
    return normalized;
  }
}