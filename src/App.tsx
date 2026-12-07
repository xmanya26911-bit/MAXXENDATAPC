import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Cloud,
  FolderOpen,
  HardDrive,
  Lock,
  Minus,
  QrCode,
  Search,
  Smartphone,
  Sparkles,
  Upload,
} from 'lucide-react';
import {
  buildMemoryEdl,
  checkPcOtaUpdate,
  expandAiSearch,
  exportMemoryReelMp4,
  fetchAuthStatus,
  fetchHfSyncStatus,
  fetchMemories,
  fetchOtaStatus,
  fetchTimeline,
  getSessionToken,
  importSampleMedia,
  indexVaultAiBatch,
  installPcOtaUpdate,
  lockVault,
  purgeMediaBatchPermanently,
  purgeMediaPermanently,
  restoreFromHF,
  runMetadataBackfill,
  setSessionToken,
  updateMediaItem,
  uploadFileWeb,
  type HfPullStatus,
  type MusicTrackMeta,
} from './api/vaultClient';
import { AlbumsView } from './components/AlbumsView';
import { GalleryTimeline } from './components/GalleryTimeline';
import { IntegrityScrubberView } from './components/IntegrityScrubberView';
import { MediaLightbox } from './components/MediaLightbox';
import { MemoriesSection } from './components/MemoriesSection';
import { MemoryPlayerModal } from './components/MemoryPlayerModal';
import { OtaUpdateModal } from './components/OtaUpdateModal';
import { PairAndroidModal } from './components/PairAndroidModal';
import { SyncSettingsView } from './components/SyncSettingsView';
import { TrashView } from './components/TrashView';
import { VaultAuthScreen } from './components/VaultAuthScreen';
import type { AiDirectorEdl, MediaItem, MemoryCluster, PcOtaStatusResponse, VaultHealth } from './types/vault';
import { filterMediaItems, formatBytes } from './utils/vaultHelpers';

type ActiveTab = 'timeline' | 'albums' | 'integrity' | 'sync' | 'trash';
type MediaFilterKind = 'all' | 'favorites' | 'photo' | 'video';

