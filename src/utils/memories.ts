import type { AiDirectorClip, AiDirectorEdl, MediaItem, MemoryCluster } from '../types/vault';

export type TrackId =
  | 'song_sunflower'
  | 'song_walk_around'
  | 'song_colorful_flowers'
  | 'song_warm_memories'
  | 'song_morning_lofi'
  | 'song_sweet_dreams'
  | 'song_moonlight'
  | 'song_sleeping_alone'
  | 'song_heroic'
  | 'song_heroism'
  | 'song_christmas_stars'
  | 'song_halloween_night'
  | 'song_investigations'
  | 'song_silly_intro'
  | 'sunny_trip'
  | 'chill_lofi'
  | 'night_drive'
  | 'cinematic_glow';

export interface MusicTrackSpec {
  id: TrackId;
  title: string;
  artist: string;
  vibe: string;
  bpm: number;
  durationMs: number;
  format: 'mp3' | 'wav';
  beatsMs: number[];
}

function buildBeats(bpm: number, durationMs: number): number[] {
  const step = Math.round(60000 / bpm);
  const beats: number[] = [];
  for (let t = 0; t <= durationMs; t += step) {
    beats.push(t);
  }
  return beats;
}

export const MUSIC_TRACKS: Record<TrackId, MusicTrackSpec> = {
  song_sunflower: {
    id: 'song_sunflower',
    title: 'Sunflower',
    artist: 'Sakura Girl',
    vibe: 'Sunny Upbeat Travel',
    bpm: 112,
    durationMs: 156000,
    format: 'mp3',
    beatsMs: buildBeats(112, 60000),
  },
  song_walk_around: {
    id: 'song_walk_around',
    title: 'Walk Around',
    artist: 'Roa Music',
    vibe: 'Tropical Roadtrip Vlog',
    bpm: 118,
    durationMs: 206800,
    format: 'mp3',
    beatsMs: buildBeats(118, 60000),
  },
  song_colorful_flowers: {
    id: 'song_colorful_flowers',
    title: 'Colorful Flowers',
    artist: 'Tokyo Music Walker',
    vibe: 'Aesthetic Sunset Chill',
    bpm: 96,
    durationMs: 243600,
    format: 'mp3',
    beatsMs: buildBeats(96, 60000),
  },
  song_warm_memories: {
    id: 'song_warm_memories',
    title: 'Warm Memories',
    artist: 'Keys of Moon',
    vibe: 'Emotional Piano Throwback',
    bpm: 84,
    durationMs: 126600,
    format: 'mp3',
    beatsMs: buildBeats(84, 60000),
  },
  song_morning_lofi: {
    id: 'song_morning_lofi',
    title: 'Morning Routine',
    artist: 'Ghostrifter / Lo-Fi',
    vibe: 'Chill Lo-Fi Everyday',
    bpm: 86,
    durationMs: 120100,
    format: 'mp3',
    beatsMs: buildBeats(86, 60000),
  },
  song_sweet_dreams: {
    id: 'song_sweet_dreams',
    title: 'Sweet Dreams',
    artist: 'BatchBug',
    vibe: 'Dreamy Soft Warmth',
    bpm: 90,
    durationMs: 127000,
    format: 'mp3',
    beatsMs: buildBeats(90, 60000),
  },
  song_moonlight: {
    id: 'song_moonlight',
    title: 'Moonlight',
    artist: 'Scott Buckley',
    vibe: 'Cinematic Night & Depth',
    bpm: 82,
    durationMs: 254300,
    format: 'mp3',
    beatsMs: buildBeats(82, 60000),
  },
  song_sleeping_alone: {
    id: 'song_sleeping_alone',
    title: 'Sleeping Alone',
    artist: 'Chosic Select',
    vibe: 'Late Night Mood',
    bpm: 98,
    durationMs: 119200,
    format: 'mp3',
    beatsMs: buildBeats(98, 60000),
  },
  song_heroic: {
    id: 'song_heroic',
    title: 'Heroic',
    artist: 'Chosic Select',
    vibe: 'Fast Action & Rides',
    bpm: 128,
    durationMs: 120000,
    format: 'mp3',
    beatsMs: buildBeats(128, 60000),
  },
  song_heroism: {
    id: 'song_heroism',
    title: 'Heroism',
    artist: 'MaxKoMusic',
    vibe: 'Epic Mountains & Panorama',
    bpm: 120,
    durationMs: 137000,
    format: 'mp3',
    beatsMs: buildBeats(120, 60000),
  },
  song_christmas_stars: {
    id: 'song_christmas_stars',
    title: 'Little Stars',
    artist: 'Chosic Select',
    vibe: 'Cozy Festive Winter',
    bpm: 94,
    durationMs: 127500,
    format: 'mp3',
    beatsMs: buildBeats(94, 60000),
  },
  song_halloween_night: {
    id: 'song_halloween_night',
    title: 'Kids Night',
    artist: 'Chosic Select',
    vibe: 'Playful Party',
    bpm: 116,
    durationMs: 126100,
    format: 'mp3',
    beatsMs: buildBeats(116, 60000),
  },
  song_investigations: {
    id: 'song_investigations',
    title: 'Investigations',
    artist: 'Kevin MacLeod',
    vibe: 'Quirky Street & Behind-the-Scenes',
    bpm: 108,
    durationMs: 93800,
    format: 'mp3',
    beatsMs: buildBeats(108, 60000),
  },
  song_silly_intro: {
    id: 'song_silly_intro',
    title: 'Silly Intro',
    artist: 'Alexander Nakarada',
    vibe: 'Fun Snappy Bursts',
    bpm: 126,
    durationMs: 24900,
    format: 'mp3',
    beatsMs: buildBeats(126, 25000),
  },
  sunny_trip: {
    id: 'sunny_trip',
    title: 'Golden Horizon (Synth)',
    artist: 'MAXXENDATA Synth',
    vibe: 'Upbeat Travel Synth',
    bpm: 116,
    durationMs: 24000,
    format: 'wav',
    beatsMs: buildBeats(116, 24000),
  },
  chill_lofi: {
    id: 'chill_lofi',
    title: 'Velvet Polaroid (Synth)',
    artist: 'MAXXENDATA Synth',
    vibe: 'Chill Lo-Fi Synth',
    bpm: 90,
    durationMs: 24000,
    format: 'wav',
    beatsMs: buildBeats(90, 24000),
  },
  night_drive: {
    id: 'night_drive',
    title: 'Midnight Neon (Synth)',
    artist: 'MAXXENDATA Synth',
    vibe: 'Fast Neon Synth',
    bpm: 124,
    durationMs: 24000,
    format: 'wav',
    beatsMs: buildBeats(124, 24000),
  },
  cinematic_glow: {
    id: 'cinematic_glow',
    title: 'Deep Focus (Synth)',
    artist: 'MAXXENDATA Synth',
    vibe: 'Cinematic Warmth Synth',
    bpm: 78,
    durationMs: 24000,
    format: 'wav',
    beatsMs: buildBeats(78, 24000),
  },
};

