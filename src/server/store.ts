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
  KDF_ITERATIONS,
  createKeyVerifier,
  deriveMasterKey,
  generateSaltBase64,
  verifyMasterKey,
} from './crypto';
import {
  ensureVaultDirectories,
  getDiskSpace,
  getRuntimeVaultRoot,
  safeResolveInside,
} from './paths';
import { TRASH_RETENTION_MS, isExpiredTrashItem } from '../utils/vaultHelpers';

export const SERVER_VERSION = '1.4.0-mxd1';

export interface UploadSession {
  sessionId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  capturedAt: number;
  isPreEncrypted: boolean;
  dedupId?: string;
  albums: string[];
  tempFilePath: string;
  bytesWritten: number;
  createdAt: number;
}

const DEFAULT_CONFIG: VaultConfig = {
  autoLockMinutes: 30,
  hfBucket: {
    bucketName: '',
    endpoint: 'https://s3.huggingface.co',
    accessKeyId: '',
    secretAccessKey: '',
  },
  githubLedger: {
    owner: '',
    repo: '',
    branch: 'main',
    token: '',
  },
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
  private uploadSessions = new Map<string, UploadSession>();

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

    this.cleanStaleTempFiles();
  }

  public cleanStaleTempFiles(): void {
    try {
      if (!fs.existsSync(this.tmpDir)) return;
      const now = Date.now();
      for (const entry of fs.readdirSync(this.tmpDir)) {
        const full = path.join(this.tmpDir, entry);
        try {
          const stat = fs.statSync(full);
          if (now - stat.mtimeMs > 6 * 60 * 60 * 1000) {
            fs.unlinkSync(full);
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
        albums: ['Favorites Archive', 'Field Trips', 'Studio Gear'],
        items: [],
        config: structuredClone(DEFAULT_CONFIG),
      };
      writeJsonAtomic(this.vaultJsonPath, initial);
      return initial;
    }

    const raw = fs.readFileSync(this.vaultJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as VaultDatabase;
    parsed.config = {
      autoLockMinutes: parsed.config?.autoLockMinutes ?? DEFAULT_CONFIG.autoLockMinutes,
      hfBucket: { ...DEFAULT_CONFIG.hfBucket, ...(parsed.config?.hfBucket ?? {}) },
      githubLedger: { ...DEFAULT_CONFIG.githubLedger, ...(parsed.config?.githubLedger ?? {}) },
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

  public setupVault(passphrase: string, importedSaltBase64?: string): { sessionToken: string; keyMeta: KeyMeta } {
    if (this.isInitialized()) {
      throw new Error('Vault is already initialized.');
    }
    const saltBase64 = importedSaltBase64?.trim() || generateSaltBase64();
    const masterKey = deriveMasterKey(passphrase, saltBase64, KDF_ITERATIONS);
    const keyMeta: KeyMeta = {
      vaultId: crypto.randomUUID(),
      kdf: 'PBKDF2-SHA256',
      kdfIterations: KDF_ITERATIONS,
      saltBase64,
      keyCheckHmac: createKeyVerifier(masterKey),
      pairToken: crypto.randomBytes(24).toString('hex'),
      createdAt: Date.now(),
    };
    writeJsonAtomic(this.keyMetaPath, keyMeta);

    const db: VaultDatabase = {
      vaultId: keyMeta.vaultId,
      version: 1,
      updatedAt: Date.now(),
      albums: ['Alpine Landscapes', 'Street & Travel', 'Studio Gear'],
      items: [],
      config: structuredClone(DEFAULT_CONFIG),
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
    const candidate = deriveMasterKey(passphrase, meta.saltBase64, meta.kdfIterations);
    if (!verifyMasterKey(candidate, meta.keyCheckHmac)) {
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

  public validateAuthToken(token: string | undefined | null): boolean {
    if (!token) return false;
    const meta = this.getKeyMeta();
    if (meta && token === meta.pairToken && this.isUnlocked()) {
      this.lastActivityAt = Date.now();
      return true;
    }
    if (this.activeSessions.has(token) && this.isUnlocked()) {
      this.lastActivityAt = Date.now();
      return true;
    }
    return false;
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
      vaultId: meta?.vaultId ?? db.vaultId,
      environment: this.environment,
      vaultRootDir: this.rootDir,
      freeDiskBytes: freeBytes,
      totalDiskBytes: totalBytes,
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
        corrupted: activeItems.filter((i) => i.integrityStatus === 'corrupted' || i.integrityStatus === 'missing').length,
      },
      hfConfigured: Boolean(
        db.config.hfBucket.bucketName &&
          db.config.hfBucket.accessKeyId &&
          db.config.hfBucket.secretAccessKey
      ),
      githubConfigured: Boolean(
        db.config.githubLedger.owner &&
          db.config.githubLedger.repo &&
          db.config.githubLedger.token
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
        this.deleteItemFiles(item);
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

  public deleteItemFiles(item: MediaItem): void {
    try {
      const blobFull = safeResolveInside(this.rootDir, item.blobPath);
      if (fs.existsSync(blobFull)) fs.unlinkSync(blobFull);
    } catch {
      // ignore
    }
    try {
      const thumbFull = safeResolveInside(this.rootDir, item.thumbPath);
      if (fs.existsSync(thumbFull)) fs.unlinkSync(thumbFull);
    } catch {
      // ignore
    }
  }

  public moveItemToTrash(id: string): MediaItem {
    const db = this.getDatabase();
    const item = db.items.find((i) => i.id === id);
    if (!item) throw new Error('Media item not found.');
    const now = Date.now();
    item.trashedAt = now;
    item.purgeAt = now + TRASH_RETENTION_MS;
    this.saveDatabase(db);
    return item;
  }

  public restoreItemFromTrash(id: string): MediaItem {
    const db = this.getDatabase();
    const item = db.items.find((i) => i.id === id);
    if (!item) throw new Error('Media item not found.');
    item.trashedAt = null;
    item.purgeAt = null;
    this.saveDatabase(db);
    return item;
  }

  public purgeItemPermanently(id: string): void {
    const db = this.getDatabase();
    const idx = db.items.findIndex((i) => i.id === id);
    if (idx === -1) throw new Error('Media item not found.');
    const [removed] = db.items.splice(idx, 1);
    this.deleteItemFiles(removed);
    this.saveDatabase(db);
  }

  public createUploadSession(params: Omit<UploadSession, 'sessionId' | 'tempFilePath' | 'bytesWritten' | 'createdAt'>): UploadSession {
    const sessionId = crypto.randomUUID();
    const tempFilePath = safeResolveInside(this.tmpDir, `${sessionId}.part`);
    fs.writeFileSync(tempFilePath, Buffer.alloc(0));
    const session: UploadSession = {
      ...params,
      sessionId,
      tempFilePath,
      bytesWritten: 0,
      createdAt: Date.now(),
    };
    this.uploadSessions.set(sessionId, session);
    return session;
  }

  public getUploadSession(sessionId: string): UploadSession | undefined {
    return this.uploadSessions.get(sessionId);
  }

  public deleteUploadSession(sessionId: string): void {
    const s = this.uploadSessions.get(sessionId);
    if (s) {
      try {
        if (fs.existsSync(s.tempFilePath)) fs.unlinkSync(s.tempFilePath);
      } catch {
        // ignore
      }
      this.uploadSessions.delete(sessionId);
    }
  }
}
