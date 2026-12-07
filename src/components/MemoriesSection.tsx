import { useState } from 'react';
import { Film, History, Layers, Play, Sparkles, Wand2 } from 'lucide-react';
import { mediaThumbUrl } from '../api/vaultClient';
import type { MemoryCluster } from '../types/vault';

interface MemoriesSectionProps {
  memories: MemoryCluster[];
  onPlayMemory: (memory: MemoryCluster) => void;
  onGeneratePromptReel: (prompt: string) => Promise<void>;
  onRunAiIndexBatch: () => Promise<void>;
  onRunMetadataBackfill: () => Promise<void>;
  indexingAi: boolean;
  backfillingMeta: boolean;
  buildingReel: boolean;
  aiConfigured?: boolean;
  unindexedCount: number;
}

export function MemoriesSection({
  memories,
  onPlayMemory,
  onGeneratePromptReel,
  onRunAiIndexBatch,
  onRunMetadataBackfill,
  indexingAi,
  backfillingMeta,
  buildingReel,
  aiConfigured,
  unindexedCount,
}: MemoriesSectionProps) {
  const [prompt, setPrompt] = useState('');

  async function handlePromptSubmit(e: React.FormEvent) {
    e.preventDefault();
    const text = prompt.trim();
    if (!text) return;
    await onGeneratePromptReel(text);
  }

  return (
    <section className="rounded-2xl border border-white/15 bg-gradient-to-br from-[#0e0e11] via-[#09090b] to-black p-5 space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-white" />
            <h2 className="text-sm font-semibold text-white tracking-tight">
              AI Memories &amp; Highlight Studio
            </h2>
            <span className="rounded-full border border-white/20 bg-white/10 px-2 py-0.5 text-[10px] font-mono text-zinc-200">
              {aiConfigured ? 'Nemotron Omni Active' : 'Local Clustering'}
            </span>
          </div>
          <p className="text-xs text-zinc-400 mt-0.5">
            Instant story reels with EXIF dates, 3D parallax, burst loops &amp; your 14 bundled soundtracks.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={backfillingMeta}
            onClick={onRunMetadataBackfill}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#121215] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-[#1c1c21] disabled:opacity-50 cursor-pointer"
          >
            <History className="w-3.5 h-3.5 text-zinc-300" />
            <span>{backfillingMeta ? 'Scanning EXIF/GPS…' : 'Backfill Dates & GPS'}</span>
          </button>

          <button
            type="button"
            disabled={indexingAi}
            onClick={onRunAiIndexBatch}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/20 disabled:opacity-50 cursor-pointer"
          >
            <Wand2 className="w-3.5 h-3.5 text-white" />
            <span>
              {indexingAi
                ? 'Indexing with Nemotron…'
                : unindexedCount > 0
                  ? `AI Index Next 10 (${unindexedCount} left)`
                  : 'All Media AI Indexed'}
            </span>
          </button>
        </div>
      </div>

      <form onSubmit={handlePromptSubmit} className="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder='Prompt AI Director: "25s hype reel of night bike rides" or "emotional Goa trip recap"…'
          className="flex-1 rounded-xl border border-white/15 bg-black px-3.5 py-2 text-xs text-white placeholder-zinc-500 focus:border-white focus:outline-none"
        />
        <button
          type="submit"
          disabled={buildingReel || !prompt.trim()}
          className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-white px-4 py-2 text-xs font-semibold text-black hover:bg-zinc-200 disabled:opacity-50 transition-colors cursor-pointer shrink-0"
        >
          <Film className="w-3.5 h-3.5" />
          <span>{buildingReel ? 'Directing Reel…' : 'Create AI Highlight Reel'}</span>
        </button>
      </form>

      {memories.length > 0 && (
        <div className="flex gap-3 overflow-x-auto pb-1">
          {memories.map((mem) => (
            <button
              key={mem.id}
              type="button"
              onClick={() => onPlayMemory(mem)}
              className="group relative w-44 h-60 rounded-2xl border border-white/15 bg-black overflow-hidden shrink-0 text-left hover:border-white/55 transition-all cursor-pointer"
            >
              <img
                src={mediaThumbUrl(mem.coverDedupId)}
                alt={mem.title}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-black/92 via-black/30 to-black/20" />
              <div className="absolute top-2.5 left-2.5 right-2.5 flex items-center justify-between">
                <span className="inline-flex items-center gap-1 rounded-full bg-black/75 border border-white/20 px-2 py-0.5 text-[10px] font-medium text-zinc-100">
                  {mem.kind === 'burst' ? (
                    <Layers className="w-2.5 h-2.5 text-zinc-200" />
                  ) : (
                    <Sparkles className="w-2.5 h-2.5 text-white" />
                  )}
                  <span className="uppercase tracking-wide">
                    {mem.kind === 'cinematic_3d'
                      ? '3D'
                      : mem.kind === 'on_this_day'
                        ? 'Throwback'
                        : mem.kind}
                  </span>
                </span>
                <span className="w-7 h-7 rounded-full bg-white/20 backdrop-blur-sm flex items-center justify-center text-white">
                  <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                </span>
              </div>
              <div className="absolute bottom-3 left-3 right-3">
                <p className="text-[10px] font-mono text-zinc-300 mb-0.5 truncate">{mem.dateLabel}</p>
                <p className="text-sm font-semibold text-white leading-tight line-clamp-2">{mem.title}</p>
                <p className="text-[11px] text-zinc-400 truncate mt-0.5">{mem.subtitle}</p>
              </div>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
