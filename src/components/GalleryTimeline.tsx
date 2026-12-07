import { useEffect, useState } from 'react';
import {
  Check,
  CheckSquare,
  CloudDownload,
  Film,
  Heart,
  Image as ImageIcon,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { mediaThumbUrl } from '../api/vaultClient';
import type { EnvironmentMode, MediaItem } from '../types/vault';
import { formatBytes, groupItemsByMonthYear } from '../utils/vaultHelpers';
import { ShieldBadgeRow } from './ShieldBadgeRow';

interface GalleryTimelineProps {
  items: MediaItem[];
  environment: EnvironmentMode;
  onSelect: (item: MediaItem) => void;
  onToggleFavorite: (item: MediaItem) => void;
  onDeleteBatch?: (items: MediaItem[]) => Promise<void>;
  onCreateReelBatch?: (items: MediaItem[]) => Promise<void>;
  onTriggerUpload: () => void;
  onImportSamples: () => void;
  importingSamples: boolean;
  hfConfigured?: boolean;
  onRestoreFromHf?: () => void;
  restoringHf?: boolean;
}

function MediaCardThumb({ item }: { item: MediaItem }) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center bg-[#141419] text-zinc-500 p-4 text-center">
        {item.isVideo ? (
          <Film className="w-8 h-8 mb-2 text-zinc-400" />
        ) : (
          <ImageIcon className="w-8 h-8 mb-2 text-zinc-400" />
        )}
        <span className="text-xs font-medium text-zinc-300 truncate max-w-full">
          {item.originalFilename}
        </span>
      </div>
    );
  }

  return (
    <img
      src={mediaThumbUrl(item.dedupId)}
      alt={item.aiCaption || item.originalFilename}
      referrerPolicy="no-referrer"
      loading="lazy"
      onError={() => setFailed(true)}
      className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
    />
  );
}

