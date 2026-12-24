import React, { useEffect, useState } from 'react';
import {
  Cloud,
  DownloadCloud,
  FolderOpen,
  HardDrive,
  RefreshCw,
  Save,
  Shield,
  Sparkles,
  UploadCloud,
} from 'lucide-react';
import {
  checkPcOtaUpdate,
  fetchEdgeSyncStatus,
  fetchOtaStatus,
  fetchSettings,
  restoreFromHF,
  saveOtaConfig,
  saveSettings,
  syncPendingToHF,
  syncWithEdgeD1,
  testAiConnection,
  type EdgeSyncStatus,
} from '../api/vaultClient';
import type { PcOtaStatusResponse, VaultHealth } from '../types/vault';

interface SyncSettingsViewProps {
  health: VaultHealth;
  onHealthUpdate: (h: VaultHealth) => void;
  onDataRefresh: () => Promise<void>;
  onLinkLocalFolder: () => void;
  linkedFolderName: string | null;
  linkedFolderNotice: string | null;
}

export function SyncSettingsView({
  health,
  onHealthUpdate,
  onDataRefresh,
  onLinkLocalFolder,
  linkedFolderName,
  linkedFolderNotice,
}: SyncSettingsViewProps) {
  const [autoLockMinutes, setAutoLockMinutes] = useState(30);
  const [pcToken, setPcToken] = useState('');

  const [hfEndpoint, setHfEndpoint] = useState('https://s3.hf.co');
  const [hfBucket, setHfBucket] = useState('');
  const [hfPrefix, setHfPrefix] = useState('maxxendata');
  const [hfRegion, setHfRegion] = useState('us-east-1');
  const [hfAccessKey, setHfAccessKey] = useState('');
  const [hfSecretKey, setHfSecretKey] = useState('');
  const [hasHfSecretKey, setHasHfSecretKey] = useState(false);

  const [aiEnabled, setAiEnabled] = useState(true);
  const [aiApiBaseUrl, setAiApiBaseUrl] = useState('https://api.bluesminds.com/v1');
  const [aiModel, setAiModel] = useState('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
  const [aiApiKey, setAiApiKey] = useState('');
  const [hasAiApiKey, setHasAiApiKey] = useState(false);

  const [otaServerUrl, setOtaServerUrl] = useState('https://maxxendata-ota.vercel.app');
  const [otaAccessKey, setOtaAccessKey] = useState('');
  const [hasOtaAccessKey, setHasOtaAccessKey] = useState(false);
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(true);
  const [otaStatus, setOtaStatus] = useState<PcOtaStatusResponse | null>(null);

  const [edgeServerUrl, setEdgeServerUrl] = useState('https://maxxendata-edge.maxxen-brain.workers.dev');
  const [edgeToken, setEdgeToken] = useState('');
  const [hasEdgeToken, setHasEdgeToken] = useState(false);
  const [renderBackupUrl, setRenderBackupUrl] = useState('');
  const [edgeStatus, setEdgeStatus] = useState<EdgeSyncStatus | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    fetchSettings()
      .then((res) => {
        setAutoLockMinutes(res.config.autoLockMinutes);
        setPcToken(res.config.pcToken);
        setHfEndpoint(res.config.hfEndpoint || 'https://s3.hf.co');
        setHfBucket(res.config.hfBucket);
        setHfPrefix(res.config.hfPrefix || 'maxxendata');
        setHfRegion(res.config.hfRegion || 'us-east-1');
        setHfAccessKey(res.config.hfAccessKey);
        setHasHfSecretKey(res.config.hasHfSecretKey);
        setAiEnabled(res.config.aiEnabled !== false);
        setAiApiBaseUrl(res.config.aiApiBaseUrl || 'https://api.bluesminds.com/v1');
        setAiModel(res.config.aiModel || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
        setHasAiApiKey(Boolean(res.config.hasAiApiKey));
        setOtaServerUrl(res.config.otaServerUrl || 'https://maxxendata-ota.vercel.app');
        setHasOtaAccessKey(Boolean(res.config.hasOtaAccessKey));
        setAutoCheckUpdates(res.config.autoCheckUpdates !== false);
        setEdgeServerUrl(res.config.edgeServerUrl || 'https://maxxendata-edge.maxxen-brain.workers.dev');
        setHasEdgeToken(Boolean(res.config.hasEdgeToken));
        setRenderBackupUrl(res.config.renderBackupUrl || '');
      })
      .catch(() => {});
    fetchOtaStatus().then(setOtaStatus).catch(() => {});
    fetchEdgeSyncStatus().then((r) => setEdgeStatus(r.status)).catch(() => {});
  }, []);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('save');
    setFeedback(null);
    try {
      const res = await saveSettings({
        autoLockMinutes,
        pcToken,
        hfEndpoint,
        hfBucket,
        hfPrefix,
        hfRegion,
        hfAccessKey,
        ...(hfSecretKey ? { hfSecretKey } : {}),
        githubOwner: '',
        githubRepo: '',
        githubBranch: 'main',
        githubManifestPath: 'manifest.enc',
        aiEnabled,
        aiApiBaseUrl,
        aiModel,
        ...(aiApiKey ? { aiApiKey } : {}),
        otaServerUrl,
        ...(otaAccessKey ? { otaAccessKey } : {}),
        autoCheckUpdates,
        edgeServerUrl,
        ...(edgeToken ? { edgeToken } : {}),
        renderBackupUrl,
      });
      onHealthUpdate(res.health);
      if (hfSecretKey) {
        setHasHfSecretKey(true);
        setHfSecretKey('');
      }
      if (aiApiKey) {
        setHasAiApiKey(true);
        setAiApiKey('');
      }
      if (otaAccessKey) {
        setHasOtaAccessKey(true);
        setOtaAccessKey('');
      }
      if (edgeToken) {
        setHasEdgeToken(true);
        setEdgeToken('');
      }
      fetchEdgeSyncStatus().then((r) => setEdgeStatus(r.status)).catch(() => {});
      setFeedback({ type: 'ok', text: 'Sync, security, AI Studio & OTA settings saved to vault database.' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Failed to save settings.' });
    } finally {
      setBusyAction(null);
    }
  }

  async function runAction(key: string, fn: () => Promise<string>) {
    setBusyAction(key);
    setFeedback(null);
    try {
      const msg = await fn();
      await onDataRefresh();
      setFeedback({ type: 'ok', text: msg });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Operation failed.' });
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="w-full space-y-8">
      <div>
        <h2 className="text-xl font-semibold text-white tracking-tight">
          3-Layer Hybrid Sync &amp; Storage Configuration
        </h2>
        <p className="text-sm text-zinc-400 mt-1">
          Configure Windows <span className="font-mono">D:\MAXXENDATA</span> local access, Android Bearer token, and Hugging Face S3 Bucket keys.
        </p>
      </div>

      {feedback && (
        <div
          role="status"
          className={`rounded-xl border px-4 py-3 text-xs ${
            feedback.type === 'ok'
              ? 'border-white/25 bg-[#09090B] text-white'
              : 'border-red-500/30 bg-red-950/30 text-red-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <section className="glass-card p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <HardDrive className="w-5 h-5 text-white mt-0.5 shrink-0" />
            <div>
              <h3 className="text-base font-semibold text-white">
                Layer 2 — Local Storage Root ({health.environment === 'windows-d' ? 'D:\\MAXXENDATA' : 'Sandbox'})
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Active server path: <span className="font-mono text-zinc-200">{health.vaultRoot}</span>
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onLinkLocalFolder}
            className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-[#121216] px-3.5 py-2 text-xs font-medium text-zinc-100 hover:bg-[#1c1c21] transition-colors cursor-pointer shrink-0"
          >
            <FolderOpen className="w-4 h-4 text-zinc-200" />
            <span>Link Local D:\MAXXENDATA Folder</span>
          </button>
        </div>

        {linkedFolderName && (
          <p className="text-xs text-white font-mono">
            Browser File System Access linked: {linkedFolderName}
          </p>
        )}
        {linkedFolderNotice && <p className="text-xs text-zinc-300">{linkedFolderNotice}</p>}
      </section>

      <form onSubmit={handleSave} className="space-y-6">
        <section className="glass-card p-6 space-y-3">
          <div className="flex items-center gap-2.5">
            <Shield className="w-5 h-5 text-white" />
            <h3 className="text-base font-semibold text-white">
              Layer 1 &amp; 2 — Android Companion Auth (<span className="font-mono text-sm">pcToken</span>)
            </h3>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end">
            <div>
              <label htmlFor="pc-token" className="block text-xs text-zinc-400 mb-1">
                Bearer Token (<span className="font-mono">Authorization: Bearer &lt;pcToken&gt;</span>, leave blank to disable)
              </label>
              <input
                id="pc-token"
                type="text"
                value={pcToken}
                onChange={(e) => setPcToken(e.target.value)}
                placeholder="Optional Bearer token for PcVaultClient.kt"
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-white focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="autolock-select" className="block text-xs text-zinc-400 mb-1">
                In-Memory Master Key Auto-Lock
              </label>
              <select
                id="autolock-select"
                value={autoLockMinutes}
                onChange={(e) => setAutoLockMinutes(Number(e.target.value))}
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 text-xs text-white focus:border-white focus:outline-none"
              >
                <option value={5}>5 minutes</option>
                <option value={15}>15 minutes</option>
                <option value={30}>30 minutes</option>
                <option value={60}>60 minutes</option>
                <option value={120}>120 minutes</option>
              </select>
            </div>
          </div>
        </section>

        <div>
          {/* Layer 3: Hugging Face Storage Bucket (S3) */}
          <section className="glass-card p-6 space-y-4">
            <div className="flex items-center gap-2.5">
              <Cloud className="w-5 h-5 text-white" />
              <h3 className="text-base font-semibold text-white">
                Layer 3 — Hugging Face Storage Bucket (S3)
              </h3>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="hf-bucket" className="block text-xs text-zinc-400 mb-1">Bucket Name</label>
                  <input
                    id="hf-bucket"
                    type="text"
                    value={hfBucket}
                    onChange={(e) => setHfBucket(e.target.value)}
                    placeholder="maxxendata-vault"
                    className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 text-xs text-white placeholder-zinc-600 focus:border-white focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="hf-prefix" className="block text-xs text-zinc-400 mb-1">Key Prefix</label>
                  <input
                    id="hf-prefix"
                    type="text"
                    value={hfPrefix}
                    onChange={(e) => setHfPrefix(e.target.value)}
                    placeholder="maxxendata"
                    className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-white focus:outline-none"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label htmlFor="hf-endpoint" className="block text-xs text-zinc-400 mb-1">S3 Endpoint</label>
                  <input
                    id="hf-endpoint"
                    type="url"
                    value={hfEndpoint}
                    onChange={(e) => setHfEndpoint(e.target.value)}
                    placeholder="https://<namespace>.s3.hf.co"
                    className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-white focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="hf-region" className="block text-xs text-zinc-400 mb-1">Region</label>
                  <input
                    id="hf-region"
                    type="text"
                    value={hfRegion}
                    onChange={(e) => setHfRegion(e.target.value)}
                    placeholder="us-east-1"
                    className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-white focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="hf-key" className="block text-xs text-zinc-400 mb-1">Access Key ID (HFAK...)</label>
                <input
                  id="hf-key"
                  type="text"
                  value={hfAccessKey}
                  onChange={(e) => setHfAccessKey(e.target.value)}
                  placeholder="HFAK..."
                  className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-white focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="hf-secret" className="block text-xs text-zinc-400 mb-1">
                  Secret Access Key {hasHfSecretKey ? '(saved — enter new to replace)' : ''}
                </label>
                <input
                  id="hf-secret"
                  type="password"
                  value={hfSecretKey}
                  onChange={(e) => setHfSecretKey(e.target.value)}
                  placeholder={hasHfSecretKey ? '••••••••••••••••' : 'Enter S3 secret access key'}
                  className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-white focus:outline-none"
                />
              </div>
            </div>

            <div className="pt-2 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('hf-sync', async () => {
                    const res = await syncPendingToHF();
                    return `HF Bucket sync complete: ${res.uploaded} uploaded, ${res.failed.length} failed.`;
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#121216] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#1d1d22] disabled:opacity-50 cursor-pointer"
              >
                <UploadCloud className="w-3.5 h-3.5 text-white" />
                <span>{busyAction === 'hf-sync' ? 'Syncing...' : 'Sync Pending Blobs'}</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('hf-restore', async () => {
                    const res = await restoreFromHF();
                    return `Indexed ${res.indexed ?? res.restored} items (${res.skippedExisting ?? 0} already indexed). Full originals caching to D:\\ in background.${res.errors.length ? ` (${res.errors.length} errors)` : ''}`;
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#121216] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#1d1d22] disabled:opacity-50 cursor-pointer"
              >
                <DownloadCloud className="w-3.5 h-3.5 text-white" />
                <span>{busyAction === 'hf-restore' ? 'Restoring...' : 'Restore Missing Files from HF Bucket'}</span>
              </button>
            </div>
          </section>
        </div>

        {/* AI Studio Engine (Nemotron Omni Vision & Memories Director) */}
        <section className="glass-card p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Sparkles className="w-5 h-5 text-white" />
              <div>
                <h3 className="text-base font-semibold text-white">
                  AI Memories &amp; Vision Studio (Nemotron 3 Nano Omni)
                </h3>
                <p className="text-xs text-zinc-400">
                  Stores your OpenAI-compatible vision key strictly inside D:\MAXXENDATA\db\vault.json and shares it via QR pairing.
                </p>
              </div>
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={aiEnabled}
                onChange={(e) => setAiEnabled(e.target.checked)}
                className="rounded border-white/20 bg-black accent-white"
              />
              <span>Enable AI Vision</span>
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor="ai-base-url" className="block text-xs text-zinc-400 mb-1">API Base URL</label>
              <input
                id="ai-base-url"
                type="url"
                value={aiApiBaseUrl}
                onChange={(e) => setAiApiBaseUrl(e.target.value)}
                placeholder="https://api.bluesminds.com/v1"
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white focus:border-white focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="ai-model" className="block text-xs text-zinc-400 mb-1">Vision Model ID</label>
              <input
                id="ai-model"
                type="text"
                value={aiModel}
                onChange={(e) => setAiModel(e.target.value)}
                placeholder="nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white focus:border-white focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 items-end">
            <div className="flex-1 w-full">
              <label htmlFor="ai-api-key" className="block text-xs text-zinc-400 mb-1">
                API Key {hasAiApiKey ? '(saved — enter new to replace)' : ''}
              </label>
              <input
                id="ai-api-key"
                type="password"
                value={aiApiKey}
                onChange={(e) => setAiApiKey(e.target.value)}
                placeholder={hasAiApiKey ? '••••••••••••••••' : 'sk-...'}
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white focus:border-white focus:outline-none"
              />
            </div>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('ai-test', async () => {
                  const res = await testAiConnection();
                  return `Nemotron connected: ${res.model} (${res.latencyMs}ms)`;
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/25 bg-white/10 px-4 py-2 text-xs font-medium text-white hover:bg-white/20 disabled:opacity-50 cursor-pointer shrink-0"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{busyAction === 'ai-test' ? 'Testing…' : 'Test AI Connection'}</span>
            </button>
          </div>
        </section>

        {/* Cloudflare Edge D1 & Render Backup (5-min Keep-Alive) */}
        <section className="glass-card p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Cloud className="w-5 h-5 text-white" />
              <div>
                <h3 className="text-base font-semibold text-white">
                  Cloudflare Edge D1 &amp; Render Backup (Auto-Sync + 5m Keep-Alive)
                </h3>
                <p className="text-xs text-zinc-400">
                  Auto-syncs encrypted metadata (zero-knowledge) to D1 and pings your Render backup every 5 min via Cloudflare Cron.
                </p>
              </div>
            </div>
            <span className="rounded-md border border-white/20 bg-black px-2 py-0.5 text-[11px] font-mono text-zinc-200">
              {edgeStatus?.enabled ? 'AUTO-SYNC ON' : 'TOKEN NEEDED'}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor="edge-url" className="block text-xs text-zinc-400 mb-1">
                Cloudflare Edge D1 URL
              </label>
              <input
                id="edge-url"
                type="url"
                value={edgeServerUrl}
                onChange={(e) => setEdgeServerUrl(e.target.value)}
                placeholder="https://maxxendata-edge.maxxen-brain.workers.dev"
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white focus:border-white focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="edge-token" className="block text-xs text-zinc-400 mb-1">
                Edge Companion Token {hasEdgeToken ? '(saved — enter new to replace)' : ''}
              </label>
              <input
                id="edge-token"
                type="password"
                value={edgeToken}
                onChange={(e) => setEdgeToken(e.target.value)}
                placeholder={hasEdgeToken ? '••••••••••••••••' : 'Paste COMPANION_TOKEN from Cloudflare'}
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white focus:border-white focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label htmlFor="render-backup-url" className="block text-xs text-zinc-400 mb-1">
              Render Backup Server URL (optional — kept warm every 5 min by Cloudflare Cron)
            </label>
            <input
              id="render-backup-url"
              type="url"
              value={renderBackupUrl}
              onChange={(e) => setRenderBackupUrl(e.target.value)}
              placeholder="https://maxxendata-backup.onrender.com"
              className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white focus:border-white focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-xs font-mono text-zinc-400">
              {edgeStatus?.lastError
                ? `Last error: ${edgeStatus.lastError}`
                : edgeStatus?.lastSyncAt
                  ? `Last sync: ${new Date(edgeStatus.lastSyncAt).toLocaleTimeString()} (↑${edgeStatus.lastPushedCount} ↓${edgeStatus.lastPulledCount})`
                  : 'No sync yet — save token & click Sync Now'}
            </span>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('edge-sync', async () => {
                  const res = await syncWithEdgeD1();
                  setEdgeStatus(res.status);
                  if (res.status.lastError) throw new Error(res.status.lastError);
                  return `Edge D1 synced: ${res.status.lastPushedCount} pushed, ${res.status.lastPulledCount} pulled.`;
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/25 bg-white/10 px-4 py-2 text-xs font-medium text-white hover:bg-white/20 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'edge-sync' ? 'animate-spin' : ''}`} />
              <span>{busyAction === 'edge-sync' ? 'Syncing D1…' : 'Sync with Edge D1 Now'}</span>
            </button>
          </div>
        </section>

        {/* PC App Auto-Updates (Vercel OTA) */}
        <section className="glass-card p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <RefreshCw className="w-5 h-5 text-white" />
              <div>
                <h3 className="text-base font-semibold text-white">
                  Desktop App Auto-Updates (Vercel OTA)
                </h3>
                <p className="text-xs text-zinc-400">
                  Installed:{' '}
                  <span className="font-mono text-zinc-200">
                    v{otaStatus?.current.versionName ?? '1.0.0'} (code {otaStatus?.current.versionCode ?? 100})
                  </span>
                  {' • '}
                  <span className="font-mono text-zinc-300">
                    {otaStatus?.current.isPackagedExe ? 'Windows Desktop (.exe)' : 'Node Local Server'}
                  </span>
                </p>
              </div>
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={autoCheckUpdates}
                onChange={(e) => setAutoCheckUpdates(e.target.checked)}
                className="rounded border-white/20 bg-black accent-white"
              />
              <span>Auto-Check on Launch</span>
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor="ota-url" className="block text-xs text-zinc-400 mb-1">Vercel OTA Server URL</label>
              <input
                id="ota-url"
                type="url"
                value={otaServerUrl}
                onChange={(e) => setOtaServerUrl(e.target.value)}
                placeholder="https://maxxendata-ota.vercel.app"
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white focus:border-white focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="ota-key" className="block text-xs text-zinc-400 mb-1">
                Optional OTA Access Key {hasOtaAccessKey ? '(saved)' : ''}
              </label>
              <input
                id="ota-key"
                type="password"
                value={otaAccessKey}
                onChange={(e) => setOtaAccessKey(e.target.value)}
                placeholder={hasOtaAccessKey ? '••••••••••••••••' : 'Optional shared secret'}
                className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-white focus:border-white focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('ota-check', async () => {
                  await saveOtaConfig({
                    otaServerUrl,
                    ...(otaAccessKey ? { otaAccessKey } : {}),
                    autoCheckUpdates,
                  });
                  const res = await checkPcOtaUpdate();
                  setOtaStatus(res.status);
                  window.dispatchEvent(new CustomEvent('maxxendata-ota-status', { detail: res.status }));
                  if (res.updateAvailable && res.status.availableRelease) {
                    return `Update ready: v${res.status.availableRelease.versionName} (code ${res.status.availableRelease.versionCode}) — use the top Update modal to install & relaunch.`;
                  }
                  return `MAXXENDATA v${res.status.current.versionName} (${res.status.current.versionCode}) is up to date.`;
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/25 bg-white/10 px-4 py-2 text-xs font-medium text-white hover:bg-white/20 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'ota-check' ? 'animate-spin' : ''}`} />
              <span>{busyAction === 'ota-check' ? 'Checking OTA…' : 'Check for PC Update'}</span>
            </button>
          </div>
        </section>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={busyAction !== null}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-white px-5 py-2.5 text-xs font-semibold text-black hover:bg-zinc-200 disabled:opacity-50 transition-colors cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{busyAction === 'save' ? 'Saving...' : 'Save Configuration'}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
