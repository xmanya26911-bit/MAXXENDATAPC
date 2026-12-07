import { execFile } from 'child_process';
import { promisify } from 'util';
import type { MediaItem } from '../types/vault';
import { resolveOfflinePlaceName } from './offlinePlaces';

const execFileAsync = promisify(execFile);

export interface ExtractedMediaMetadata {
  captureTimestamp?: number;
  subSecTimeMs?: number;
  latitude?: number;
  longitude?: number;
  placeName?: string;
  cameraModel?: string;
  width?: number;
  height?: number;
  durationMs?: number;
}

const MIN_VALID_TS = Date.UTC(1995, 0, 1);

function isSaneTimestamp(ts: number): boolean {
  return Number.isFinite(ts) && ts >= MIN_VALID_TS && ts <= Date.now() + 2 * 24 * 60 * 60 * 1000;
}

/**
 * Parses timestamps encoded in common camera / messaging filenames when EXIF is stripped:
 * e.g. IMG_20251014_183045.jpg, VID-20251014-WA0002.mp4, PXL_20251014_123045123.jpg,
 * Screenshot_2025-10-14-18-30-45.png.
 */
export function parseTimestampFromFilename(filename: string): number | undefined {
  const base = filename.split(/[\\/]/).pop() ?? filename;

  const fullMatch = base.match(/(19\d{2}|20\d{2})[-_]?([01]\d)[-_]?([0-3]\d)[T_\-.\s]([0-2]\d)[:_\-.]?([0-5]\d)[:_\-.]?([0-5]\d)/);
  if (fullMatch) {
    const y = Number(fullMatch[1]);
    const mo = Number(fullMatch[2]);
    const d = Number(fullMatch[3]);
    const h = Number(fullMatch[4]);
    const mi = Number(fullMatch[5]);
    const s = Number(fullMatch[6]);
    const dt = new Date(y, mo - 1, d, h, mi, s).getTime();
    if (isSaneTimestamp(dt)) return dt;
  }

  const dateOnlyMatch = base.match(/(?:IMG|VID|PXL|MVIMG|DSC|Snapshot)[_-]?(19\d{2}|20\d{2})([01]\d)([0-3]\d)/i);
  if (dateOnlyMatch) {
    const y = Number(dateOnlyMatch[1]);
    const mo = Number(dateOnlyMatch[2]);
    const d = Number(dateOnlyMatch[3]);
    const dt = new Date(y, mo - 1, d, 12, 0, 0).getTime();
    if (isSaneTimestamp(dt)) return dt;
  }

  return undefined;
}

function parseExifDateString(raw: string): number | undefined {
  const clean = raw.replace(/\0/g, '').trim();
  const m = clean.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[T\s](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return undefined;
  const ts = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  ).getTime();
  return isSaneTimestamp(ts) ? ts : undefined;
}

function parseIso6709Location(raw: string): { lat: number; lon: number } | undefined {
  const m = raw.trim().match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/);
  if (!m) return undefined;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return undefined;
  }
  if (lat === 0 && lon === 0) return undefined;
  return { lat, lon };
}

function readU16(buf: Buffer, off: number, le: boolean): number {
  if (off < 0 || off + 2 > buf.length) return 0;
  return le ? buf.readUInt16LE(off) : buf.readUInt16BE(off);
}

function readU32(buf: Buffer, off: number, le: boolean): number {
  if (off < 0 || off + 4 > buf.length) return 0;
  return le ? buf.readUInt32LE(off) : buf.readUInt32BE(off);
}

function readExifAscii(tiff: Buffer, valueOffsetField: number, count: number, valueOrOffset: number): string {
  const start = count <= 4 ? valueOffsetField : valueOrOffset;
  if (start < 0 || start >= tiff.length) return '';
  const end = Math.min(tiff.length, start + count);
  return tiff.subarray(start, end).toString('utf8').replace(/\0/g, '').trim();
}

function readExifRationals(
  tiff: Buffer,
  le: boolean,
  count: number,
  offset: number
): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const pos = offset + i * 8;
    if (pos < 0 || pos + 8 > tiff.length) break;
    const num = readU32(tiff, pos, le);
    const den = readU32(tiff, pos + 4, le);
    out.push(den === 0 ? 0 : num / den);
  }
  return out;
}