export function GalleryTimeline({
  items,
  environment,
  onSelect,
  onToggleFavorite,
  onDeleteBatch,
  onCreateReelBatch,
  onTriggerUpload,
  onImportSamples,
  importingSamples,
  hfConfigured,
  onRestoreFromHf,
  restoringHf,
}: GalleryTimelineProps) {
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [deletingBatch, setDeletingBatch] = useState(false);

  useEffect(() => {
    const valid = new Set(items.map((i) => i.dedupId));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set(Array.from(prev).filter((id) => valid.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  function toggleSelection(dedupId: string) {
    setConfirmBatchDelete(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(dedupId)) {
        next.delete(dedupId);
      } else {
        next.add(dedupId);
      }
      return next;
    });
  }

  function exitSelectionMode() {
    setSelectionMode(false);
    setSelectedIds(new Set());
    setConfirmBatchDelete(false);
  }

  async function handleConfirmBatchDelete() {
    if (!onDeleteBatch || selectedIds.size === 0) return;
    setDeletingBatch(true);
    try {
      const chosen = items.filter((i) => selectedIds.has(i.dedupId));
      await onDeleteBatch(chosen);
      exitSelectionMode();
    } finally {
      setDeletingBatch(false);
    }
  }

  const groups = groupItemsByMonthYear(items);

  if (groups.length === 0) {
    return (
      <div className="border border-[#27272A] bg-[#121216] rounded-2xl p-12 text-center max-w-xl mx-auto my-12">
        <div className="w-12 h-12 rounded-xl bg-[#1A1A20] border border-[#27272A] flex items-center justify-center mx-auto mb-4 text-zinc-400">
          <ImageIcon className="w-6 h-6" />
        </div>
        <h2 className="text-lg font-semibold text-white mb-2">No encrypted media matches</h2>
        <p className="text-sm text-zinc-400 mb-6">
          Upload photos or 4K videos to encrypt them with AES-256-GCM (<span className="font-mono">MXD1</span>), pull existing encrypted items from your Hugging Face Bucket, or import sample photographs.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          {hfConfigured && onRestoreFromHf && (
            <button
              type="button"
              disabled={restoringHf}
              onClick={onRestoreFromHf}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <CloudDownload className="w-4 h-4" />
              <span>{restoringHf ? 'Pulling from HF Bucket...' : 'Pull from HF Bucket'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onTriggerUpload}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 transition-colors cursor-pointer"
          >
            <Upload className="w-4 h-4" />
            <span>Upload Media</span>
          </button>
          <button
            type="button"
            disabled={importingSamples}
            onClick={onImportSamples}
            className="inline-flex items-center gap-2 rounded-lg border border-[#27272A] bg-[#1A1A20] px-4 py-2 text-sm font-medium text-zinc-200 hover:bg-[#23232B] disabled:opacity-50 transition-colors cursor-pointer"
          >
            <Sparkles className="w-4 h-4 text-amber-400" />
            <span>{importingSamples ? 'Encrypting Samples...' : 'Load 4 Sample Photos'}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {onDeleteBatch && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#27272A] bg-[#121216] px-4 py-2.5 text-xs">
          {!selectionMode ? (
            <>
              <span className="text-zinc-400">
                Select multiple photos or videos to delete them across PC, Hugging Face Bucket &amp; Phone at once.
              </span>
              <button
                type="button"
                onClick={() => setSelectionMode(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-1.5 font-medium text-zinc-200 hover:bg-[#22222A] cursor-pointer"
              >
                <CheckSquare className="w-3.5 h-3.5 text-blue-400" />
                <span>Select Photos / Videos</span>
              </button>
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-white">{selectedIds.size} selected</span>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmBatchDelete(false);
                    setSelectedIds(new Set(items.map((i) => i.dedupId)));
                  }}
                  className="rounded-md border border-[#27272A] bg-[#1A1A20] px-2.5 py-1 text-zinc-200 hover:bg-[#23232B] cursor-pointer"
                >
                  Select All ({items.length})
                </button>
                <button
                  type="button"
                  onClick={exitSelectionMode}
                  className="inline-flex items-center gap-1 rounded-md border border-[#27272A] bg-[#1A1A20] px-2.5 py-1 text-zinc-300 hover:text-white cursor-pointer"
                >
                  <X className="w-3 h-3" />
                  <span>Cancel</span>
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {selectedIds.size > 0 && onCreateReelBatch && (
                  <button
                    type="button"
                    disabled={deletingBatch}
                    onClick={async () => {
                      const chosen = items.filter((i) => selectedIds.has(i.dedupId));
                      await onCreateReelBatch(chosen);
                      exitSelectionMode();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/40 bg-blue-600/20 px-3 py-1.5 font-medium text-blue-200 hover:bg-blue-600/35 cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Create AI Reel ({selectedIds.size})</span>
                  </button>
                )}
                {selectedIds.size > 0 && !confirmBatchDelete && (
                  <button
                    type="button"
                    disabled={deletingBatch}
                    onClick={() => setConfirmBatchDelete(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-950/30 px-3 py-1.5 font-medium text-red-200 hover:bg-red-950/50 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete Everywhere ({selectedIds.size})</span>
                  </button>
                )}
                {confirmBatchDelete && (
                  <>
                    <span className="text-red-300 font-medium">
                      Erase {selectedIds.size} item(s) from PC, HF &amp; Phone?
                    </span>
                    <button
                      type="button"
                      disabled={deletingBatch}
                      onClick={handleConfirmBatchDelete}
                      className="rounded-lg bg-red-600 px-3 py-1.5 font-medium text-white hover:bg-red-500 disabled:opacity-50 cursor-pointer"
                    >
                      {deletingBatch ? 'Deleting…' : 'Confirm Delete All'}
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {groups.map((group) => (
        <section key={group.key} aria-labelledby={`month-${group.key}`}>
          <div className="flex items-baseline justify-between border-b border-[#27272A] pb-2.5 mb-4">
            <h2 id={`month-${group.key}`} className="text-lg font-semibold text-white tracking-tight">
              {group.label}
            </h2>
            <span className="text-xs font-mono text-zinc-400 tabular-nums">
              {group.items.length} {group.items.length === 1 ? 'item' : 'items'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {group.items.map((item) => {
              const isSelected = selectedIds.has(item.dedupId);
              return (
              <article
                key={item.dedupId}
                className={`group relative rounded-xl border overflow-hidden flex flex-col bg-[#121216] transition-colors ${
                  isSelected ? 'border-blue-500 ring-2 ring-blue-500/40' : 'border-[#27272A]'
                }`}
              >
                <div className="relative aspect-[4/3] bg-[#09090B] overflow-hidden">
                  <button
                    type="button"
                    onClick={() => (selectionMode ? toggleSelection(item.dedupId) : onSelect(item))}
                    aria-label={selectionMode ? `Toggle select ${item.originalFilename}` : `Inspect ${item.originalFilename}`}
                    className="w-full h-full block text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                  >
                    <MediaCardThumb item={item} />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent opacity-80 group-hover:opacity-95 transition-opacity" />
                  </button>

                  {selectionMode ? (
                    <div className="absolute top-2.5 left-2.5 pointer-events-none">
                      <span
                        className={`inline-flex items-center justify-center w-6 h-6 rounded-full border text-white ${
                          isSelected
                            ? 'bg-blue-600 border-blue-400'
                            : 'bg-black/60 border-zinc-400/70'
                        }`}
                      >
                        {isSelected && <Check className="w-3.5 h-3.5" />}
                      </span>
                    </div>
                  ) : (
                    <div className="absolute top-2.5 left-2.5 pointer-events-none">
                      <ShieldBadgeRow
                        phoneSynced={item.phoneSynced}
                        pcSynced={item.pcSynced}
                        hfSynced={item.hfSynced}
                        environment={environment}
                        compact
                      />
                    </div>
                  )}

                  <div className="absolute top-2.5 right-2.5 flex items-center gap-1.5">
                    {item.integrityStatus === 'corrupted' || item.integrityStatus === 'missing' ? (
                      <span
                        title="Integrity check flagged file"
                        className="inline-flex items-center gap-1 rounded-md bg-red-950/90 border border-red-500/40 px-1.5 py-0.5 text-[11px] font-medium text-red-200"
                      >
                        <ShieldAlert className="w-3 h-3" />
                        <span>Alert</span>
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleFavorite(item);
                      }}
                      aria-label={
                        item.favorite
                          ? `Remove ${item.originalFilename} from favorites`
                          : `Favorite ${item.originalFilename}`
                      }
                      className={`p-1.5 rounded-lg border transition-colors cursor-pointer ${
                        item.favorite
                          ? 'bg-rose-600/90 border-rose-400/40 text-white'
                          : 'bg-[#09090B]/75 border-[#27272A] text-zinc-300 hover:text-white'
                      }`}
                    >
                      <Heart className={`w-3.5 h-3.5 ${item.favorite ? 'fill-current' : ''}`} />
                    </button>
                  </div>

                  {item.isVideo && (
                    <span className="absolute bottom-2.5 right-2.5 inline-flex items-center gap-1 rounded-md bg-[#09090B]/85 border border-[#27272A] px-2 py-0.5 text-[11px] font-mono text-zinc-200 pointer-events-none">
                      <Film className="w-3 h-3 text-blue-400" />
                      <span>VIDEO</span>
                    </span>
                  )}
                  {!item.isVideo && (item.is3DCapable || item.burstGroupId) && (
                    <span className="absolute bottom-2.5 right-2.5 inline-flex items-center gap-1 rounded-md bg-[#09090B]/85 border border-[#27272A] px-2 py-0.5 text-[10px] font-mono text-blue-300 pointer-events-none">
                      <span>{item.burstGroupId ? 'BURST' : '3D'}</span>
                    </span>
                  )}

                  <div className="absolute bottom-2.5 left-3 right-16 pointer-events-none">
                    <p className="text-sm font-medium text-white truncate">{item.originalFilename}</p>
                    <p className="text-xs text-zinc-300 flex items-center gap-1.5 truncate">
                      <span>{new Date(item.captureTimestamp).toLocaleDateString()}</span>
                      {item.placeName && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-blue-200 truncate">{item.placeName}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{formatBytes(item.originalSizeBytes)}</span>
                    </p>
                  </div>
                </div>

                <div className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs text-zinc-400 border-t border-[#27272A]/80">
                  <div className="truncate">
                    {item.aiCategory ? (
                      <span className="text-zinc-200 font-medium">{item.aiCategory}</span>
                    ) : (
                      <span>{item.isVideo ? 'Encrypted Video' : 'Encrypted Photo'}</span>
                    )}
                    {item.albums.length > 0 && (
                      <>
                        <span className="mx-1.5" aria-hidden="true">·</span>
                        <span className="text-zinc-400">{item.albums[0]}</span>
                      </>
                    )}
                  </div>
                  <span className="font-mono text-[11px] text-zinc-500 shrink-0">MXD1</span>
                </div>
              </article>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
