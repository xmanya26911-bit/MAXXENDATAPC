export type EnvironmentMode = 'windows-d' | 'cloud-sandbox' | 'custom';

export interface HFBucketConfig {
  bucketName: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface GitHubLedgerConfig {
  owner: string;
  repo: string;
  branch: string;
  token: string;
}

export interface VaultConfig {
  autoLockMinutes: number;
  hfBucket: HFBucketConfig;
  githubLedger: GitHubLedgerConfig;
}

export interface KeyMeta {
  vaultId: string;
  kdf: 'PBKDF2-SHA256';
  kdfIterations: number;
  saltBase64: string;
  keyCheckHmac: string;
  pairToken: string;
  createdAt: number;
}

export type IntegrityStatus = 'verified' | 'corrupted' | 'missing' | 'unverified';

export interface MediaItem {
  id: string;
  filename: string;
  mimeType: string;
  mediaKind: 'photo' | 'video';
  sizeBytes: number;
  encryptedSizeBytes: number;
  capturedAt: number;
  uploadedAt: number;
  year: number;
  month: number;
  blobPath: string; // relative: blobs/YYYY/MM/<uuid>.mxd
  thumbPath: string; // relative: thumbs/<uuid>.mxd.thumb
  dedupId: string;
  blobSha256: string;
  phoneSynced: boolean;
  pcSynced: boolean;
  hfSynced: boolean;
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
}

export interface VaultHealth {
  vaultId: string;
  environment: EnvironmentMode;
  vaultRootDir: string;
  freeDiskBytes: number;
  totalDiskBytes: number;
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
  id: string;
  filename: string;
  blobPath: string;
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

export interface AndroidPairingPayload {
  serverUrl: string;
  vaultId: string;
  kdfSalt: string;
  kdfIterations: number;
  pairToken: string;
  hfBucketConfig: {
    bucketName: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
  githubLedgerConfig: {
    owner: string;
    repo: string;
    branch: string;
  };
}