function dmsToDecimal(dms: number[], ref: string): number | undefined {
  if (dms.length < 3) return undefined;
  const deg = dms[0] + dms[1] / 60 + dms[2] / 3600;
  if (!Number.isFinite(deg)) return undefined;
  const upper = ref.trim().toUpperCase();
  const signed = upper === 'S' || upper === 'W' ? -deg : deg;
  return signed;
}

/**
 * Pure Node JPEG/EXIF/PNG parser so photos uploaded months after capture keep their true shoot timestamp,
 * sub-second burst timing, camera model, dimensions, and offline GPS location without native modules.
 */
export function parseJpegMetadata(buf: Buffer): ExtractedMediaMetadata {
  const meta: ExtractedMediaMetadata = {};
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return meta;

  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;

    const segData = buf.subarray(offset + 2, offset + segLen);

    // SOF0 / SOF2 frame dimensions
    if ((marker === 0xc0 || marker === 0xc2) && segData.length >= 5 && !meta.width) {
      meta.height = segData.readUInt16BE(1);
      meta.width = segData.readUInt16BE(3);
    }

    // APP1 EXIF
    if (marker === 0xe1 && segData.subarray(0, 6).toString('ascii') === 'Exif\0\0') {
      const tiff = segData.subarray(6);
      if (tiff.length >= 8) {
        const endianTag = tiff.subarray(0, 2).toString('ascii');
        const le = endianTag === 'II';
        if (le || endianTag === 'MM') {
          const ifd0Offset = readU32(tiff, 4, le);
          let exifIfdOffset = 0;
          let gpsIfdOffset = 0;
          let makeStr = '';
          let modelStr = '';
          let modifyDateStr = '';

          const parseIfd = (ifdOff: number, handler: (tag: number, type: number, count: number, valOffField: number, valOrOff: number) => void) => {
            if (ifdOff <= 0 || ifdOff + 2 > tiff.length) return;
            const entries = readU16(tiff, ifdOff, le);
            for (let i = 0; i < entries; i++) {
              const entryOff = ifdOff + 2 + i * 12;
              if (entryOff + 12 > tiff.length) break;
              const tag = readU16(tiff, entryOff, le);
              const type = readU16(tiff, entryOff + 2, le);
              const count = readU32(tiff, entryOff + 4, le);
              const valOrOff = readU32(tiff, entryOff + 8, le);
              handler(tag, type, count, entryOff + 8, valOrOff);
            }
          };

          parseIfd(ifd0Offset, (tag, _type, count, valOffField, valOrOff) => {
            if (tag === 0x010f) makeStr = readExifAscii(tiff, valOffField, count, valOrOff);
            if (tag === 0x0110) modelStr = readExifAscii(tiff, valOffField, count, valOrOff);
            if (tag === 0x0132) modifyDateStr = readExifAscii(tiff, valOffField, count, valOrOff);
            if (tag === 0x8769) exifIfdOffset = valOrOff;
            if (tag === 0x8825) gpsIfdOffset = valOrOff;
          });

          if (modelStr) {
            meta.cameraModel =
              makeStr && !modelStr.toLowerCase().startsWith(makeStr.toLowerCase())
                ? `${makeStr} ${modelStr}`.trim()
                : modelStr.trim();
          }

          let origStr = '';
          let digiStr = '';
          let subSecStr = '';
          parseIfd(exifIfdOffset, (tag, type, count, valOffField, valOrOff) => {
            if (tag === 0x9003) origStr = readExifAscii(tiff, valOffField, count, valOrOff);
            if (tag === 0x9004) digiStr = readExifAscii(tiff, valOffField, count, valOrOff);
            if (tag === 0x9291) subSecStr = readExifAscii(tiff, valOffField, count, valOrOff);
            if (tag === 0xa002 && !meta.width) {
              meta.width = type === 3 ? readU16(tiff, valOffField, le) : valOrOff;
            }
            if (tag === 0xa003 && !meta.height) {
              meta.height = type === 3 ? readU16(tiff, valOffField, le) : valOrOff;
            }
          });

          const parsedTs =
            parseExifDateString(origStr) ??
            parseExifDateString(digiStr) ??
            parseExifDateString(modifyDateStr);
          if (parsedTs) {
            const subMs = subSecStr ? Number(`0.${subSecStr.replace(/\D/g, '')}`) * 1000 : 0;
            const cleanSub = Number.isFinite(subMs) ? Math.round(subMs) : 0;
            meta.captureTimestamp = parsedTs + cleanSub;
            meta.subSecTimeMs = cleanSub;
          }

          if (gpsIfdOffset > 0) {
            let latRef = 'N';
            let lonRef = 'E';
            let latNums: number[] = [];
            let lonNums: number[] = [];
            parseIfd(gpsIfdOffset, (tag, _type, count, valOffField, valOrOff) => {
              if (tag === 0x0001) latRef = readExifAscii(tiff, valOffField, count, valOrOff) || 'N';
              if (tag === 0x0003) lonRef = readExifAscii(tiff, valOffField, count, valOrOff) || 'E';
              if (tag === 0x0002 && count >= 3) latNums = readExifRationals(tiff, le, count, valOrOff);
              if (tag === 0x0004 && count >= 3) lonNums = readExifRationals(tiff, le, count, valOrOff);
            });
            const lat = dmsToDecimal(latNums, latRef);
            const lon = dmsToDecimal(lonNums, lonRef);
            if (lat !== undefined && lon !== undefined && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
              meta.latitude = lat;
              meta.longitude = lon;
              meta.placeName = resolveOfflinePlaceName(lat, lon);
            }
          }
        }
      }
    }

    offset += segLen;
  }

  return meta;
}