export function snapClipDurationToBeats(rawMs: number, bpm: number): number {
  const beatMs = 60000 / Math.max(60, bpm);
  const bars = Math.max(2, Math.round(rawMs / (beatMs * 2)) * 2);
  return Math.min(5000, Math.max(1400, Math.round(bars * beatMs)));
}

function formatDateSpan(startMs: number, endMs: number): string {
  const d1 = new Date(startMs);
  const d2 = new Date(endMs);
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' };
  const s1 = d1.toLocaleDateString('en-US', opts);
  const s2 = d2.toLocaleDateString('en-US', opts);
  return s1 === s2 ? s1 : `${d1.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${s2}`;
}

export function pickTrackForItems(items: MediaItem[], hint?: string): TrackId {
  const text = [
    hint ?? '',
    ...items.flatMap((i) => [...i.aiTags, i.aiCategory ?? '', i.aiCaption ?? '', i.placeName ?? '']),
  ]
    .join(' ')
    .toLowerCase();
  if (/bike|motorcycle|car|drift|hype|fast|action|sport|ride/.test(text)) return 'song_heroic';
  if (/mountain|alpine|epic|snow|leh|manali|hero/.test(text)) return 'song_heroism';
  if (/night|neon|moon|dark|evening|dusk/.test(text)) return 'song_moonlight';
  if (/christmas|winter|festive|tree|lights|holiday/.test(text)) return 'song_christmas_stars';
  if (/halloween|spooky|party|costume/.test(text)) return 'song_halloween_night';
  if (/beach|coast|trip|ocean|goa|travel|summer|sunny/.test(text)) return 'song_walk_around';
  if (/flower|garden|nature|sunset|aesthetic/.test(text)) return 'song_colorful_flowers';
  if (/portrait|family|memory|wedding|throwback/.test(text)) return 'song_warm_memories';
  if (/pet|dog|cat|funny|silly|burst/.test(text)) return 'song_silly_intro';
  return 'song_sunflower';
}

