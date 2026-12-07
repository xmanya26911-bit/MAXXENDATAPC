import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Music,
  Pause,
  Play,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { mediaStreamUrl, trackAudioUrl, type MusicTrackMeta } from '../api/vaultClient';
import type { AiDirectorEdl, MediaItem } from '../types/vault';

interface MemoryPlayerModalProps {
  edl: AiDirectorEdl;
  itemsByDedup: Map<string, MediaItem>;
  tracks: Record<string, MusicTrackMeta>;
  onClose: () => void;
  onExportMp4: (edl: AiDirectorEdl) => Promise<void>;
}

export function MemoryPlayerModal({
  edl,
  itemsByDedup,
  tracks,
  onClose,
  onExportMp4,
}: MemoryPlayerModalProps) {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [selectedTrackId, setSelectedTrackId] = useState(edl.trackId || 'song_sunflower');
  const [exporting, setExporting] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const clips = useMemo(
    () => edl.clips.filter((c) => itemsByDedup.has(c.dedupId)),
    [edl.clips, itemsByDedup]
  );
  const currentClip = clips[index];
  const currentItem = currentClip ? itemsByDedup.get(currentClip.dedupId) : undefined;
  const activeTrack = tracks[selectedTrackId] ?? Object.values(tracks)[0];

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.muted = muted;
    if (paused) {
      audio.pause();
    } else {
      audio.play().catch(() => {});
    }
  }, [paused, muted, selectedTrackId]);

  useEffect(() => {
    if (paused || clips.length === 0 || !currentClip) return;
    const timer = setTimeout(() => {
      setIndex((prev) => (prev + 1) % clips.length);
    }, Math.max(1500, currentClip.durationMs));
    return () => clearTimeout(timer);
  }, [index, paused, clips.length, currentClip]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === ' ') {
        e.preventDefault();
        setPaused((p) => !p);
      }
      if (e.key === 'ArrowRight') setIndex((i) => (i + 1) % Math.max(1, clips.length));
      if (e.key === 'ArrowLeft') setIndex((i) => (i - 1 + Math.max(1, clips.length)) % Math.max(1, clips.length));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, clips.length]);

  if (!currentClip || !currentItem) return null;

  const is3d = currentClip.motion === 'parallax_3d' || currentItem.is3DCapable;

  async function handleExport() {
    setExporting(true);
    try {
      await onExportMp4({ ...edl, trackId: selectedTrackId });
    } finally {
      setExporting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Memory player: ${edl.title}`}
      className="fixed inset-0 z-50 bg-black/95 backdrop-blur-md flex items-center justify-center p-4"
    >
      <style>{`
        @keyframes mxdKenBurnsIn {
          0% { transform: scale(1.0) translate(0%, 0%); }
          100% { transform: scale(1.13) translate(-2%, -1.5%); }
        }
        @keyframes mxdKenBurnsOut {
          0% { transform: scale(1.14) translate(1.5%, 1%); }
          100% { transform: scale(1.0) translate(0%, 0%); }
        }
        @keyframes mxdParallax3D {
          0% { transform: perspective(900px) scale(1.04) rotateY(-2.2deg) translateZ(0px); }
          50% { transform: perspective(900px) scale(1.11) rotateY(1.8deg) translateY(-1.5%); }
          100% { transform: perspective(900px) scale(1.15) rotateY(0deg) translateZ(20px); }
        }
      `}</style>

      {activeTrack && (
        <audio
          ref={audioRef}
          key={selectedTrackId}
          src={trackAudioUrl(selectedTrackId, activeTrack.format)}
          autoPlay
          loop
        />
      )}

      <div className="relative w-full max-w-[440px] h-[86vh] max-h-[820px] rounded-3xl border border-white/15 bg-[#09090B] overflow-hidden shadow-2xl flex flex-col">
        {/* Top progress bars */}
        <div className="absolute top-3 left-3 right-3 z-20 flex gap-1">
          {clips.map((c, idx) => (
            <div key={`${c.dedupId}-${idx}`} className="flex-1 h-1 rounded-full bg-white/25 overflow-hidden">
              <div
                className={`h-full bg-white transition-all duration-300 ${
                  idx < index ? 'w-full' : idx === index ? 'w-full opacity-95' : 'w-0'
                }`}
              />
            </div>
          ))}
        </div>

        {/* Header */}
        <div className="absolute top-6 left-3.5 right-3.5 z-20 flex items-center justify-between gap-2">
          <div className="min-w-0 drop-shadow">
            <div className="flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-blue-300 shrink-0" />
              <h2 className="text-sm font-semibold text-white truncate">{edl.title}</h2>
            </div>
            <p className="text-[11px] text-zinc-200 truncate">
              {currentItem.placeName || new Date(currentItem.captureTimestamp).toLocaleDateString()}
              {is3d ? ' · 3D Depth' : ''}
              {currentItem.burstGroupId ? ' · Burst' : ''}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              className="p-2 rounded-full bg-black/50 text-white hover:bg-black/75 cursor-pointer"
              aria-label={muted ? 'Unmute music' : 'Mute music'}
            >
              {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              className="p-2 rounded-full bg-black/50 text-white hover:bg-black/75 cursor-pointer"
              aria-label={paused ? 'Play story' : 'Pause story'}
            >
              {paused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-full bg-black/50 text-white hover:bg-black/75 cursor-pointer"
              aria-label="Close memory player"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Visual Canvas */}
        <div className="relative flex-1 bg-black overflow-hidden flex items-center justify-center">
          {currentItem.isVideo ? (
            <video
              key={`${currentItem.dedupId}-${index}`}
              src={mediaStreamUrl(currentItem.dedupId)}
              autoPlay
              muted
              playsInline
              loop
              className="w-full h-full object-cover"
            />
          ) : (
            <img
              key={`${currentItem.dedupId}-${index}`}
              src={mediaStreamUrl(currentItem.dedupId)}
              alt={currentItem.aiCaption || currentItem.originalFilename}
              referrerPolicy="no-referrer"
              style={{
                animation: is3d
                  ? `mxdParallax3D ${Math.max(2, currentClip.durationMs / 1000)}s ease-in-out infinite alternate`
                  : currentClip.motion === 'zoom_out'
                    ? `mxdKenBurnsOut ${Math.max(2, currentClip.durationMs / 1000)}s ease-out forwards`
                    : `mxdKenBurnsIn ${Math.max(2, currentClip.durationMs / 1000)}s ease-out forwards`,
              }}
              className="w-full h-full object-cover"
            />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-transparent to-black/50 pointer-events-none" />

          {/* Left/Right tap targets */}
          <button
            type="button"
            aria-label="Previous clip"
            onClick={() => setIndex((i) => (i - 1 + clips.length) % clips.length)}
            className="absolute inset-y-16 left-0 w-1/4 flex items-center justify-start pl-2 text-white/0 hover:text-white/70 transition-colors cursor-pointer"
          >
            <ChevronLeft className="w-6 h-6" />
          </button>
          <button
            type="button"
            aria-label="Next clip"
            onClick={() => setIndex((i) => (i + 1) % clips.length)}
            className="absolute inset-y-16 right-0 w-1/4 flex items-center justify-end pr-2 text-white/0 hover:text-white/70 transition-colors cursor-pointer"
          >
            <ChevronRight className="w-6 h-6" />
          </button>
        </div>

        {/* Bottom caption + Music picker + Export MP4 */}
        <div className="relative z-20 bg-[#0d0d12]/95 border-t border-white/10 p-3.5 space-y-2.5">
          {(currentClip.caption || currentItem.aiCaption) && (
            <p className="text-xs text-zinc-200 line-clamp-2">
              {currentClip.caption || currentItem.aiCaption}
            </p>
          )}
          <div className="flex items-center gap-2">
            <Music className="w-3.5 h-3.5 text-blue-400 shrink-0" />
            <select
              aria-label="Select soundtrack"
              value={selectedTrackId}
              onChange={(e) => setSelectedTrackId(e.target.value)}
              className="flex-1 rounded-lg border border-[#27272A] bg-[#14141A] px-2.5 py-1.5 text-xs text-zinc-100 focus:border-blue-500 focus:outline-none"
            >
              {Object.values(tracks).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} — {t.artist} ({t.bpm} BPM)
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={exporting}
              onClick={handleExport}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{exporting ? 'Rendering MP4…' : 'Save Reel MP4'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
