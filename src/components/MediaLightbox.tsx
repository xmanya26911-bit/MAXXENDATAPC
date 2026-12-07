import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FolderPlus,
  Heart,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { mediaStreamUrl, runAiTagging } from '../api/vaultClient';
import type { EnvironmentMode, MediaItem } from '../types/vault';
import { formatBytes } from '../utils/vaultHelpers';
import { ShieldBadgeRow } from './ShieldBadgeRow';

interface MediaLightboxProps {
  item: MediaItem;
  allAlbums: string[];
  environment: EnvironmentMode;
  onClose: () => void;
  onUpdateItem: (updated: MediaItem, albums?: string[]) => void;
  onToggleFavorite: (item: MediaItem) => void;
  onSaveAlbums: (item: MediaItem, albums: string[]) => Promise<void>;
  onMoveToTrash: (item: MediaItem) => Promise<void>;
  onDeleteEverywhere: (item: MediaItem) => Promise<void>;
}

export function MediaLightbox({
  item,
  allAlbums,
  environment,
  onClose,
  onUpdateItem,
  onToggleFavorite,
  onSaveAlbums,
  onMoveToTrash,
  onDeleteEverywhere,
}: MediaLightboxProps) {
  const [newAlbum, setNewAlbum] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [copiedHash, setCopiedHash] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  async function handleAiTag() {
    setAiLoading(true);
    setAiError(null);
    try {
      const res = await runAiTagging(item.dedupId);
      onUpdateItem(res.item);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI tagging failed.');
    } finally {
      setAiLoading(false);
    }
  }

  async function handleToggleAlbum(album: string) {
    const next = item.albums.includes(album)
      ? item.albums.filter((a) => a !== album)
      : [...item.albums, album];
    await onSaveAlbums(item, next);
  }

  async function handleAddNewAlbum(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newAlbum.trim();
    if (!trimmed) return;
    const next = Array.from(new Set([...item.albums, trimmed]));
    await onSaveAlbums(item, next);
    setNewAlbum('');
  }

  function handleCopySha() {
    navigator.clipboard.writeText(item.blobSha256).then(() => {
      setCopiedHash(true);
      setTimeout(() => setCopiedHash(false), 1800);
    });
  }

  async function handleTrash() {
    setTrashing(true);
    try {
      await onMoveToTrash(item);
      onClose();
    } finally {
      setTrashing(false);
    }
  }

  async function handleDeleteEverywhereConfirm() {
    setDeletingAll(true);
    try {
      await onDeleteEverywhere(item);
      onClose();
    } finally {
      setDeletingAll(false);
      setConfirmDeleteAll(false);
    }
  }

  const albumChoices = Array.from(new Set([...allAlbums, ...item.albums]));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Media viewer: ${item.originalFilename}`}
      className="fixed inset-0 z-50 bg-black/90 backdrop-blur-sm flex items-center justify-center p-4 lg:p-8"
    >
      <div className="w-full max-w-6xl h-[90vh] rounded-2xl border border-[#27272A] bg-[#121216] overflow-hidden flex flex-col lg:flex-row">
        <div className="relative flex-1 bg-[#050507] flex items-center justify-center min-h-[300px] overflow-hidden p-4">
          {item.isVideo ? (
            <video
              key={item.dedupId}
              src={mediaStreamUrl(item.dedupId)}
              controls
              playsInline
              preload="metadata"
              className="max-w-full max-h-full rounded-lg outline-none"
            />
          ) : (
            <img
              src={mediaStreamUrl(item.dedupId)}
              alt={item.aiCaption || item.originalFilename}
              referrerPolicy="no-referrer"
              className="max-w-full max-h-full object-contain rounded-lg"
            />
          )}

          <button
            type="button"
            onClick={onClose}
            aria-label="Close lightbox"
            className="lg:hidden absolute top-3 right-3 p-2 rounded-lg bg-[#121216]/90 border border-[#27272A] text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <aside className="w-full lg:w-[380px] border-t lg:border-t-0 lg:border-l border-[#27272A] bg-[#121216] flex flex-col overflow-y-auto">
          <div className="flex items-center justify-between px-5 py-4 border-b border-[#27272A]">
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-white truncate">{item.originalFilename}</h2>
              <p className="text-xs text-zinc-400">
                {new Date(item.captureTimestamp).toLocaleString()}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close lightbox"
              className="hidden lg:inline-flex p-1.5 rounded-lg border border-[#27272A] text-zinc-400 hover:text-white hover:bg-[#1A1A20] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-5 space-y-6 flex-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onToggleFavorite(item)}
                className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors cursor-pointer ${
                  item.favorite
                    ? 'border-rose-500/40 bg-rose-950/30 text-rose-200'
                    : 'border-[#27272A] bg-[#1A1A20] text-zinc-200 hover:bg-[#22222A]'
                }`}
              >
                <Heart className={`w-3.5 h-3.5 ${item.favorite ? 'fill-current' : ''}`} />
                <span>{item.favorite ? 'Favorited' : 'Favorite'}</span>
              </button>

              <a
                href={mediaStreamUrl(item.dedupId, true)}
                download={item.originalFilename}
                className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#22222A] transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download</span>
              </a>

              <button
                type="button"
                disabled={trashing || deletingAll}
                onClick={handleTrash}
                aria-label="Move to 60-day Trash"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-xs font-medium text-amber-200 hover:bg-amber-950/40 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Trash</span>
              </button>
            </div>

            {!confirmDeleteAll ? (
              <button
                type="button"
                disabled={deletingAll || trashing}
                onClick={() => setConfirmDeleteAll(true)}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-500/40 bg-red-950/25 px-3 py-2 text-xs font-medium text-red-300 hover:bg-red-950/45 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete Everywhere (PC + Phone + HF Bucket)</span>
              </button>
            ) : (
              <div className="rounded-xl border border-red-500/40 bg-red-950/35 p-3 space-y-2 text-xs">
                <p className="text-red-200 font-medium">
                  Permanently delete from PC D:\, Hugging Face Bucket &amp; Phone on sync?
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={deletingAll}
                    onClick={handleDeleteEverywhereConfirm}
                    className="flex-1 rounded-lg bg-red-600 px-3 py-1.5 font-medium text-white hover:bg-red-500 disabled:opacity-50 cursor-pointer"
                  >
                    {deletingAll ? 'Deleting Everywhere…' : 'Confirm Permanent Delete'}
                  </button>
                  <button
                    type="button"
                    disabled={deletingAll}
                    onClick={() => setConfirmDeleteAll(false)}
                    className="rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-1.5 font-medium text-zinc-200 hover:bg-[#22222A] cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            <div>
              <h3 className="text-xs font-semibold text-zinc-300 mb-2.5">3-Layer Shield Status</h3>
              <ShieldBadgeRow
                phoneSynced={item.phoneSynced}
                pcSynced={item.pcSynced}
                hfSynced={item.hfSynced}
                environment={environment}
              />
            </div>

            <div className="border-t border-[#27272A] pt-5">
              <div className="flex items-center justify-between mb-2.5">
                <h3 className="text-xs font-semibold text-zinc-300">AI Metadata Index</h3>
                <button
                  type="button"
                  disabled={aiLoading}
                  onClick={handleAiTag}
                  className="inline-flex items-center gap-1.5 rounded-md bg-blue-600/20 border border-blue-500/30 px-2.5 py-1 text-xs font-medium text-blue-300 hover:bg-blue-600/30 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>{aiLoading ? 'Analyzing...' : 'Auto-Tag with AI'}</span>
                </button>
              </div>

              {aiError && (
                <div className="mb-3 rounded-lg border border-red-500/30 bg-red-950/30 px-3 py-2 text-xs text-red-300">
                  {aiError}
                </div>
              )}

              {item.aiCaption ? (
                <div className="space-y-2 text-xs">
                  <p className="text-zinc-200 leading-relaxed">{item.aiCaption}</p>
                  <p className="text-zinc-400">
                    Category: <span className="text-zinc-200 font-medium">{item.aiCategory}</span>
                    {item.aiTags.length > 0 && (
                      <>
                        <span className="mx-1.5" aria-hidden="true">·</span>
                        <span>{item.aiTags.join(' · ')}</span>
                      </>
                    )}
                  </p>
                  {(item.placeName || item.cameraModel || item.is3DCapable || item.burstGroupId) && (
                    <p className="text-zinc-400">
                      {item.placeName ? `${item.placeName}` : ''}
                      {item.cameraModel ? ` · ${item.cameraModel}` : ''}
                      {item.is3DCapable ? ' · 3D Parallax Ready' : ''}
                      {item.burstGroupId ? ' · Burst Sequence' : ''}
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-xs text-zinc-500">
                  Run Nemotron 3 Nano Omni Vision indexing on the decrypted frame to generate searchable captions, tags, and highlight cues.
                </p>
              )}
            </div>

            <div className="border-t border-[#27272A] pt-5">
              <h3 className="text-xs font-semibold text-zinc-300 mb-2.5">Albums</h3>
              <div className="flex flex-wrap gap-1.5 mb-3">
                {albumChoices.map((album) => {
                  const active = item.albums.includes(album);
                  return (
                    <button
                      key={album}
                      type="button"
                      onClick={() => handleToggleAlbum(album)}
                      className={`px-2.5 py-1 rounded-md border text-xs transition-colors cursor-pointer ${
                        active
                          ? 'border-blue-500/50 bg-blue-600/20 text-blue-200'
                          : 'border-[#27272A] bg-[#09090B] text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {album}
                    </button>
                  );
                })}
              </div>
              <form onSubmit={handleAddNewAlbum} className="flex gap-2">
                <input
                  type="text"
                  value={newAlbum}
                  onChange={(e) => setNewAlbum(e.target.value)}
                  placeholder="New album name..."
                  aria-label="New album name"
                  className="flex-1 rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-1.5 text-xs text-white placeholder-zinc-500 focus:border-blue-500 focus:outline-none"
                />
                <button
                  type="submit"
                  className="inline-flex items-center gap-1 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-[#23232A] cursor-pointer"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                  <span>Add</span>
                </button>
              </form>
            </div>

            <div className="border-t border-[#27272A] pt-5 space-y-2 text-xs">
              <h3 className="text-xs font-semibold text-zinc-300 mb-2">Cryptographic Verification</h3>
              <div className="flex justify-between text-zinc-400">
                <span>Cipher</span>
                <span className="font-mono text-zinc-200">AES-256-GCM (MXD1)</span>
              </div>
              <div className="flex justify-between text-zinc-400">
                <span>Plaintext / Blob</span>
                <span className="font-mono text-zinc-200">
                  {formatBytes(item.originalSizeBytes)} / {formatBytes(item.encryptedSizeBytes)}
                </span>
              </div>
              <div className="flex justify-between text-zinc-400">
                <span>Blob Key</span>
                <span className="font-mono text-zinc-300 truncate max-w-[200px]" title={`blobs/${item.dedupId}.mxd`}>
                  blobs/{item.dedupId.slice(0, 12)}….mxd
                </span>
              </div>
              <div className="flex justify-between text-zinc-400">
                <span>Dedup HMAC</span>
                <span className="font-mono text-zinc-300 truncate max-w-[200px]" title={item.dedupId}>
                  {item.dedupId.slice(0, 18)}…
                </span>
              </div>
              <div className="pt-1">
                <div className="flex items-center justify-between text-zinc-400 mb-1">
                  <span>Encrypted SHA-256</span>
                  <button
                    type="button"
                    onClick={handleCopySha}
                    className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300 cursor-pointer"
                  >
                    {copiedHash ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedHash ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                <p className="font-mono text-[11px] text-zinc-400 break-all bg-[#09090B] border border-[#27272A] rounded-md p-2">
                  {item.blobSha256}
                </p>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
