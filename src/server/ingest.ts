import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { MediaItem } from '../types/vault';
import {
  MXD_IV_BYTES,
  MXD_MAGIC,
  MXD_TAG_BYTES,
  computeDedupIdStream,
  computeSha256File,
  decryptMxdBuffer,
  encryptMxdBuffer,
} from './crypto';
import { safeResolveInside } from './paths';
import { VaultStore, writeBufferAtomic } from './store';
import { triggerBackgroundSync } from './sync';

/**
 * Streams plaintext file into [4-byte MXD1][12-byte IV][16-byte tag][ciphertext]
 * without loading entire large 4K video files into RAM.
 */
export async function encryptFileToMxdStream(
  srcPlaintextPath: string,
  destMxdPath: string,
  masterKey: Buffer
): Promise<void> {
  const dir = path.dirname(destMxdPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpDest = `${destMxdPath}.tmp.${crypto.randomBytes(4).toString('hex')}`;

  const iv = crypto.randomBytes(MXD_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);

  const fd = fs.openSync(tmpDest, 'w');
  try {
    // Write header [MXD1][IV][16-byte tag placeholder]
    const header = Buffer.alloc(MXD_MAGIC.length + MXD_IV_BYTES + MXD_TAG_BYTES);
    MXD_MAGIC.copy(header, 0);
    iv.copy(header, MXD_MAGIC.length);
    fs.writeSync(fd, header, 0, header.length, 0);

    let offset = header.length;
    await new Promise<void>((resolve, reject) => {
      const readStream = fs.createReadStream(srcPlaintextPath, { highWaterMark: 64 * 1024 });
      readStream.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const enc = cipher.update(buf);
        if (enc.length > 0) {
          fs.writeSync(fd, enc, 0, enc.length, offset);
          offset += enc.length;
        }
      });
      readStream.on('end', () => {
        try {
          const finalBuf = cipher.final();
          if (finalBuf.length > 0) {
            fs.writeSync(fd, finalBuf, 0, finalBuf.length, offset);
            offset += finalBuf.length;
          }
          const tag = cipher.getAuthTag();
          // Patch 16-byte GCM tag at offset 16 (right after MXD1 + 12-byte IV)
          fs.writeSync(fd, tag, 0, MXD_TAG_BYTES, MXD_MAGIC.length + MXD_IV_BYTES);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      readStream.on('error', reject);
    });

    fs.closeSync(fd);
    fs.renameSync(tmpDest, destMxdPath);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
    } catch {
      // ignore
    }
    throw err;
  }
}

function buildVideoThumbSvg(filename: string, sizeBytes: number): Buffer {
  const safeName = filename.replace(/[<>&"']/g, '').slice(0, 32);
  const mb = (sizeBytes / (1024 * 1024)).toFixed(1);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#111827"/>
      <stop offset="100%" stop-color="#09090b"/>
    </linearGradient>
  </defs>
  <rect width="640" height="480" fill="url(#bg)"/>
  <circle cx="320" cy="220" r="44" fill="#2563eb" fill-opacity="0.2" stroke="#3b82f6" stroke-width="2"/>
  <polygon points="308,200 308,240 344,220" fill="#f4f4f5"/>
  <text x="320" y="305" text-anchor="middle" fill="#e4e4e7" font-family="sans-serif" font-size="18" font-weight="600">${safeName}</text>
  <text x="320" y="332" text-anchor="middle" fill="#a1a1aa" font-family="monospace" font-size="13">ENCRYPTED VIDEO · ${mb} MB</text>
</svg>`;
  return Buffer.from(svg, 'utf8');
}

export async function ingestUploadedFile(
  store: VaultStore,
  options: {
    tempFilePath: string;
    filename: string;
    mimeType: string;
    capturedAt: number;
    isPreEncrypted: boolean;
    providedDedupId?: string;
    providedThumbBase64?: string;
    albums?: string[];
    fromPhone?: boolean;
    favorite?: boolean;
    aiTags?: string[];
    aiCategory?: string;
    aiCaption?: string;
  }
): Promise<{ item: MediaItem } | { duplicate: true; existing: MediaItem }> {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();

  const mediaKind: 'photo' | 'video' = options.mimeType.startsWith('video/')
    ? 'video'
    : 'photo';

  let dedupId = options.providedDedupId?.trim() || '';
  if (!options.isPreEncrypted) {
    dedupId = await computeDedupIdStream(masterKey, options.tempFilePath);
  } else if (!dedupId) {
    // Pre-encrypted upload without dedupId: decrypt briefly to compute HMAC-SHA256 dedupId
    const encBuf = fs.readFileSync(options.tempFilePath);
    const { plaintext } = decryptMxdBuffer(encBuf, masterKey);
    dedupId = crypto.createHmac('sha256', masterKey).update(plaintext).digest('hex');
  }

  const duplicate = db.items.find((i) => i.dedupId === dedupId);
  if (duplicate) {
    return { duplicate: true, existing: duplicate };
  }

  const id = crypto.randomUUID();
  const dateObj = new Date(options.capturedAt || Date.now());
  const year = dateObj.getUTCFullYear();
  const month = dateObj.getUTCMonth() + 1;
  const monthStr = String(month).padStart(2, '0');

  const blobRelPath = `blobs/${year}/${monthStr}/${id}.mxd`;
  const thumbRelPath = `thumbs/${id}.mxd.thumb`;
  const blobFullPath = safeResolveInside(store.rootDir, blobRelPath);
  const thumbFullPath = safeResolveInside(store.rootDir, thumbRelPath);

  const rawStat = fs.statSync(options.tempFilePath);
  let plaintextSize = rawStat.size;

  if (options.isPreEncrypted) {
    // Verify decryption with masterKey (handles both primary and Android tag-at-end layouts)
    const encBuf = fs.readFileSync(options.tempFilePath);
    const { plaintext } = decryptMxdBuffer(encBuf, masterKey);
    plaintextSize = plaintext.length;
    writeBufferAtomic(blobFullPath, encBuf);
  } else {
    await encryptFileToMxdStream(options.tempFilePath, blobFullPath, masterKey);
  }

  const encStat = fs.statSync(blobFullPath);
  const blobSha256 = await computeSha256File(blobFullPath);

  // Encrypted thumbnail
  if (options.providedThumbBase64) {
    const thumbBuf = Buffer.from(options.providedThumbBase64, 'base64');
    // Accept pre-encrypted MXD1 thumbnail or encrypt raw thumbnail bytes
    if (thumbBuf.subarray(0, 4).equals(MXD_MAGIC)) {
      writeBufferAtomic(thumbFullPath, thumbBuf);
    } else {
      writeBufferAtomic(thumbFullPath, encryptMxdBuffer(thumbBuf, masterKey));
    }
  } else if (mediaKind === 'photo') {
    if (options.isPreEncrypted) {
      fs.mkdirSync(path.dirname(thumbFullPath), { recursive: true });
      fs.copyFileSync(blobFullPath, thumbFullPath);
    } else {
      await encryptFileToMxdStream(options.tempFilePath, thumbFullPath, masterKey);
    }
  } else {
    const svgBuf = buildVideoThumbSvg(options.filename, plaintextSize);
    writeBufferAtomic(thumbFullPath, encryptMxdBuffer(svgBuf, masterKey));
  }

  const newItem: MediaItem = {
    id,
    filename: path.basename(options.filename) || `${id}.bin`,
    mimeType: options.mimeType || 'application/octet-stream',
    mediaKind,
    sizeBytes: plaintextSize,
    encryptedSizeBytes: encStat.size,
    capturedAt: options.capturedAt || Date.now(),
    uploadedAt: Date.now(),
    year,
    month,
    blobPath: blobRelPath,
    thumbPath: thumbRelPath,
    dedupId,
    blobSha256,
    phoneSynced: Boolean(options.fromPhone),
    pcSynced: true,
    hfSynced: false,
    githubSynced: false,
    favorite: Boolean(options.favorite),
    albums: Array.isArray(options.albums) ? options.albums.filter(Boolean) : [],
    aiTags: Array.isArray(options.aiTags) ? options.aiTags : [],
    aiCategory: options.aiCategory,
    aiCaption: options.aiCaption,
    trashedAt: null,
    purgeAt: null,
    integrityStatus: 'verified',
    lastVerifiedAt: Date.now(),
  };

  const freshDb = store.getDatabase();
  for (const album of newItem.albums) {
    if (!freshDb.albums.includes(album)) {
      freshDb.albums.push(album);
    }
  }
  freshDb.items.push(newItem);
  store.saveDatabase(freshDb);

  // Trigger non-blocking Layer 3/4 sync if configured
  triggerBackgroundSync(store, newItem.id);

  return { item: newItem };
}

const SAMPLE_ASSETS = [
  {
    relPath: 'src/assets/images/sample_studio_camera_1796275761833.jpg',
    filename: 'Rangefinder_M3_Studio.jpg',
    capturedAt: Date.UTC(2026, 11, 1, 11, 20, 0),
    albums: ['Studio Gear'],
    favorite: true,
    fromPhone: false,
    aiCategory: 'Hardware',
    aiCaption: 'Black anodized vintage rangefinder camera resting on matte basalt stone.',
    aiTags: ['camera', 'rangefinder', 'hardware', 'studio', 'basalt'],
  },
  {
    relPath: 'src/assets/images/sample_alpine_dawn_1796275761802.jpg',
    filename: 'Alpine_Ridge_Dawn.jpg',
    capturedAt: Date.UTC(2026, 10, 18, 6, 42, 0),
    albums: ['Alpine Landscapes'],
    favorite: true,
    fromPhone: true,
    aiCategory: 'Landscape',
    aiCaption: 'Snow-dusted granite mountain peaks catching first dawn light above an alpine lake.',
    aiTags: ['mountain', 'sunrise', 'alpine', 'landscape', 'granite'],
  },
  {
    relPath: 'src/assets/images/sample_kyoto_lantern_1796275761679.jpg',
    filename: 'Kyoto_Lantern_Alley.jpg',
    capturedAt: Date.UTC(2026, 10, 4, 19, 15, 0),
    albums: ['Street & Travel'],
    favorite: true,
    fromPhone: true,
    aiCategory: 'Street',
    aiCaption: 'Rain-slicked historic wooden alley in Kyoto lit by warm paper lanterns at dusk.',
    aiTags: ['kyoto', 'lantern', 'street', 'rain', 'dusk'],
  },
  {
    relPath: 'src/assets/images/sample_coastal_cliffs_1796275762122.jpg',
    filename: 'Basalt_Sea_Cliffs.jpg',
    capturedAt: Date.UTC(2026, 9, 14, 15, 30, 0),
    albums: ['Alpine Landscapes', 'Street & Travel'],
    favorite: false,
    fromPhone: false,
    aiCategory: 'Nature',
    aiCaption: 'Steep columnar basalt cliffs meeting misty Atlantic surf under overcast skies.',
    aiTags: ['ocean', 'cliffs', 'basalt', 'waves', 'coast'],
  },
];

export async function importSampleEncryptedMedia(store: VaultStore): Promise<{
  importedCount: number;
  skippedCount: number;
}> {
  let importedCount = 0;
  let skippedCount = 0;

  for (const sample of SAMPLE_ASSETS) {
    const absPath = path.resolve(process.cwd(), sample.relPath);
    if (!fs.existsSync(absPath)) continue;

    const result = await ingestUploadedFile(store, {
      tempFilePath: absPath,
      filename: sample.filename,
      mimeType: 'image/jpeg',
      capturedAt: sample.capturedAt,
      isPreEncrypted: false,
      albums: sample.albums,
      fromPhone: sample.fromPhone,
      favorite: sample.favorite,
      aiTags: sample.aiTags,
      aiCategory: sample.aiCategory,
      aiCaption: sample.aiCaption,
    });

    if ('duplicate' in result) {
      skippedCount++;
    } else {
      importedCount++;
    }
  }

  return { importedCount, skippedCount };
}