export default function App() {
  const [health, setHealth] = useState<VaultHealth | null>(null);
  const [hasSession, setHasSession] = useState<boolean>(false);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [items, setItems] = useState<MediaItem[]>([]);
  const [albums, setAlbums] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState<ActiveTab>('timeline');

  const [searchQuery, setSearchQuery] = useState('');
  const [filterKind, setFilterKind] = useState<MediaFilterKind>('all');
  const [selectedAlbum, setSelectedAlbum] = useState<string>('ALL');

  const [lightboxItem, setLightboxItem] = useState<MediaItem | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ filename: string; pct: number } | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [importingSamples, setImportingSamples] = useState(false);
  const [restoringHf, setRestoringHf] = useState(false);
  const [hfSyncStatus, setHfSyncStatus] = useState<HfPullStatus | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [linkedFolderName, setLinkedFolderName] = useState<string | null>(null);
  const [linkedFolderNotice, setLinkedFolderNotice] = useState<string | null>(null);

  const [memories, setMemories] = useState<MemoryCluster[]>([]);
  const [tracks, setTracks] = useState<Record<string, MusicTrackMeta>>({});
  const [activeEdl, setActiveEdl] = useState<AiDirectorEdl | null>(null);
  const [indexingAi, setIndexingAi] = useState(false);
  const [backfillingMeta, setBackfillingMeta] = useState(false);
  const [buildingReel, setBuildingReel] = useState(false);
  const [aiExpandedTerms, setAiExpandedTerms] = useState<string[] | null>(null);
  const [otaStatus, setOtaStatus] = useState<PcOtaStatusResponse | null>(null);
  const [otaDismissed, setOtaDismissed] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const showNotice = useCallback((type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  const refreshVaultData = useCallback(async () => {
    if (!getSessionToken()) {
      setHasSession(false);
      return;
    }
    try {
      const [data, memData] = await Promise.all([
        fetchTimeline(),
        fetchMemories().catch(() => ({ memories: [], tracks: {} })),
      ]);
      setItems(data.items);
      setAlbums(data.albums);
      setHealth(data.health);
      setMemories(memData.memories);
      setTracks(memData.tracks);
      setLightboxItem((curr) =>
        curr ? data.items.find((i) => i.dedupId === curr.dedupId) ?? null : null
      );
    } catch {
      setSessionToken(null);
      setHasSession(false);
      const status = await fetchAuthStatus();
      setHealth(status);
    }
  }, []);

  useEffect(() => {
    fetchAuthStatus()
      .then((status) => {
        setHealth(status);
        setHasSession(Boolean(status.unlocked && getSessionToken()));
      })
      .finally(() => setLoadingAuth(false));
  }, []);

  // Silent PC OTA check on launch & listener for Settings -> Check for PC Update
  useEffect(() => {
    let active = true;
    fetchOtaStatus()
      .then((st) => {
        if (!active) return;
        setOtaStatus(st);
        if (st.autoCheckUpdates) {
          checkPcOtaUpdate()
            .then((res) => {
              if (active) setOtaStatus(res.status);
            })
            .catch(() => {});
        }
      })
      .catch(() => {});

    const onOtaUpdate = (e: Event) => {
      const detail = (e as CustomEvent<PcOtaStatusResponse>).detail;
      if (detail) {
        setOtaStatus(detail);
        setOtaDismissed(false);
      }
    };
    window.addEventListener('maxxendata-ota-status', onOtaUpdate);
    return () => {
      active = false;
      window.removeEventListener('maxxendata-ota-status', onOtaUpdate);
    };
  }, []);

  async function handleInstallPcOta() {
    let timer: ReturnType<typeof setInterval> | null = null;
    setOtaStatus((prev) => (prev ? { ...prev, downloading: true, phase: 'downloading', error: null } : prev));
    timer = setInterval(() => {
      fetchOtaStatus().then(setOtaStatus).catch(() => {});
    }, 350);
    try {
      const res = await installPcOtaUpdate();
      setOtaStatus(res.status);
      if (res.status.phase === 'downloaded' && res.status.downloadedFilePath) {
        showNotice('ok', `Verified update saved: ${res.status.downloadedFilePath}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OTA update failed.';
      setOtaStatus((prev) => (prev ? { ...prev, downloading: false, phase: 'error', error: msg } : prev));
      showNotice('err', msg);
    } finally {
      if (timer) clearInterval(timer);
    }
  }

  useEffect(() => {
    if (health?.unlocked && hasSession) {
      refreshVaultData();
    }
  }, [health?.unlocked, hasSession, refreshVaultData]);

  useEffect(() => {
    if (!health?.unlocked || !hasSession || !health.hfConfigured) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wasRunning = false;

    const poll = async () => {
      try {
        const res = await fetchHfSyncStatus();
        if (!active) return;
        setHfSyncStatus(res.status);
        setHealth(res.health);
        if (res.status.running) {
          wasRunning = true;
          await refreshVaultData();
          timer = setTimeout(poll, 2000);
        } else if (wasRunning) {
          wasRunning = false;
          await refreshVaultData();
        }
      } catch {
        // ignore transient poll error
      }
    };

    poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [health?.unlocked, hasSession, health?.hfConfigured, restoringHf, refreshVaultData]);

  async function handleAuthenticated(newHealth: VaultHealth) {
    setHasSession(Boolean(getSessionToken()));
    setHealth(newHealth);
    await refreshVaultData();
  }

  async function handleLock() {
    try {
      const nextHealth = await lockVault();
      setHasSession(false);
      setHealth(nextHealth);
      setItems([]);
      setLightboxItem(null);
      setShowQrModal(false);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to lock vault.');
    }
  }

  async function handleLinkLocalFolder() {
    setLinkedFolderNotice(null);
    const picker = (window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: string }) => Promise<{ name: string }>;
    }).showDirectoryPicker;

    if (!picker) {
      setLinkedFolderNotice(
        'File System Access API requires Chrome or Edge on desktop. Server storage continues via Node.js on D:\\MAXXENDATA.'
      );
      return;
    }

    try {
      const handle = await picker({ mode: 'readwrite' });
      setLinkedFolderName(handle.name);
      showNotice('ok', `Linked local folder: ${handle.name}`);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (err instanceof DOMException && err.name === 'SecurityError') {
        setLinkedFolderNotice(
          'Browser File System Access is blocked inside embedded preview iframes. Open MAXXENDATA PC Vault in a standalone Chrome/Edge tab on Windows to link D:\\MAXXENDATA directly.'
        );
        return;
      }
      setLinkedFolderNotice(err instanceof Error ? err.message : 'Could not link local folder.');
    }
  }

  async function handleFilesSelected(files: FileList | File[]) {
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    const targetAlbum = selectedAlbum !== 'ALL' ? [selectedAlbum] : [];

    for (const file of fileArray) {
      setUploadProgress({ filename: file.name, pct: 10 });
      try {
        await uploadFileWeb(file, targetAlbum, (pct) => {
          setUploadProgress({ filename: file.name, pct });
        });
        showNotice('ok', `Encrypted & vaulted ${file.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Upload failed.';
        showNotice('err', msg);
      }
    }

    setUploadProgress(null);
    await refreshVaultData();
  }

  async function handleToggleFavorite(item: MediaItem) {
    try {
      const res = await updateMediaItem(item.dedupId, { favorite: !item.favorite });
      setItems((prev) => prev.map((i) => (i.dedupId === item.dedupId ? res.item : i)));
      if (lightboxItem?.dedupId === item.dedupId) setLightboxItem(res.item);
      setHealth(res.health);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to update favorite.');
    }
  }

  async function handleSaveAlbums(item: MediaItem, nextAlbums: string[]) {
    try {
      const res = await updateMediaItem(item.dedupId, { albums: nextAlbums });
      setItems((prev) => prev.map((i) => (i.dedupId === item.dedupId ? res.item : i)));
      if (res.albums) setAlbums(res.albums);
      if (lightboxItem?.dedupId === item.dedupId) setLightboxItem(res.item);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to update albums.');
    }
  }

  async function handleMoveToTrash(item: MediaItem) {
    try {
      const res = await updateMediaItem(item.dedupId, { action: 'trash' });
      setItems((prev) => prev.map((i) => (i.dedupId === item.dedupId ? res.item : i)));
      setHealth(res.health);
      showNotice('ok', `${item.originalFilename} moved to 60-day Trash.`);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to move item to Trash.');
    }
  }

  async function handleRestoreFromTrash(item: MediaItem) {
    try {
      const res = await updateMediaItem(item.dedupId, { action: 'restore' });
      setItems((prev) => prev.map((i) => (i.dedupId === item.dedupId ? res.item : i)));
      setHealth(res.health);
      showNotice('ok', `Restored ${item.originalFilename} to Timeline.`);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to restore item.');
    }
  }

  async function handlePurgePermanent(item: MediaItem) {
    try {
      const res = await purgeMediaPermanently(item.dedupId);
      setItems((prev) => prev.filter((i) => i.dedupId !== item.dedupId));
      if (lightboxItem?.dedupId === item.dedupId) setLightboxItem(null);
      setHealth(res.health);
      const hfSuffix =
        res.hfErrors && res.hfErrors.length > 0
          ? ` (HF delete warning: ${res.hfErrors[0]})`
          : res.hfDeletedCount
            ? ' across PC D:\\, HF Bucket & Phone sync'
            : ' across PC D:\\ & Phone sync';
      showNotice('ok', `Deleted ${item.originalFilename}${hfSuffix}.`);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to purge item.');
    }
  }

  async function handlePurgeBatch(selectedItems: MediaItem[]) {
    const ids = selectedItems.map((i) => i.dedupId);
    if (ids.length === 0) return;
    try {
      const res = await purgeMediaBatchPermanently(ids);
      const idSet = new Set(ids);
      setItems((prev) => prev.filter((i) => !idSet.has(i.dedupId)));
      if (lightboxItem && idSet.has(lightboxItem.dedupId)) setLightboxItem(null);
      setHealth(res.health);
      const warn = res.hfErrors.length > 0 ? ` (${res.hfErrors.length} HF error)` : '';
      showNotice(
        'ok',
        `Deleted ${res.deletedCount} item(s) across PC D:\\, HF Bucket (${res.hfDeletedCount}) & Phone sync${warn}.`
      );
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to delete selected items.');
    }
  }

  async function handleImportSamples() {
    setImportingSamples(true);
    try {
      const res = await importSampleMedia();
      await refreshVaultData();
      showNotice('ok', `Encrypted ${res.importedCount} sample photos into vault storage.`);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to import sample photos.');
    } finally {
      setImportingSamples(false);
    }
  }

  async function handleRestoreFromHf() {
    setRestoringHf(true);
    try {
      const res = await restoreFromHF();
      if (res.status) setHfSyncStatus(res.status);
      await refreshVaultData();
      const errSuffix = res.errors.length ? ` (${res.errors.length} error(s) — check Sync Settings)` : '';
      showNotice(
        'ok',
        `Indexed ${res.indexed ?? res.restored} thumbnail(s) from HF Bucket (${res.skippedExisting ?? 0} already indexed). Caching originals to D:\\ in background.${errSuffix}`
      );
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to pull from Hugging Face Bucket.');
    } finally {
      setRestoringHf(false);
    }
  }

  async function handleRunAiIndexBatch() {
    setIndexingAi(true);
    try {
      const res = await indexVaultAiBatch(10);
      await refreshVaultData();
      const errMsg = res.errors.length ? ` (${res.errors.length} error(s))` : '';
      showNotice('ok', `Nemotron indexed ${res.indexed} item(s). ${res.remaining} remaining${errMsg}.`);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'AI indexing failed.');
    } finally {
      setIndexingAi(false);
    }
  }

  async function handleRunMetadataBackfill() {
    setBackfillingMeta(true);
    try {
      const res = await runMetadataBackfill();
      await refreshVaultData();
      showNotice(
        'ok',
        `Backfilled ${res.updated}/${res.scanned} item(s) • Detected ${res.burstGroups} burst group(s).`
      );
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Metadata backfill failed.');
    } finally {
      setBackfillingMeta(false);
    }
  }

  async function handlePlayMemory(mem: MemoryCluster) {
    setBuildingReel(true);
    try {
      const res = await buildMemoryEdl({
        dedupIds: mem.itemDedupIds,
        title: mem.title,
        trackId: mem.suggestedTrackId,
      });
      setActiveEdl(res.edl);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to open memory player.');
    } finally {
      setBuildingReel(false);
    }
  }

  async function handleGeneratePromptReel(prompt: string) {
    setBuildingReel(true);
    try {
      const res = await buildMemoryEdl({ prompt });
      setActiveEdl(res.edl);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to direct highlight reel.');
    } finally {
      setBuildingReel(false);
    }
  }

  async function handleCreateReelFromSelection(chosen: MediaItem[]) {
    setBuildingReel(true);
    try {
      const res = await buildMemoryEdl({
        dedupIds: chosen.map((c) => c.dedupId),
        title: `Custom Highlight (${chosen.length})`,
      });
      setActiveEdl(res.edl);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to build custom reel.');
    } finally {
      setBuildingReel(false);
    }
  }

  async function handleExportReelMp4(edl: AiDirectorEdl) {
    try {
      const res = await exportMemoryReelMp4({ edl });
      await refreshVaultData();
      setActiveEdl(null);
      showNotice('ok', `Saved encrypted Highlight Reel MP4: ${res.item.originalFilename}`);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to render highlight MP4.');
    }
  }

  async function handleAiSearchExpand() {
    if (!searchQuery.trim()) return;
    try {
      const res = await expandAiSearch(searchQuery);
      setAiExpandedTerms(res.expandedTerms);
      showNotice('ok', `AI Search matching: ${res.expandedTerms.slice(0, 6).join(', ')}`);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'AI Search failed.');
    }
  }

  const itemsByDedup = useMemo(() => new Map(items.map((i) => [i.dedupId, i])), [items]);

  const unindexedCount = useMemo(
    () => items.filter((i) => i.trashedAt === null && !i.aiIndexedAt).length,
    [items]
  );

  const filteredActiveItems = useMemo(() => {
    if (aiExpandedTerms && aiExpandedTerms.length > 0 && searchQuery.trim()) {
      const base = filterMediaItems(items, {
        kind: filterKind,
        album: selectedAlbum,
        trashed: false,
      });
      return base.filter((item) => {
        const hay = [
          item.originalFilename,
          item.placeName ?? '',
          item.cameraModel ?? '',
          item.aiCategory ?? '',
          item.aiCaption ?? '',
          ...item.aiTags,
          ...item.albums,
        ]
          .join(' ')
          .toLowerCase();
        return aiExpandedTerms.some((t) => hay.includes(t));
      });
    }
    return filterMediaItems(items, {
      search: searchQuery,
      kind: filterKind,
      album: selectedAlbum,
      trashed: false,
    });
  }, [items, searchQuery, aiExpandedTerms, filterKind, selectedAlbum]);

  const trashedItems = useMemo(() => filterMediaItems(items, { trashed: true }), [items]);

  if (loadingAuth || !health) {
    return (
      <div className="min-h-screen bg-black text-zinc-400 flex items-center justify-center text-sm">
        Initializing MAXXENDATA PC Vault…
      </div>
    );
  }

  if (!health.unlocked || !hasSession) {
    return (
      <>
        <VaultAuthScreen health={health} onAuthenticated={handleAuthenticated} />
        {otaStatus?.availableRelease && !otaDismissed && (
          <OtaUpdateModal
            status={otaStatus}
            onDismiss={() => setOtaDismissed(true)}
            onInstall={handleInstallPcOta}
          />
        )}
      </>
    );
  }

  const pcLabel = health.environment === 'windows-d' ? 'PC (D:\\)' : 'PC Vault';
  const activeTotal = health.counts.active;

  return (
    <div
      className="min-h-screen bg-black text-[#F4F4F5] flex flex-col"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files?.length) {
          handleFilesSelected(e.dataTransfer.files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,video/*"
        className="hidden"
        onChange={(e) => {
          if (e.target.files) {
            handleFilesSelected(e.target.files);
            e.target.value = '';
          }
        }}
      />

      {health.environment === 'cloud-sandbox' && (
        <div className="border-b border-white/15 bg-zinc-950 px-4 py-1.5 text-center text-xs text-zinc-300">
          Cloud Preview Mode — Export &amp; run <span className="font-mono font-medium text-white">start-windows.bat</span> on Windows for <span className="font-mono font-medium text-white">D:\MAXXENDATA</span>
        </div>
      )}

      <header className="sticky top-0 z-30 border-b border-white/10 bg-black/95 backdrop-blur-md">
        <div className="max-w-[1440px] mx-auto px-6 py-3.5 flex items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => setActiveTab('timeline')}
            className="inline-flex items-center gap-2.5 text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            <img
              src="/maxxen-icon.svg"
              alt=""
              className="w-8 h-8 rounded-lg border border-white/20 bg-black object-cover shrink-0"
            />
            <span>MAXXENDATA</span>
          </button>

          <nav aria-label="Vault navigation" className="hidden md:flex items-center gap-6 text-sm font-medium">
            {(
              [
                ['timeline', 'Timeline'],
                ['albums', 'Albums'],
                ['integrity', 'Integrity'],
                ['sync', 'Sync'],
                ['trash', `Trash (${trashedItems.length})`],
              ] as const
            ).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                onClick={() => setActiveTab(tabId)}
                className={`whitespace-nowrap shrink-0 pb-0.5 border-b-2 transition-colors cursor-pointer ${
                  activeTab === tabId
                    ? 'border-white text-white'
                    : 'border-transparent text-zinc-500 hover:text-zinc-200'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-black hover:bg-zinc-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload Media</span>
            </button>
          </div>
        </div>

        <div className="md:hidden border-t border-white/10 px-4 py-2 flex items-center gap-4 overflow-x-auto text-xs font-medium">
          {(
            [
              ['timeline', 'Timeline'],
              ['albums', 'Albums'],
              ['integrity', 'Integrity'],
              ['sync', 'Sync'],
              ['trash', `Trash (${trashedItems.length})`],
            ] as const
          ).map(([tabId, label]) => (
            <button
              key={tabId}
              type="button"
              onClick={() => setActiveTab(tabId)}
              className={`whitespace-nowrap shrink-0 px-2.5 py-1 rounded-md ${
                activeTab === tabId ? 'bg-white text-black font-semibold' : 'text-zinc-400'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      <div className="border-b border-white/10 bg-[#09090B]">
        <div className="max-w-[1440px] mx-auto px-6 py-3 flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <span className="font-medium text-zinc-300">Vault Health</span>
            <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
              <span className="inline-flex items-center gap-1.5 text-zinc-300">
                <Smartphone className="w-3.5 h-3.5 text-zinc-400" />
                <span>Phone</span>
                {health.counts.phoneSynced > 0 ? (
                  <Check className="w-3.5 h-3.5 text-white" />
                ) : (
                  <Minus className="w-3.5 h-3.5 text-zinc-600" />
                )}
                <span className="text-zinc-400">{health.counts.phoneSynced}/{activeTotal}</span>
              </span>
              <span className="text-zinc-700" aria-hidden="true">|</span>
              <span className="inline-flex items-center gap-1.5 text-zinc-300">
                <HardDrive className="w-3.5 h-3.5 text-white" />
                <span>{pcLabel}</span>
                <Check className="w-3.5 h-3.5 text-white" />
                <span className="text-zinc-400">{health.counts.pcSynced}/{activeTotal}</span>
              </span>
              <span className="text-zinc-700" aria-hidden="true">|</span>
              <span className="inline-flex items-center gap-1.5 text-zinc-300">
                <Cloud className="w-3.5 h-3.5 text-zinc-400" />
                <span>HF Bucket</span>
                {health.counts.hfSynced === activeTotal && activeTotal > 0 ? (
                  <Check className="w-3.5 h-3.5 text-white" />
                ) : (
                  <Minus className="w-3.5 h-3.5 text-zinc-600" />
                )}
                <span className="text-zinc-400">{health.counts.hfSynced}/{activeTotal}</span>
              </span>
            </div>
            {health.freeBytes > 0 && (
              <span className="hidden xl:inline text-zinc-500 font-mono tabular-nums">
                Free: {formatBytes(health.freeBytes)}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleLinkLocalFolder}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#111114] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-[#1a1a1f] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 text-zinc-300" />
              <span>{linkedFolderName ? `Linked: ${linkedFolderName}` : 'Link Local D:\\MAXXENDATA Folder'}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowQrModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#111114] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-[#1a1a1f] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <QrCode className="w-3.5 h-3.5 text-white" />
              <span>Pair Android App (QR Code)</span>
            </button>

            <button
              type="button"
              onClick={handleLock}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#111114] px-3 py-1.5 text-xs font-medium text-zinc-300 hover:text-white hover:bg-[#1a1a1f] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Lock Vault</span>
            </button>
          </div>
        </div>
      </div>

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-6 py-8">
        {linkedFolderNotice && activeTab !== 'sync' && (
          <div className="mb-6 rounded-xl border border-white/20 bg-zinc-950 px-4 py-2.5 text-xs text-zinc-200 flex items-center justify-between gap-4">
            <span>{linkedFolderNotice}</span>
            <button
              type="button"
              onClick={() => setLinkedFolderNotice(null)}
              className="text-zinc-300 hover:text-white cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {hfSyncStatus?.running && (
          <div className="mb-6 rounded-xl border border-white/20 bg-[#09090B] px-4 py-3 text-xs">
            <div className="flex items-center justify-between mb-1.5 gap-4">
              <span className="font-medium text-white truncate">
                {hfSyncStatus.message}
              </span>
              <span className="font-mono text-zinc-300 tabular-nums shrink-0">
                {hfSyncStatus.totalRemote > 0
                  ? `${Math.min(
                      100,
                      Math.round(
                        ((hfSyncStatus.phase === 'indexing'
                          ? hfSyncStatus.indexed + hfSyncStatus.skippedExisting
                          : hfSyncStatus.cachedBlobs + hfSyncStatus.skippedExisting) /
                          hfSyncStatus.totalRemote) *
                          100
                      )
                    )}%`
                  : 'Syncing…'}
              </span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-zinc-900 overflow-hidden">
              <div
                className="h-full bg-white transition-all duration-300"
                style={{
                  width: `${
                    hfSyncStatus.totalRemote > 0
                      ? Math.min(
                          100,
                          Math.round(
                            ((hfSyncStatus.phase === 'indexing'
                              ? hfSyncStatus.indexed + hfSyncStatus.skippedExisting
                              : hfSyncStatus.cachedBlobs + hfSyncStatus.skippedExisting) /
                              hfSyncStatus.totalRemote) *
                              100
                          )
                        )
                      : 20
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        {uploadProgress && (
          <div className="mb-6 rounded-xl border border-white/25 bg-[#09090B] px-4 py-3 text-xs">
            <div className="flex items-center justify-between mb-1.5">
              <span className="font-medium text-white">
                Encrypting &amp; uploading {uploadProgress.filename}…
              </span>
              <span className="font-mono text-zinc-300 tabular-nums">{uploadProgress.pct}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-zinc-900 overflow-hidden">
              <div
                className="h-full bg-white transition-all duration-150"
                style={{ width: `${uploadProgress.pct}%` }}
              />
            </div>
          </div>
        )}

        {activeTab === 'timeline' && (
          <div className="space-y-6">
            <MemoriesSection
              memories={memories}
              onPlayMemory={handlePlayMemory}
              onGeneratePromptReel={handleGeneratePromptReel}
              onRunAiIndexBatch={handleRunAiIndexBatch}
              onRunMetadataBackfill={handleRunMetadataBackfill}
              indexingAi={indexingAi}
              backfillingMeta={backfillingMeta}
              buildingReel={buildingReel}
              aiConfigured={health.aiConfigured}
              unindexedCount={unindexedCount}
            />

            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex items-center p-1 rounded-lg border border-[#27272A] bg-[#121216]">
                  {(
                    [
                      ['all', 'All Media'],
                      ['favorites', 'Favorites'],
                      ['photo', 'Photos'],
                      ['video', 'Videos'],
                    ] as const
                  ).map(([kindId, label]) => (
                    <button
                      key={kindId}
                      type="button"
                      onClick={() => setFilterKind(kindId)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                        filterKind === kindId
                          ? 'bg-[#22222A] text-white'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <select
                  aria-label="Filter by album"
                  value={selectedAlbum}
                  onChange={(e) => setSelectedAlbum(e.target.value)}
                  className="rounded-lg border border-white/15 bg-[#09090B] px-3 py-2 text-xs text-zinc-200 focus:border-white focus:outline-none"
                >
                  <option value="ALL">All Albums</option>
                  {albums.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-2 w-full md:w-96">
                <div className="relative flex-1">
                  <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    aria-label="Search vault media"
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      if (aiExpandedTerms) setAiExpandedTerms(null);
                    }}
                    placeholder="Search beach, night, bike, place, date…"
                    className="w-full rounded-lg border border-white/15 bg-[#09090B] pl-9 pr-3.5 py-2 text-xs text-white placeholder-zinc-500 focus:border-white focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleAiSearchExpand}
                  disabled={!searchQuery.trim()}
                  title="Expand query with Nemotron Omni AI"
                  className="inline-flex items-center gap-1 rounded-lg border border-white/25 bg-white/10 px-2.5 py-2 text-xs font-medium text-white hover:bg-white/20 disabled:opacity-40 cursor-pointer shrink-0"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>AI</span>
                </button>
              </div>
            </div>

            <GalleryTimeline
              items={filteredActiveItems}
              environment={health.environment}
              onSelect={(item) => setLightboxItem(item)}
              onToggleFavorite={handleToggleFavorite}
              onDeleteBatch={handlePurgeBatch}
              onCreateReelBatch={handleCreateReelFromSelection}
              onTriggerUpload={() => fileInputRef.current?.click()}
              onImportSamples={handleImportSamples}
              importingSamples={importingSamples}
              hfConfigured={health.hfConfigured}
              onRestoreFromHf={handleRestoreFromHf}
              restoringHf={restoringHf}
            />
          </div>
        )}

        {activeTab === 'albums' && (
          <AlbumsView
            albums={albums}
            items={items}
            onOpenAlbum={(album) => {
              setSelectedAlbum(album);
              setFilterKind('all');
              setActiveTab('timeline');
            }}
          />
        )}

        {activeTab === 'integrity' && (
          <IntegrityScrubberView
            onHealthUpdate={(h) => setHealth(h)}
            onDataRefresh={refreshVaultData}
          />
        )}

        {activeTab === 'sync' && (
          <SyncSettingsView
            health={health}
            onHealthUpdate={(h) => setHealth(h)}
            onDataRefresh={refreshVaultData}
            onLinkLocalFolder={handleLinkLocalFolder}
            linkedFolderName={linkedFolderName}
            linkedFolderNotice={linkedFolderNotice}
          />
        )}

        {activeTab === 'trash' && (
          <TrashView
            items={trashedItems}
            onRestore={handleRestoreFromTrash}
            onPurgePermanent={handlePurgePermanent}
            onEmptyTrash={() => handlePurgeBatch(trashedItems)}
          />
        )}
      </main>

      {isDragging && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm border-2 border-dashed border-white flex items-center justify-center pointer-events-none">
          <div className="rounded-2xl bg-[#09090B] border border-white/30 px-8 py-6 text-center">
            <Upload className="w-8 h-8 text-white mx-auto mb-2" />
            <p className="text-base font-semibold text-white">Drop photos or videos to encrypt</p>
            <p className="text-xs text-zinc-400 mt-1">
              MXD1 AES-256-GCM encryption + HMAC-SHA256 deduplication
            </p>
          </div>
        </div>
      )}

      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 rounded-xl border px-4 py-3 text-xs font-medium shadow-lg ${
            toast.type === 'ok'
              ? 'border-white/25 bg-[#09090B] text-white'
              : 'border-red-500/40 bg-[#09090B] text-red-300'
          }`}
        >
          {toast.text}
        </div>
      )}

      {lightboxItem && (
        <MediaLightbox
          item={lightboxItem}
          allAlbums={albums}
          environment={health.environment}
          onClose={() => setLightboxItem(null)}
          onUpdateItem={(updated, updatedAlbums) => {
            setItems((prev) => prev.map((i) => (i.dedupId === updated.dedupId ? updated : i)));
            if (updatedAlbums) setAlbums(updatedAlbums);
            setLightboxItem(updated);
          }}
          onToggleFavorite={handleToggleFavorite}
          onSaveAlbums={handleSaveAlbums}
          onMoveToTrash={handleMoveToTrash}
          onDeleteEverywhere={handlePurgePermanent}
        />
      )}

      {activeEdl && (
        <MemoryPlayerModal
          edl={activeEdl}
          itemsByDedup={itemsByDedup}
          tracks={tracks}
          onClose={() => setActiveEdl(null)}
          onExportMp4={handleExportReelMp4}
        />
      )}

      {showQrModal && <PairAndroidModal onClose={() => setShowQrModal(false)} />}

      {otaStatus?.availableRelease && !otaDismissed && (
        <OtaUpdateModal
          status={otaStatus}
          onDismiss={() => setOtaDismissed(true)}
          onInstall={handleInstallPcOta}
        />
      )}
    </div>
  );
}