/**
 * Scans MP4/QuickTime `mvhd` box for Apple/MP4 UTC creation time (epoch 1904-01-01) and `©xyz` GPS atom.
 */
export function parseMp4Metadata(buf: Buffer): ExtractedMediaMetadata {
  const meta: ExtractedMediaMetadata = {};
  const mvhdIdx = buf.indexOf('mvhd');
  if (mvhdIdx >= 4 && mvhdIdx + 24 < buf.length) {
    const version = buf[mvhdIdx + 4];
    const EPOCH_1904_OFFSET_SEC = 2082844800;
    if (version === 0 && mvhdIdx + 24 <= buf.length) {
      const creationSec = buf.readUInt32BE(mvhdIdx + 8);
      const timescale = buf.readUInt32BE(mvhdIdx + 16);
      const durationUnits = buf.readUInt32BE(mvhdIdx + 20);
      const unixMs = (creationSec - EPOCH_1904_OFFSET_SEC) * 1000;
      if (isSaneTimestamp(unixMs)) meta.captureTimestamp = unixMs;
      if (timescale > 0 && durationUnits > 0) {
        meta.durationMs = Math.round((durationUnits / timescale) * 1000);
      }
    } else if (version === 1 && mvhdIdx + 36 <= buf.length) {
      const creationSec = Number(buf.readBigUInt64BE(mvhdIdx + 8));
      const timescale = buf.readUInt32BE(mvhdIdx + 24);
      const durationUnits = Number(buf.readBigUInt64BE(mvhdIdx + 28));
      const unixMs = (creationSec - EPOCH_1904_OFFSET_SEC) * 1000;
      if (isSaneTimestamp(unixMs)) meta.captureTimestamp = unixMs;
      if (timescale > 0 && durationUnits > 0) {
        meta.durationMs = Math.round((durationUnits / timescale) * 1000);
      }
    }
  }

  const xyzTag = Buffer.from([0xa9, 0x78, 0x79, 0x7a]); // ©xyz
  const xyzIdx = buf.indexOf(xyzTag);
  if (xyzIdx >= 0 && xyzIdx + 8 < buf.length) {
    const strLen = buf.readUInt16BE(xyzIdx + 4);
    const strStart = xyzIdx + 8;
    const strEnd = Math.min(buf.length, strStart + Math.min(strLen, 64));
    const coords = parseIso6709Location(buf.subarray(strStart, strEnd).toString('utf8'));
    if (coords) {
      meta.latitude = coords.lat;
      meta.longitude = coords.lon;
      meta.placeName = resolveOfflinePlaceName(coords.lat, coords.lon);
    }
  }

  return meta;
}

