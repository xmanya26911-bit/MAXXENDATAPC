import React, { useEffect, useState } from 'react';
import {
  Cloud,
  DownloadCloud,
  FolderOpen,
  Github,
  HardDrive,
  RefreshCw,
  Save,
  Shield,
  UploadCloud,
} from 'lucide-react';
import {
  fetchSettings,
  pushGitHubLedger,
  restoreFromHF,
  restoreGitHubLedger,
  saveSettings,
  syncPendingToHF,
} from '../api/vaultClient';
import type { VaultHealth } from '../types/vault';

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

  const [githubOwner, setGithubOwner] = useState('');
  const [githubRepo, setGithubRepo] = useState('');
  const [githubBranch, setGithubBranch] = useState('main');
  const [githubManifestPath, setGithubManifestPath] = useState('manifest.enc');
  const [githubPat, setGithubPat] = useState('');
  const [hasGithubPat, setHasGithubPat] = useState(false);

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
        setGithubOwner(res.config.githubOwner);
        setGithubRepo(res.config.githubRepo);
        setGithubBranch(res.config.githubBranch || 'main');
        setGithubManifestPath(res.config.githubManifestPath || 'manifest.enc');
        setHasGithubPat(res.config.hasGithubPat);
      })
      .catch(() => {});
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
        githubOwner,
        githubRepo,
        githubBranch,
        githubManifestPath,
        ...(githubPat ? { githubPat } : {}),
      });
      onHealthUpdate(res.health);
      if (hfSecretKey) {
        setHasHfSecretKey(true);
        setHfSecretKey('');
      }
      if (githubPat) {
        setHasGithubPat(true);
        setGithubPat('');
      }
      setFeedback({ type: 'ok', text: 'Sync & security settings saved to vault database.' });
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
          4-Layer Hybrid Sync &amp; Storage Configuration
        </h2>
        <p className="text-sm text-zinc-400 mt-1">
          Configure Windows <span className="font-mono">D:\MAXXENDATA</span> local access, Android Bearer token, Hugging Face S3 Bucket keys, and GitHub <span className="font-mono">manifest.enc</span> ledger.
        </p>
      </div>

      {feedback && (
        <div
          role="status"
          className={`rounded-xl border px-4 py-3 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-950/25 text-emerald-200'
              : 'border-red-500/30 bg-red-950/30 text-red-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <section className="rounded-2xl border border-[#27272A] bg-[#121216] p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <HardDrive className="w-5 h-5 text-blue-400 mt-0.5 shrink-0" />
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
            className="inline-flex items-center gap-2 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3.5 py-2 text-xs font-medium text-zinc-100 hover:bg-[#24242D] transition-colors cursor-pointer shrink-0"
          >
            <FolderOpen className="w-4 h-4 text-amber-400" />
            <span>Link Local D:\MAXXENDATA Folder</span>
          </button>
        </div>

        {linkedFolderName && (
          <p className="text-xs text-emerald-300 font-mono">
            Browser File System Access linked: {linkedFolderName}
          </p>
        )}
        {linkedFolderNotice && <p className="text-xs text-amber-300">{linkedFolderNotice}</p>}
      </section>

      <form onSubmit={handleSave} className="space-y-6">
        <section className="rounded-2xl border border-[#27272A] bg-[#121216] p-6 space-y-3">
          <div className="flex items-center gap-2.5">
            <Shield className="w-5 h-5 text-blue-400" />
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
                className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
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
                className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 text-xs text-white focus:border-blue-500 focus:outline-none"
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

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Layer 3: Hugging Face Storage Bucket (S3) */}
          <section className="rounded-2xl border border-[#27272A] bg-[#121216] p-6 space-y-4">
            <div className="flex items-center gap-2.5">
              <Cloud className="w-5 h-5 text-amber-400" />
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
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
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
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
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
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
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
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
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
                  className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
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
                  className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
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
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242D] disabled:opacity-50 cursor-pointer"
              >
                <UploadCloud className="w-3.5 h-3.5 text-blue-400" />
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
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242D] disabled:opacity-50 cursor-pointer"
              >
                <DownloadCloud className="w-3.5 h-3.5 text-emerald-400" />
                <span>{busyAction === 'hf-restore' ? 'Restoring...' : 'Restore Missing Files from HF Bucket'}</span>
              </button>
            </div>
          </section>

          {/* Layer 4: Private GitHub Encrypted Ledger */}
          <section className="rounded-2xl border border-[#27272A] bg-[#121216] p-6 space-y-4">
            <div className="flex items-center gap-2.5">
              <Github className="w-5 h-5 text-zinc-200" />
              <h3 className="text-base font-semibold text-white">
                Layer 4 — Private GitHub Encrypted Ledger
              </h3>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="gh-owner" className="block text-xs text-zinc-400 mb-1">GitHub Owner</label>
                  <input
                    id="gh-owner"
                    type="text"
                    value={githubOwner}
                    onChange={(e) => setGithubOwner(e.target.value)}
                    placeholder="username"
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="gh-repo" className="block text-xs text-zinc-400 mb-1">Private Repo Name</label>
                  <input
                    id="gh-repo"
                    type="text"
                    value={githubRepo}
                    onChange={(e) => setGithubRepo(e.target.value)}
                    placeholder="maxxendata-ledger"
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="gh-branch" className="block text-xs text-zinc-400 mb-1">Branch</label>
                  <input
                    id="gh-branch"
                    type="text"
                    value={githubBranch}
                    onChange={(e) => setGithubBranch(e.target.value)}
                    placeholder="main"
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="gh-manifest" className="block text-xs text-zinc-400 mb-1">Manifest Path</label>
                  <input
                    id="gh-manifest"
                    type="text"
                    value={githubManifestPath}
                    onChange={(e) => setGithubManifestPath(e.target.value)}
                    placeholder="manifest.enc"
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="gh-token" className="block text-xs text-zinc-400 mb-1">
                  GitHub PAT {hasGithubPat ? '(saved — enter new to replace)' : ''}
                </label>
                <input
                  id="gh-token"
                  type="password"
                  value={githubPat}
                  onChange={(e) => setGithubPat(e.target.value)}
                  placeholder={hasGithubPat ? '••••••••••••••••' : 'github_pat_...'}
                  className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="pt-2 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('gh-push', async () => {
                    const res = await pushGitHubLedger();
                    return `Encrypted ${githubManifestPath} merged & pushed (${res.itemCount} entries, commit ${res.commitSha.slice(0, 7)}).`;
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242D] disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 text-blue-400" />
                <span>{busyAction === 'gh-push' ? 'Syncing...' : 'Merge & Push manifest.enc'}</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('gh-restore', async () => {
                    const res = await restoreGitHubLedger();
                    return `Merged ${res.restoredItems} encrypted entries from GitHub Ledger.`;
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242D] disabled:opacity-50 cursor-pointer"
              >
                <DownloadCloud className="w-3.5 h-3.5 text-emerald-400" />
                <span>{busyAction === 'gh-restore' ? 'Restoring...' : 'Restore Index from GitHub Ledger'}</span>
              </button>
            </div>
          </section>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={busyAction !== null}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{busyAction === 'save' ? 'Saving...' : 'Save Configuration'}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
