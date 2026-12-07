import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { AiDirectorClip, AiDirectorEdl, MediaItem, VaultConfig } from '../types/vault';
import {
  buildDeterministicEdl,
  MUSIC_TRACKS,
  snapClipDurationToBeats,
  type TrackId,
} from '../utils/memories';

const execFileAsync = promisify(execFile);

export const DEFAULT_AI_BASE_URL = 'https://api.bluesminds.com/v1';
export const DEFAULT_AI_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';

export interface AiMetadataResult {
  category: string;
  caption: string;
  tags: string[];
  aestheticScore: number;
  is3DCapable: boolean;
  subjectBox: [number, number, number, number] | null;
  highlightStartMs: number;
  highlightEndMs: number;
}

export interface AiEndpointConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export function resolveAiEndpointConfig(cfg?: Partial<VaultConfig>): AiEndpointConfig {
  const apiKey = (cfg?.aiApiKey?.trim() || process.env.AI_API_KEY || '').trim();
  const baseUrl = (cfg?.aiApiBaseUrl?.trim() || process.env.AI_API_BASE_URL || DEFAULT_AI_BASE_URL)
    .replace(/\/+$/, '');
  const model = (cfg?.aiModel?.trim() || process.env.AI_MODEL || DEFAULT_AI_MODEL).trim();
  const enabled = cfg?.aiEnabled !== false && apiKey.length > 0;
  return { enabled, baseUrl, apiKey, model };
}

export function extractJsonFromModelText(rawContent: string): string {
  const trimmed = rawContent.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced && fenced[1]) return fenced[1].trim();
  const firstObj = trimmed.indexOf('{');
  const lastObj = trimmed.lastIndexOf('}');
  if (firstObj >= 0 && lastObj > firstObj) {
    return trimmed.slice(firstObj, lastObj + 1);
  }
  return trimmed;
}

async function callNemotronChat(
  endpoint: AiEndpointConfig,
  messages: unknown[],
  maxTokens = 1800
): Promise<{ content: string; model: string }> {
  if (!endpoint.apiKey) {
    throw new Error('AI API key is not configured. Add it in Sync & Settings > AI Studio Engine.');
  }
  const resp = await fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: endpoint.model,
      max_tokens: maxTokens,
      temperature: 0.2,
      messages,
    }),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Nemotron API HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }
  const data = JSON.parse(text) as {
    model?: string;
    choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content ?? '';
  if (!content.trim()) {
    throw new Error('Nemotron returned empty content (increase max_tokens if reasoning truncated output).');
  }
  return { content, model: data.model || endpoint.model };
}

/**
 * Samples up to 4 lightweight 384px JPEG keyframes from a temporary video file using FFmpeg
 * so Nemotron Omni can tag video scenes and locate the best 2.5-3.5s highlight window.
 */
export async function sampleVideoKeyframesFfmpeg(
  videoPath: string,
  tmpDir: string,
  durationMs: number
): Promise<Array<{ timestampMs: number; buffer: Buffer }>> {
  const durSec = durationMs > 1000 ? durationMs / 1000 : 10;
  const fractions = durSec <= 3 ? [0.2, 0.7] : [0.12, 0.38, 0.62, 0.85];
  const frames: Array<{ timestampMs: number; buffer: Buffer }> = [];
  fs.mkdirSync(tmpDir, { recursive: true });

  for (let i = 0; i < fractions.length; i++) {
    const sec = Math.max(0, Math.round(durSec * fractions[i] * 10) / 10);
    const outPath = path.join(tmpDir, `kf_${process.pid}_${Date.now()}_${i}.jpg`);
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-ss', String(sec), '-i', videoPath, '-vframes', '1', '-vf', 'scale=384:-1', '-q:v', '5', outPath],
        { timeout: 15_000 }
      );
      if (fs.existsSync(outPath)) {
        const buf = fs.readFileSync(outPath);
        if (buf.length > 0) {
          frames.push({ timestampMs: Math.round(sec * 1000), buffer: buf });
        }
      }
    } catch {
      // ignore frame failure
    } finally {
      try {
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      } catch {
        // ignore
      }
    }
  }
  return frames;
}

