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
  aiEnabled?: boolean;
  aiApiBaseUrl?: string;
  aiApiKey?: string;
  aiModel?: string;
  otaServerUrl?: string;
  otaAccessKey?: string;
  autoCheckUpdates?: boolean;
  edgeServerUrl?: string;
  edgeToken?: string;
  renderBackupUrl?: string;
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
  latitude?: number | null;
  longitude?: number | null;
  placeName?: string;
  cameraModel?: string;
  subSecTimeMs?: number;
  burstGroupId?: string;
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
  aestheticScore?: number;
  highlightStartMs?: number;
  highlightEndMs?: number;
  is3DCapable?: boolean;
  subjectBox?: [number, number, number, number] | null;
  aiIndexedAt?: number | null;
  trashedAt: number | null;
  purgeAt: number | null;
  integrityStatus: IntegrityStatus;
  lastVerifiedAt: number | null;
}

export interface MemoryCluster {
  id: string;
  kind: 'trip' | 'on_this_day' | 'theme' | 'burst' | 'cinematic_3d' | 'custom';
  title: string;
  subtitle: string;
  dateLabel: string;
  coverDedupId: string;
  itemDedupIds: string[];
  suggestedTrackId: string;
  createdAt: number;
}

export interface AiDirectorClip {
  dedupId: string;
  durationMs: number;
  trimStartMs: number;
  trimEndMs: number;
  motion: 'zoom_in' | 'zoom_out' | 'pan_left' | 'pan_right' | 'parallax_3d' | 'burst_loop' | 'video';
  transition: 'crossfade' | 'beat_flash' | 'zoom_cut' | 'slide';
  caption?: string;
}

export interface AiDirectorEdl {
  title: string;
  subtitle: string;
  trackId: string;
  totalDurationMs: number;
  clips: AiDirectorClip[];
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
  aiConfigured?: boolean;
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
  aiEnabled?: boolean;
  aiApiBaseUrl?: string;
  aiApiKey?: string;
  aiModel?: string;
  otaUrl?: string;
  otaAccessKey?: string;
  edgeUrl?: string;
  edgeToken?: string;
  renderBackupUrl?: string;
}

export interface PcBuildMeta {
  versionCode: number;
  versionName: string;
  isPackagedExe: boolean;
  executablePath: string;
}

export interface OtaReleaseInfo {
  platform?: 'android' | 'pc';
  versionCode: number;
  versionName: string;
  sha256: string;
  sizeBytes: number;
  fileName: string;
  exeName?: string;
  tagName: string;
  releaseNotes: string;
  publishedAt: string;
  commitSha: string;
  downloadUrl: string;
}

export interface PcOtaStatusResponse {
  current: PcBuildMeta;
  otaServerUrl: string;
  hasOtaAccessKey: boolean;
  autoCheckUpdates: boolean;
  checking: boolean;
  downloading: boolean;
  downloadProgress: number;
  phase: 'idle' | 'checking' | 'downloading' | 'verifying' | 'restarting' | 'downloaded' | 'error';
  availableRelease: OtaReleaseInfo | null;
  lastCheckedAt: number | null;
  downloadedFilePath: string | null;
  error: string | null;
}
