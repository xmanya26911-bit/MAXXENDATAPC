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
  hfEndpoint: 'https://s3.huggingface.co',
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
      return initial;
    }

    const raw = fs.readFileSync(this.vaultJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as VaultDatabase;
    parsed.config = {
      ...DEFAULT_CONFIG,
      ...(parsed.config ?? {}),
    };
    parsed.albums = Array.isArray(parsed.albums) ? parsed.albums : [];
    parsed.items = Array.isArray(parsed.items) ? parsed.items : [];
    return parsed;
  }

  public saveDatabase(db: VaultDatabase): void {
    db.updatedAt = Date.now();
    writeJsonAtomic(this.vaultJsonPath, db);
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

  public lock(): void {
    if (this.masterKey) {
      this.masterKey.fill(0);
      this.masterKey = null;
    }
    this.activeSessions.clear();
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
    const db = this.getDatabase();
    const configuredPcToken = db.config.pcToken.trim();
    if (!configuredPcToken) {
      return true; // Optional pcToken not configured
    }
    if (!token) return false;
    if (token === configuredPcToken) return true;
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
    };
  }

  public purgeExpiredTrash(): number {
    const db = this.getDatabase();
    const now = Date.now();
    const keep: MediaItem[] = [];
    let purged = 0;

    for (const item of db.items) {
      if (isExpiredTrashItem(item, now)) {
        this.deleteItemFiles(item.dedupId);
        purged++;
      } else {
        keep.push(item);
      }
    }

    if (purged > 0) {
      db.items = keep;
      this.saveDatabase(db);
    }
    return purged;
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
    const db = this.getDatabase();
    const idx = db.items.findIndex((i) => i.dedupId === dedupId);
    if (idx === -1) throw new Error('Media item not found.');
    const [removed] = db.items.splice(idx, 1);
    this.deleteItemFiles(removed.dedupId);
    this.saveDatabase(db);
  }
}