export async function generateMediaAiMetadata(
  frames: Array<{ timestampMs?: number; buffer: Buffer }>,
  mimeType: string,
  filename: string,
  options?: {
    config?: Partial<VaultConfig>;
    isVideo?: boolean;
    durationMs?: number;
    placeName?: string;
  }
): Promise<AiMetadataResult> {
  const endpoint = resolveAiEndpointConfig(options?.config);
  const safeMime = mimeType.startsWith('image/') && !mimeType.includes('svg') ? mimeType : 'image/jpeg';

  const contentParts: unknown[] = [
    {
      type: 'text',
      text: [
        `You are the private vision indexer for MAXXENDATA gallery.`,
        `Asset: "${filename}" | Type: ${options?.isVideo ? `VIDEO (${Math.round((options.durationMs ?? 0) / 1000)}s)` : 'PHOTO'}${options?.placeName ? ` | Location: ${options.placeName}` : ''}.`,
        options?.isVideo && frames.length > 1
          ? `Below are ${frames.length} sampled keyframes at timestamps: ${frames.map((f) => `${Math.round((f.timestampMs ?? 0) / 1000)}s`).join(', ')}. Choose the best 2500-3500ms highlight window.`
          : `Analyze this visual frame cleanly for semantic search, Memories highlight reels, and 3D parallax framing.`,
        `Return ONLY valid JSON with exact keys:`,
        `{"category":"1-2 word category like Travel, Night, Bike, Beach, Portrait, Street, Food, Nature","caption":"concise 1-sentence description","tags":["5 to 8 lowercase searchable tags"],"aestheticScore":0.82,"is3DCapable":true,"subjectBox":[0.25,0.2,0.5,0.6],"highlightStartMs":0,"highlightEndMs":3000}`,
      ].join('\n'),
    },
  ];

  for (const frame of frames.slice(0, 4)) {
    contentParts.push({
      type: 'image_url',
      image_url: {
        url: `data:${safeMime};base64,${frame.buffer.toString('base64')}`,
      },
    });
  }

  const { content } = await callNemotronChat(
    endpoint,
    [{ role: 'user', content: contentParts }],
    1800
  );

  const jsonStr = extractJsonFromModelText(content);
  const parsed = JSON.parse(jsonStr) as Partial<AiMetadataResult>;
  const score =
    typeof parsed.aestheticScore === 'number' && Number.isFinite(parsed.aestheticScore)
      ? Math.max(0, Math.min(1, parsed.aestheticScore))
      : 0.65;

  let subjectBox: [number, number, number, number] | null = null;
  if (Array.isArray(parsed.subjectBox) && parsed.subjectBox.length === 4) {
    const nums = parsed.subjectBox.map((n) => Math.max(0, Math.min(1, Number(n) || 0)));
    subjectBox = [nums[0], nums[1], Math.max(0.1, nums[2]), Math.max(0.1, nums[3])];
  }

  const hlStart =
    typeof parsed.highlightStartMs === 'number' && parsed.highlightStartMs >= 0
      ? Math.round(parsed.highlightStartMs)
      : 0;
  const hlEnd =
    typeof parsed.highlightEndMs === 'number' && parsed.highlightEndMs > hlStart
      ? Math.round(parsed.highlightEndMs)
      : hlStart + 3000;

  return {
    category: (parsed.category || 'Archive').trim().slice(0, 32),
    caption: (parsed.caption || `Indexed media asset ${filename}`).trim(),
    tags: Array.isArray(parsed.tags)
      ? parsed.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 10)
      : [],
    aestheticScore: score,
    is3DCapable: Boolean(parsed.is3DCapable),
    subjectBox,
    highlightStartMs: options?.isVideo ? hlStart : 0,
    highlightEndMs: options?.isVideo ? hlEnd : 0,
  };
}

export async function expandNaturalSearchQuery(
  config: Partial<VaultConfig>,
  userQuery: string,
  knownTags: string[]
): Promise<{ expandedTerms: string[]; wantVideo?: boolean; wantPhoto?: boolean }> {
  const endpoint = resolveAiEndpointConfig(config);
  if (!endpoint.enabled || !userQuery.trim()) {
    return {
      expandedTerms: userQuery
        .toLowerCase()
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2),
    };
  }

  try {
    const { content } = await callNemotronChat(
      endpoint,
      [
        {
          role: 'user',
          content: [
            `Expand this photo gallery natural search query into matching lowercase search keywords/synonyms from the gallery vocabulary.`,
            `Query: "${userQuery}"`,
            `Existing tags sample: ${knownTags.slice(0, 80).join(', ')}`,
            `Return ONLY JSON: {"expandedTerms":["word1","word2",...],"wantVideo":false,"wantPhoto":false}`,
          ].join('\n'),
        },
      ],
      900
    );
    const parsed = JSON.parse(extractJsonFromModelText(content)) as {
      expandedTerms?: string[];
      wantVideo?: boolean;
      wantPhoto?: boolean;
    };
    const terms = Array.isArray(parsed.expandedTerms)
      ? parsed.expandedTerms.map((t) => String(t).toLowerCase().trim()).filter(Boolean)
      : [];
    return {
      expandedTerms: terms.length > 0 ? terms : userQuery.toLowerCase().split(/\s+/).filter(Boolean),
      wantVideo: Boolean(parsed.wantVideo),
      wantPhoto: Boolean(parsed.wantPhoto),
    };
  } catch {
    return {
      expandedTerms: userQuery.toLowerCase().split(/\s+/).filter(Boolean),
    };
  }
}