function rankBestItem(item: MediaItem): number {
  const score = item.aestheticScore ?? 0.55;
  const favBonus = item.favorite ? 0.25 : 0;
  const videoBonus = item.isVideo ? 0.08 : 0;
  const aiBonus = item.aiCaption ? 0.05 : 0;
  return score + favBonus + videoBonus + aiBonus;
}

export function buildMemoryClusters(allItems: MediaItem[], now = Date.now()): MemoryCluster[] {
  const active = allItems
    .filter((i) => i.trashedAt === null)
    .sort((a, b) => a.captureTimestamp - b.captureTimestamp);
  if (active.length === 0) return [];

  const clusters: MemoryCluster[] = [];
  const MAX_GAP_MS = 40 * 60 * 60 * 1000;

  let currentGroup: MediaItem[] = [];
  const tripGroups: MediaItem[][] = [];
  for (const item of active) {
    if (currentGroup.length === 0) {
      currentGroup.push(item);
      continue;
    }
    const prev = currentGroup[currentGroup.length - 1];
    const gap = Math.abs(item.captureTimestamp - prev.captureTimestamp);
    const samePlace =
      Boolean(item.placeName && prev.placeName) && item.placeName === prev.placeName;
    if (gap <= MAX_GAP_MS || (samePlace && gap <= 72 * 60 * 60 * 1000)) {
      currentGroup.push(item);
    } else {
      tripGroups.push(currentGroup);
      currentGroup = [item];
    }
  }
  if (currentGroup.length > 0) tripGroups.push(currentGroup);

  tripGroups
    .filter((g) => g.length >= 2)
    .sort((a, b) => b[b.length - 1].captureTimestamp - a[a.length - 1].captureTimestamp)
    .slice(0, 6)
    .forEach((group, idx) => {
      const sortedTop = [...group]
        .sort((a, b) => rankBestItem(b) - rankBestItem(a))
        .slice(0, 16)
        .sort((a, b) => a.captureTimestamp - b.captureTimestamp);
      const places = Array.from(
        new Set(group.map((g) => g.placeName?.split(',')[0]?.trim()).filter(Boolean))
      );
      const mainPlace = places[0];
      const topCategory = group.find((g) => g.aiCategory)?.aiCategory;
      const start = group[0].captureTimestamp;
      const end = group[group.length - 1].captureTimestamp;
      const title = mainPlace
        ? `Moments in ${mainPlace}`
        : topCategory
          ? `${topCategory} Collection`
          : `Timeline Story #${idx + 1}`;
      clusters.push({
        id: `trip_${start}_${sortedTop[0].dedupId.slice(0, 8)}`,
        kind: 'trip',
        title,
        subtitle: `${group.length} captured memories${mainPlace ? ` • ${mainPlace}` : ''}`,
        dateLabel: formatDateSpan(start, end),
        coverDedupId: sortedTop[0].dedupId,
        itemDedupIds: sortedTop.map((i) => i.dedupId),
        suggestedTrackId: pickTrackForItems(sortedTop, title),
        createdAt: now,
      });
    });

  const today = new Date(now);
  const tMonth = today.getMonth();
  const tDay = today.getDate();
  const onThisDay = active.filter((item) => {
    const dt = new Date(item.captureTimestamp);
    const daysOld = (now - item.captureTimestamp) / (24 * 60 * 60 * 1000);
    return daysOld >= 28 && dt.getMonth() === tMonth && Math.abs(dt.getDate() - tDay) <= 2;
  });
  if (onThisDay.length >= 1) {
    const cover = [...onThisDay].sort((a, b) => rankBestItem(b) - rankBestItem(a))[0];
    clusters.unshift({
      id: `otd_${tMonth + 1}_${tDay}`,
      kind: 'on_this_day',
      title: 'On This Day',
      subtitle: `${onThisDay.length} throwback moment(s)`,
      dateLabel: today.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      coverDedupId: cover.dedupId,
      itemDedupIds: onThisDay.slice(0, 16).map((i) => i.dedupId),
      suggestedTrackId: 'song_warm_memories',
      createdAt: now,
    });
  }

  const burstMap = new Map<string, MediaItem[]>();
  for (const item of active) {
    if (!item.burstGroupId) continue;
    const list = burstMap.get(item.burstGroupId) ?? [];
    list.push(item);
    burstMap.set(item.burstGroupId, list);
  }
  Array.from(burstMap.entries())
    .filter(([, list]) => list.length >= 3)
    .slice(0, 3)
    .forEach(([burstId, list], i) => {
      const sorted = [...list].sort((a, b) => a.captureTimestamp - b.captureTimestamp);
      clusters.push({
        id: burstId,
        kind: 'burst',
        title: `Burst Motion #${i + 1}`,
        subtitle: `${sorted.length} rapid frames • Instant Loop`,
        dateLabel: formatDateSpan(sorted[0].captureTimestamp, sorted[sorted.length - 1].captureTimestamp),
        coverDedupId: sorted[0].dedupId,
        itemDedupIds: sorted.map((x) => x.dedupId),
        suggestedTrackId: 'song_silly_intro',
        createdAt: now,
      });
    });

  const depthItems = active
    .filter((i) => !i.isVideo && (i.is3DCapable || (i.aestheticScore ?? 0) >= 0.72))
    .sort((a, b) => rankBestItem(b) - rankBestItem(a));
  if (depthItems.length >= 2) {
    const slice = depthItems.slice(0, 12);
    clusters.push({
      id: 'cinematic_3d_reel',
      kind: 'cinematic_3d',
      title: 'Cinematic 3D Depth',
      subtitle: `${slice.length} parallax showcase photos`,
      dateLabel: '3D Motion Effect',
      coverDedupId: slice[0].dedupId,
      itemDedupIds: slice.map((x) => x.dedupId),
      suggestedTrackId: 'song_moonlight',
      createdAt: now,
    });
  }

  if (clusters.length === 0 && active.length >= 1) {
    const top = [...active].sort((a, b) => rankBestItem(b) - rankBestItem(a)).slice(0, 15);
    clusters.push({
      id: 'vault_highlights',
      kind: 'theme',
      title: 'Vault Highlights',
      subtitle: `${top.length} curated moments`,
      dateLabel: formatDateSpan(
        Math.min(...top.map((i) => i.captureTimestamp)),
        Math.max(...top.map((i) => i.captureTimestamp))
      ),
      coverDedupId: top[0].dedupId,
      itemDedupIds: top.map((i) => i.dedupId),
      suggestedTrackId: pickTrackForItems(top),
      createdAt: now,
    });
  }

  return clusters;
}