export function extractMediaMetadataFromBuffer(
  buf: Buffer,
  filename: string,
  mimeType: string
): ExtractedMediaMetadata {
  let meta: ExtractedMediaMetadata = {};
  const isJpeg =
    (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) ||
    /image\/jpe?g/i.test(mimeType) ||
    /\.jpe?g$/i.test(filename);
  const isPng = buf.length >= 24 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  const isVideo =
    mimeType.startsWith('video/') ||
    /\.(mp4|m4v|mov|webm|mkv|3gp)$/i.test(filename) ||
    buf.subarray(4, 8).toString('ascii') === 'ftyp';

  if (isJpeg) {
    meta = parseJpegMetadata(buf);
  } else if (isPng) {
    meta = {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  } else if (isVideo) {
    meta = parseMp4Metadata(buf);
  }

  if (!meta.captureTimestamp) {
    const fromName = parseTimestampFromFilename(filename);
    if (fromName) meta.captureTimestamp = fromName;
  }

  if (meta.latitude !== undefined && meta.longitude !== undefined && !meta.placeName) {
    meta.placeName = resolveOfflinePlaceName(meta.latitude, meta.longitude);
  }

  return meta;
}

export async function probeMediaWithFfprobe(filePath: string): Promise<ExtractedMediaMetadata> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout) as {
      format?: {
        duration?: string;
        tags?: Record<string, string>;
      };
      streams?: Array<{
        codec_type?: string;
        width?: number;
        height?: number;
        tags?: Record<string, string>;
      }>;
    };
    const meta: ExtractedMediaMetadata = {};
    const fmtTags = parsed.format?.tags ?? {};
    const creationRaw = fmtTags.creation_time || fmtTags['com.apple.quicktime.creationdate'];
    if (creationRaw) {
      const ts = Date.parse(creationRaw);
      if (isSaneTimestamp(ts)) meta.captureTimestamp = ts;
    }
    const locRaw = fmtTags.location || fmtTags['com.apple.quicktime.location.ISO6709'];
    if (locRaw) {
      const coords = parseIso6709Location(locRaw);
      if (coords) {
        meta.latitude = coords.lat;
        meta.longitude = coords.lon;
        meta.placeName = resolveOfflinePlaceName(coords.lat, coords.lon);
      }
    }
    const durSec = Number(parsed.format?.duration ?? 0);
    if (Number.isFinite(durSec) && durSec > 0) {
      meta.durationMs = Math.round(durSec * 1000);
    }
    const vStream = (parsed.streams ?? []).find((s) => s.codec_type === 'video');
    if (vStream?.width && vStream?.height) {
      meta.width = vStream.width;
      meta.height = vStream.height;
    }
    return meta;
  } catch {
    return {};
  }
}

/**
 * Groups consecutive photos captured within 2.5 seconds of each other into burst groups
 * (>= 3 items per burst) so Burst Animations can auto-discover them.
 */
export function assignBurstGroups(items: MediaItem[]): MediaItem[] {
  const photos = items
    .filter((i) => !i.isVideo && i.trashedAt === null)
    .sort((a, b) => a.captureTimestamp - b.captureTimestamp);

  const groupMap = new Map<string, string>();
  let run: MediaItem[] = [];

  const flushRun = () => {
    if (run.length >= 3) {
      const burstId = `burst_${run[0].captureTimestamp}_${run[0].dedupId.slice(0, 8)}`;
      for (const item of run) {
        groupMap.set(item.dedupId, burstId);
      }
    }
    run = [];
  };

  for (const photo of photos) {
    if (run.length === 0) {
      run.push(photo);
      continue;
    }
    const prev = run[run.length - 1];
    if (Math.abs(photo.captureTimestamp - prev.captureTimestamp) <= 2500) {
      run.push(photo);
    } else {
      flushRun();
      run.push(photo);
    }
  }
  flushRun();

  return items.map((item) => {
    const burst = groupMap.get(item.dedupId);
    if (burst) return { ...item, burstGroupId: burst };
    return item.burstGroupId ? { ...item, burstGroupId: undefined } : item;
  });
}
