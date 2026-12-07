import fs from 'fs';
import { resolveAppAssetPath } from './paths';
import { MUSIC_TRACKS, type TrackId } from '../utils/memories';

const SAMPLE_RATE = 22050;

function synthSample(t: number, freq: number, wave: 'sine' | 'tri' | 'saw'): number {
  if (freq <= 0) return 0;
  const phase = (t * freq) % 1;
  switch (wave) {
    case 'sine':
      return Math.sin(2 * Math.PI * t * freq);
    case 'tri':
      return 1 - 4 * Math.abs(Math.round(phase - 0.25) - (phase - 0.25));
    case 'saw':
      return 2 * (phase - Math.floor(phase + 0.5));
  }
}

/**
 * Generates a clean 16-bit PCM WAV loop synced to MUSIC_TRACKS[trackId].bpm.
 * 100% procedural & royalty-free for offline Memories playback & FFmpeg/Media3 video muxing.
 */
export function buildWavBufferForTrack(trackId: TrackId): Buffer {
  const spec = MUSIC_TRACKS[trackId] ?? MUSIC_TRACKS.sunny_trip;
  const numSamples = Math.floor((spec.durationMs / 1000) * SAMPLE_RATE);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM header size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  const chords: Record<'sunny_trip' | 'chill_lofi' | 'night_drive' | 'cinematic_glow', number[][]> = {
    sunny_trip: [
      [261.63, 329.63, 392.0, 493.88],
      [220.0, 261.63, 329.63, 392.0],
      [174.61, 220.0, 261.63, 349.23],
      [196.0, 246.94, 293.66, 392.0],
    ],
    chill_lofi: [
      [220.0, 261.63, 329.63, 392.0],
      [174.61, 220.0, 261.63, 329.63],
      [196.0, 246.94, 293.66, 349.23],
      [164.81, 196.0, 246.94, 293.66],
    ],
    night_drive: [
      [146.83, 220.0, 261.63, 329.63],
      [130.81, 196.0, 246.94, 293.66],
      [116.54, 174.61, 220.0, 261.63],
      [130.81, 196.0, 220.0, 293.66],
    ],
    cinematic_glow: [
      [196.0, 293.66, 392.0, 493.88],
      [164.81, 246.94, 329.63, 440.0],
      [174.61, 261.63, 349.23, 440.0],
      [146.83, 220.0, 293.66, 392.0],
    ],
  };

  const synthKey =
    trackId in chords ? (trackId as keyof typeof chords) : 'sunny_trip';
  const chordProg = chords[synthKey];
  const beatDurSec = 60 / spec.bpm;

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    const beatFloat = t / beatDurSec;
    const beatIdx = Math.floor(beatFloat);
    const beatFrac = beatFloat - beatIdx;
    const chordIdx = Math.floor(beatIdx / 4) % chordProg.length;
    const chord = chordProg[chordIdx];

    // Warm pad / arpeggio chord voice
    let chordSig = 0;
    for (let k = 0; k < chord.length; k++) {
      chordSig += synthSample(t, chord[k], trackId === 'night_drive' ? 'tri' : 'sine');
    }
    chordSig /= chord.length;

    // Gentle pluck note synced to eighth/quarter beats
    const arpNote = chord[beatIdx % chord.length] * (trackId === 'cinematic_glow' ? 1 : 2);
    const pluckEnv = Math.exp(-beatFrac * 5.2);
    const pluckSig = synthSample(t, arpNote, 'tri') * pluckEnv * 0.25;

    // Kick drum transient on beats 0 & 2, soft hat pulse on offbeats
    let drum = 0;
    if (trackId !== 'cinematic_glow') {
      const isKick = beatIdx % 2 === 0;
      const kickEnv = isKick ? Math.exp(-beatFrac * 18) : 0;
      const kickPitch = 52 + 85 * Math.exp(-beatFrac * 24);
      drum += Math.sin(2 * Math.PI * kickPitch * (beatFrac * beatDurSec)) * kickEnv * 0.42;

      if (beatIdx % 2 === 1 && beatFrac < 0.2) {
        const hatEnv = Math.exp(-beatFrac * 35);
        drum += (((i * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5) * hatEnv * 0.14;
      }
    }

    // Smooth fade-in and fade-out at track boundaries for seamless looping
    const edgeFade = Math.min(1, t / 0.15, (spec.durationMs / 1000 - t) / 0.25);
    const mixed = (chordSig * 0.32 + pluckSig + drum) * Math.max(0, edgeFade);
    const clamped = Math.max(-0.92, Math.min(0.92, mixed));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }

  return buf;
}

/**
 * Loads the bundled real MP3 track (decoding assets/audio_b64/*.mp3.b64 on demand if needed)
 * and falls back cleanly to procedural PCM WAV if absent.
 */
export function resolveTrackAudioBytes(trackId: TrackId): {
  buffer: Buffer;
  ext: 'mp3' | 'wav';
  contentType: string;
} {
  const cleanId: TrackId = trackId in MUSIC_TRACKS ? trackId : 'song_sunflower';
  const mp3Path = resolveAppAssetPath('assets', 'audio', `${cleanId}.mp3`);
  if (fs.existsSync(mp3Path)) {
    return { buffer: fs.readFileSync(mp3Path), ext: 'mp3', contentType: 'audio/mpeg' };
  }
  const b64Path = resolveAppAssetPath('assets', 'audio_b64', `${cleanId}.mp3.b64`);
  if (fs.existsSync(b64Path)) {
    const decoded = Buffer.from(fs.readFileSync(b64Path, 'ascii'), 'base64');
    try {
      const targetDir = mp3Path.slice(0, Math.max(mp3Path.lastIndexOf('/'), mp3Path.lastIndexOf('\\')));
      if (targetDir) fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(mp3Path, decoded);
    } catch {
      // non-fatal read-only disk fallback
    }
    return { buffer: decoded, ext: 'mp3', contentType: 'audio/mpeg' };
  }
  return {
    buffer: buildWavBufferForTrack(cleanId),
    ext: 'wav',
    contentType: 'audio/wav',
  };
}