export async function generateDirectorEdlWithNemotron(
  config: Partial<VaultConfig>,
  items: MediaItem[],
  options: { title?: string; prompt?: string; trackId?: TrackId }
): Promise<AiDirectorEdl> {
  const fallback = buildDeterministicEdl(items, options);
  const endpoint = resolveAiEndpointConfig(config);
  if (!endpoint.enabled || items.length === 0) return fallback;

  try {
    const compact = items.slice(0, 20).map((item) => ({
      dedupId: item.dedupId,
      type: item.isVideo ? 'video' : 'photo',
      date: new Date(item.captureTimestamp).toISOString().slice(0, 10),
      place: item.placeName || '',
      tags: item.aiTags.slice(0, 6),
      caption: item.aiCaption || item.originalFilename,
      score: item.aestheticScore ?? 0.6,
      is3D: Boolean(item.is3DCapable),
      isBurst: Boolean(item.burstGroupId),
      durationMs: item.durationMs,
      hlStart: item.highlightStartMs ?? 0,
      hlEnd: item.highlightEndMs ?? 3000,
    }));

    const { content } = await callNemotronChat(
      endpoint,
      [
        {
          role: 'user',
          content: [
            `You are an AI Highlight Film Director like Google Photos Creations.`,
            `User Prompt: "${options.prompt || 'Create an emotional highlight story reel'}"`,
            `Available Songs: song_sunflower (112 BPM sunny upbeat), song_walk_around (118 BPM travel vlog), song_colorful_flowers (96 BPM chill aesthetic sunset), song_warm_memories (84 BPM emotional piano), song_morning_lofi (86 BPM chill lofi), song_sweet_dreams (90 BPM dreamy soft), song_moonlight (82 BPM cinematic night/3D), song_sleeping_alone (98 BPM late night), song_heroic (128 BPM fast bike/hype beat), song_heroism (120 BPM epic mountains), song_christmas_stars (94 BPM cozy winter), song_halloween_night (116 BPM playful party), song_investigations (108 BPM quirky street), song_silly_intro (126 BPM snappy burst).`,
            `Select 6 to 15 best non-duplicate clips from this JSON list, sequence them cleanly, pick motion ("zoom_in","zoom_out","pan_left","pan_right","parallax_3d","burst_loop","video") & transition ("crossfade","beat_flash","zoom_cut","slide").`,
            `Items: ${JSON.stringify(compact)}`,
            `Return ONLY JSON: {"title":"Catchy 2-4 word title","subtitle":"Short subtitle","trackId":"song_sunflower","clips":[{"dedupId":"...","durationMs":2200,"trimStartMs":0,"trimEndMs":2200,"motion":"zoom_in","transition":"beat_flash","caption":""}]}`,
          ].join('\n'),
        },
      ],
      2000
    );

    const parsed = JSON.parse(extractJsonFromModelText(content)) as Partial<AiDirectorEdl>;
    const validMap = new Map(items.map((i) => [i.dedupId, i]));
    const trackId: TrackId =
      parsed.trackId && parsed.trackId in MUSIC_TRACKS
        ? (parsed.trackId as TrackId)
        : ((fallback.trackId in MUSIC_TRACKS ? fallback.trackId : 'song_sunflower') as TrackId);
    const track = MUSIC_TRACKS[trackId];

    const clips: AiDirectorClip[] = [];
    for (const raw of parsed.clips ?? []) {
      const match = raw?.dedupId ? validMap.get(raw.dedupId) : undefined;
      if (!match) continue;
      const snappedDur = snapClipDurationToBeats(Number(raw.durationMs) || 2400, track.bpm);
      const trimStart = match.isVideo ? Math.max(0, Number(raw.trimStartMs) || match.highlightStartMs || 0) : 0;
      clips.push({
        dedupId: match.dedupId,
        durationMs: snappedDur,
        trimStartMs: trimStart,
        trimEndMs: match.isVideo ? trimStart + snappedDur : 0,
        motion: match.isVideo
          ? 'video'
          : raw.motion && ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'parallax_3d', 'burst_loop'].includes(raw.motion)
            ? raw.motion
            : match.is3DCapable
              ? 'parallax_3d'
              : 'zoom_in',
        transition:
          raw.transition && ['crossfade', 'beat_flash', 'zoom_cut', 'slide'].includes(raw.transition)
            ? raw.transition
            : 'crossfade',
        caption: typeof raw.caption === 'string' && raw.caption ? raw.caption : match.aiCaption,
      });
    }

    if (clips.length === 0) return fallback;
    return {
      title: (parsed.title || fallback.title).trim().slice(0, 48),
      subtitle: (parsed.subtitle || fallback.subtitle).trim().slice(0, 72),
      trackId,
      totalDurationMs: clips.reduce((sum, c) => sum + c.durationMs, 0),
      clips,
    };
  } catch {
    return fallback;
  }
}

export async function testNemotronConnection(config: Partial<VaultConfig>): Promise<{
  ok: boolean;
  model: string;
  latencyMs: number;
  reply: string;
}> {
  const endpoint = resolveAiEndpointConfig(config);
  const start = Date.now();
  const { content, model } = await callNemotronChat(
    endpoint,
    [{ role: 'user', content: 'Reply ONLY as JSON: {"status":"ready"}' }],
    400
  );
  return {
    ok: true,
    model,
    latencyMs: Date.now() - start,
    reply: content.trim(),
  };
}
