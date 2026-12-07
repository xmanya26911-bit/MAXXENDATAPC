import { useState } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import { mediaThumbUrl } from '../api/vaultClient';
import type { MediaItem } from '../types/vault';
import { daysUntilPurge, formatBytes } from '../utils/vaultHelpers';

interface TrashViewProps {
  items: MediaItem[];
  onRestore: (item: MediaItem) => Promise<void>;
  onPurgePermanent: (item: MediaItem) => Promise<void>;
  onEmptyTrash?: () => Promise<void>;
}

export function TrashView({ items, onRestore, onPurgePermanent, onEmptyTrash }: TrashViewProps) {
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [emptying, setEmptying] = useState(false);

  async function handleEmpty() {
    if (!onEmptyTrash) return;
    setEmptying(true);
    try {
      await onEmptyTrash();
    } finally {
      setEmptying(false);
      setConfirmEmpty(false);
    }
  }

  return (
    <div className="w-full space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-white tracking-tight">
            Safe Non-Destructive Trash (60-Day Recovery)
          </h2>
          <p className="text-sm text-zinc-400 mt-1">
            Purge permanently deletes encrypted items from PC D:\MAXXENDATA, Hugging Face Bucket, and paired Phones.
          </p>
        </div>
        {items.length > 0 && onEmptyTrash && (
          <div className="flex items-center gap-2 shrink-0">
            {!confirmEmpty ? (
              <button
                type="button"
                disabled={emptying}
                onClick={() => setConfirmEmpty(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-950/30 px-3.5 py-2 text-xs font-medium text-red-200 hover:bg-red-950/50 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Empty Trash Everywhere ({items.length})</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={emptying}
                  onClick={handleEmpty}
                  className="rounded-lg bg-red-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50 cursor-pointer"
                >
                  {emptying ? 'Purging Everywhere…' : 'Confirm Purge All'}
                </button>
                <button
                  type="button"
                  disabled={emptying}
                  onClick={() => setConfirmEmpty(false)}
                  className="rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-2 text-xs font-medium text-zinc-200 cursor-pointer"
                >
                  Cancel
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {items.length === 0 ? (
        <div className="rounded-2xl border border-[#27272A] bg-[#121216] p-12 text-center">
          <Trash2 className="w-9 h-9 text-zinc-500 mx-auto mb-3" />
          <h3 className="text-base font-medium text-white">Trash is empty</h3>
          <p className="text-xs text-zinc-400 mt-1">
            Items moved to Trash stay safe for 60 days and can be restored with one click.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {items.map((item) => {
            const daysLeft = daysUntilPurge(item.purgeAt);
            return (
              <div
                key={item.dedupId}
                className="rounded-xl border border-[#27272A] bg-[#121216] overflow-hidden flex flex-col"
              >
                <div className="relative aspect-[16/10] bg-[#09090B]">
                  <img
                    src={mediaThumbUrl(item.dedupId)}
                    alt={item.originalFilename}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover opacity-75"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/25 to-transparent" />
                  <div className="absolute bottom-2.5 left-3 right-3">
                    <p className="text-sm font-medium text-white truncate">{item.originalFilename}</p>
                    <p className="text-xs text-amber-300 font-mono">
                      {daysLeft} {daysLeft === 1 ? 'day' : 'days'} left before purge · {formatBytes(item.originalSizeBytes)}
                    </p>
                  </div>
                </div>
                <div className="p-3 flex items-center gap-2 border-t border-[#27272A]">
                  <button
                    type="button"
                    onClick={() => onRestore(item)}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600/20 border border-blue-500/30 px-3 py-1.5 text-xs font-medium text-blue-200 hover:bg-blue-600/30 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Restore</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onPurgePermanent(item)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-500/30 bg-red-950/25 px-3 py-1.5 text-xs font-medium text-red-300 hover:bg-red-950/45 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Purge</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}