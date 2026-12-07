import crypto from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { AiDirectorEdl, MediaItem } from '../types/vault';
import type { TrackId } from '../utils/memories';
import { resolveTrackAudioBytes } from './audioSynth';
import { decryptMxdBuffer } from './crypto';
import { ingestWebPlaintext } from './ingest';
import type { VaultStore } from './store';

const execFileAsync = promisify(execFile);

/**
 * Renders a beat-synced 720x1280 MP4 highlight reel on Windows PC using ffmpeg.exe,
 * encrypts it as MXD1 right back into D:\MAXXENDATA (+ triggers HF sync), and cleans up tmp files.
 */
export async function renderAndVaultHighlightReel(
  store: VaultStore,
  edl: AiDirectorEdl
): Promise<MediaItem> {
  const masterKey = store.getMasterKey();
  const db = store.getDatabase();
  const itemMap = new Map(db.items.map((i) => [i.dedupId, i]));

  const workDir = path.join(store.tmpDir, `reel_${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const segmentPaths: string[] = [];
    const clips = edl.clips.filter((c) => itemMap.has(c.dedupId)).slice(0, 15);
    if (clips.length === 0) {
      throw new Error('No valid vault clips selected for highlight reel.');
    }

    for (let idx = 0; idx < clips.length; idx++) {
      const clip = clips[idx];
      const item = itemMap.get(clip.dedupId)!;
      const blobPath = store.blobPathFor(item.dedupId);
      if (!fs.existsSync(blobPath)) continue;

      const plaintext = decryptMxdBuffer(fs.readFileSync(blobPath), masterKey);
      const ext = item.isVideo ? 'mp4' : 'jpg';
      const srcPath = path.join(workDir, `src_${idx}.${ext}`);
      const segPath = path.join(workDir, `seg_${idx}.mp4`);
      fs.writeFileSync(srcPath, plaintext);

      const durSec = Math.max(1.2, Math.min(5.0, clip.durationMs / 1000)).toFixed(2);
      const frames = Math.max(30, Math.round(Number(durSec) * 30));

      if (item.isVideo) {
        const startSec = Math.max(0, clip.trimStartMs / 1000).toFixed(2);
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-ss',
            startSec,
            '-t',
            durSec,
            '-i',
            srcPath,
            '-vf',
            'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30,format=yuv420p',
            '-an',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '22',
            segPath,
          ],
          { timeout: 60_000 }
        );
      } else {
        const zoomExpr =
          clip.motion === 'zoom_out'
            ? `zoom='if(lte(zoom,1.0),1.16,max(1.0,zoom-0.0018))'`
            : clip.motion === 'parallax_3d'
              ? `zoom='min(zoom+0.0022,1.20)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`
              : `zoom='min(zoom+0.0016,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-loop',
            '1',
            '-i',
            srcPath,
            '-vf',
            `scale=1080:-1,crop='min(iw,1080)':'min(ih,1920)',zoompan=${zoomExpr}:d=${frames}:s=720x1280:fps=30,format=yuv420p`,
            '-t',
            durSec,
            '-an',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '22',
            segPath,
          ],
          { timeout: 60_000 }
        );
      }

      if (fs.existsSync(segPath) && fs.statSync(segPath).size > 0) {
        segmentPaths.push(segPath);
      }
    }

    if (segmentPaths.length === 0) {
      throw new Error('FFmpeg failed to render any highlight segments.');
    }

    const concatListPath = path.join(workDir, 'concat.txt');
    fs.writeFileSync(
      concatListPath,
      segmentPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8'
    );

    const audioData = resolveTrackAudioBytes(edl.trackId as TrackId);
    const musicInputPath = path.join(workDir, `music.${audioData.ext}`);
    fs.writeFileSync(musicInputPath, audioData.buffer);

    const safeTitle = edl.title.replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/\s+/g, '_') || 'Memory_Reel';
    const outMp4 = path.join(workDir, `${safeTitle}_${Date.now()}.mp4`);

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-stream_loop',
        '-1',
        '-i',
        musicInputPath,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-shortest',
        '-movflags',
        '+faststart',
        outMp4,
      ],
      { timeout: 120_000 }
    );

    const result = await ingestWebPlaintext(store, {
      plaintextPath: outMp4,
      originalFilename: `${safeTitle}.mp4`,
      mimeType: 'video/mp4',
      captureTimestamp: Date.now(),
      albums: ['AI Memories'],
      favorite: true,
      aiCategory: 'AI Reel',
      aiCaption: `${edl.title} — ${edl.subtitle}`,
      aiTags: ['ai-reel', 'memory', 'highlight', edl.trackId],
    });

    if ('duplicate' in result) return result.existing;
    return result.item;
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
