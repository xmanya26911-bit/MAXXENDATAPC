export type EnvironmentMode = 'windows-d' | 'cloud-sandbox' | 'custom';

export interface VaultConfig {
  autoLockMinutes: number;
  pcToken: string;
  hfEndpoint: string;
  hfBucket: string;
  hfPrefix: string;
  hfRegion: string;
  hfAccessKey: string;
  hfSecretKey: string;
  githubOwner: string;
  githubRepo: string;
  githubBranch: string;
  githubManifestPath: string;
  githubPat: string;
}

export interface KeyMeta {
  vaultId: string;
  kdf: 'pbkdf2';
  pbkdf2Iterations: number;
  saltHex: string;
  keyVerifierHex: string;
  createdAt: number;
}

export type IntegrityStatus = 'verified' | 'corrupted' | 'missing' | 'unverified';

export interface VaultLedgerItem {
  uuid: string;
  originalFilename: string;
  mimeType: string;
  captureTimestamp: number;
  importedAt: number;
  originalSizeBytes: number;
  encryptedSizeBytes: number;
  thumbSizeBytes: number;
  dedupId: string;
  blobSha256: string;
  isVideo: boolean;
  durationMs: number;
  width: number;
  height: number;
  pcSynced: boolean;
  hfSynced: boolean;
}

export interface VaultLedgerDocument {
  version: number;
  updatedAt: number;
  items: VaultLedgerItem[];
}

export interface MediaItem extends VaultLedgerItem {
  phoneSynced: boolean;
  githubSynced: boolean;
  favorite: boolean;
  albums: string[];
  aiTags: string[];
  aiCaption?: string;
  aiCategory?: string;
  trashedAt: number | null;
  purgeAt: number | null;
  integrityStatus: IntegrityStatus;
  lastVerifiedAt: number | null;
}

export interface VaultDatabase {
  vaultId: string;
  version: number;
  updatedAt: number;
  albums: string[];
  items: MediaItem[];
  config: VaultConfig;
  deletedDedupIds?: Record<string, number>;
  customizationUpdatedAt?: number;
  customizationBundleJson?: string;
}

export interface VaultHealth {
  ok: boolean;
  vaultId: string;
  environment: EnvironmentMode;
  vaultRoot: string;
  freeBytes: number;
  totalBytes: number;
  serverVersion: string;
  initialized: boolean;
  unlocked: boolean;
  autoLockMinutes: number;
  autoLockRemainingSec: number | null;
  counts: {
    total: number;
    active: number;
    trashed: number;
    favorites: number;
    phoneSynced: number;
    pcSynced: number;
    hfSynced: number;
    githubSynced: number;
    corrupted: number;
  };
  hfConfigured: boolean;
  githubConfigured: boolean;
}

export interface ScrubberReportItem {
  dedupId: string;
  originalFilename: string;
  blobRelPath: string;
  expectedSha256: string;
  actualSha256: string | null;
  status: IntegrityStatus;
  hfSynced: boolean;
}

export interface ScrubberReport {
  scannedAt: number;
  totalChecked: number;
  verifiedCount: number;
  corruptedCount: number;
  missingCount: number;
  results: ScrubberReportItem[];
}

export interface VaultPairingPayload {
  pcUrl: string;
  pcToken: string;
  saltHex: string;
  kdf: 'pbkdf2';
  pbkdf2Iterations: number;
  hfEndpoint: string;
  hfBucket: string;
  hfPrefix: string;
  hfRegion: string;
  hfAccessKey: string;
  hfSecretKey: string;
  githubOwner: string;
  githubRepo: string;
  githubBranch: string;
  githubManifestPath: string;
  githubPat: string;
}