export function buildDeterministicEdl(
  items: MediaItem[],
  options?: { title?: string; subtitle?: string; trackId?: TrackId; prompt?: string }
): AiDirectorEdl {
  const trackId = options?.trackId ?? pickTrackForItems(items, options?.prompt);
  const track = MUSIC_TRACKS[trackId] ?? MUSIC_TRACKS.song_sunflower;
  const sorted = [...items].sort((a, b) => a.captureTimestamp - b.captureTimestamp).slice(0, 18);

  const motions: AiDirectorClip['motion'][] = ['zoom_in', 'pan_left', 'zoom_out', 'pan_right'];
  const transitions: AiDirectorClip['transition'][] = ['crossfade', 'beat_flash', 'zoom_cut', 'slide'];

  const clips: AiDirectorClip[] = sorted.map((item, idx) => {
    if (item.burstGroupId) {
      return {
        dedupId: item.dedupId,
        durationMs: snapClipDurationToBeats(1600, track.bpm),
        trimStartMs: 0,
        trimEndMs: 0,
        motion: 'burst_loop',
        transition: 'beat_flash',
        caption: item.aiCaption,
      };
    }
    if (item.isVideo) {
      const start = Math.max(0, item.highlightStartMs ?? 0);
      const rawDur =
        item.highlightEndMs && item.highlightEndMs > start
          ? item.highlightEndMs - start
          : item.durationMs > 0
            ? Math.min(3500, item.durationMs)
            : 2800;
      const snapped = snapClipDurationToBeats(rawDur, track.bpm);
      return {
        dedupId: item.dedupId,
        durationMs: snapped,
        trimStartMs: start,
        trimEndMs: start + snapped,
        motion: 'video',
        transition: transitions[idx % transitions.length],
        caption: item.aiCaption,
      };
    }

    const use3d = Boolean(item.is3DCapable || (item.aestheticScore ?? 0) >= 0.72);
    return {
      dedupId: item.dedupId,
      durationMs: snapClipDurationToBeats(2400, track.bpm),
      trimStartMs: 0,
      trimEndMs: 0,
      motion: use3d ? 'parallax_3d' : motions[idx % motions.length],
      transition: idx === 0 ? 'crossfade' : transitions[idx % transitions.length],
      caption: item.aiCaption,
    };
  });

  const totalDurationMs = clips.reduce((acc, c) => acc + c.durationMs, 0);
  return {
    title: options?.title || 'MAXXENDATA Memory',
    subtitle: options?.subtitle || `${clips.length} moments • ${track.title}`,
    trackId: track.id,
    totalDurationMs,
    clips,
  };
}
