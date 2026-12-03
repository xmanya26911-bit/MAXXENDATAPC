import React, { useEffect, useState } from 'react';
import {
  Cloud,
  DownloadCloud,
  FolderOpen,
  Github,
  HardDrive,
  RefreshCw,
  Save,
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
  const [bucketName, setBucketName] = useState('');
  const [endpoint, setEndpoint] = useState('https://s3.huggingface.co');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [hasSavedSecret, setHasSavedSecret] = useState(false);

  const [ghOwner, setGhOwner] = useState('');
  const [ghRepo, setGhRepo] = useState('');
  const [ghBranch, setGhBranch] = useState('main');
  const [ghToken, setGhToken] = useState('');
  const [hasSavedGhToken, setHasSavedGhToken] = useState(false);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    fetchSettings()
      .then((res) => {
        setAutoLockMinutes(res.config.autoLockMinutes);
        setBucketName(res.config.hfBucket.bucketName);
        setEndpoint(res.config.hfBucket.endpoint || 'https://s3.huggingface.co');
        setAccessKeyId(res.config.hfBucket.accessKeyId);
        setHasSavedSecret(res.config.hfBucket.hasSecretAccessKey);
        setGhOwner(res.config.githubLedger.owner);
        setGhRepo(res.config.githubLedger.repo);
        setGhBranch(res.config.githubLedger.branch || 'main');
        setHasSavedGhToken(res.config.githubLedger.hasToken);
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
        hfBucket: {
          bucketName,
          endpoint,
          accessKeyId,
          ...(secretAccessKey ? { secretAccessKey } : {}),
        },
        githubLedger: {
          owner: ghOwner,
          repo: ghRepo,
          branch: ghBranch,
          ...(ghToken ? { token: ghToken } : {}),
        },
      });
      onHealthUpdate(res.health);
      if (secretAccessKey) {
        setHasSavedSecret(true);
        setSecretAccessKey('');
      }
      if (ghToken) {
        setHasSavedGhToken(true);
        setGhToken('');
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
          Configure Windows <span className="font-mono">D:\MAXXENDATA</span> local access, Hugging Face S3 Bucket blob backup, and your private GitHub encrypted manifest ledger.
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

      {/* Layer 2: Windows D:\MAXXENDATA Folder Link */}
      <section className="rounded-2xl border border-[#27272A] bg-[#121216] p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <HardDrive className="w-5 h-5 text-blue-400 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-base font-semibold text-white">
                Layer 2 — Local Storage Root ({health.environment === 'windows-d' ? 'D:\\MAXXENDATA' : 'Sandbox'})
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Active server path: <span className="font-mono text-zinc-200">{health.vaultRootDir}</span>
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
        {linkedFolderNotice && (
          <p className="text-xs text-amber-300">{linkedFolderNotice}</p>
        )}
      </section>

      <form onSubmit={handleSave} className="space-y-6">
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
              <div>
                <label htmlFor="hf-bucket" className="block text-xs text-zinc-400 mb-1">Bucket Name</label>
                <input
                  id="hf-bucket"
                  type="text"
                  value={bucketName}
                  onChange={(e) => setBucketName(e.target.value)}
                  placeholder="maxxendata-vault-bucket"
                  className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="hf-endpoint" className="block text-xs text-zinc-400 mb-1">S3 Endpoint</label>
                <input
                  id="hf-endpoint"
                  type="url"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder="https://s3.huggingface.co"
                  className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="hf-key" className="block text-xs text-zinc-400 mb-1">Access Key ID (HFAK...)</label>
                <input
                  id="hf-key"
                  type="text"
                  value={accessKeyId}
                  onChange={(e) => setAccessKeyId(e.target.value)}
                  placeholder="HFAK..."
                  className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="hf-secret" className="block text-xs text-zinc-400 mb-1">
                  Secret Access Key {hasSavedSecret ? '(saved — enter new to replace)' : ''}
                </label>
                <input
                  id="hf-secret"
                  type="password"
                  value={secretAccessKey}
                  onChange={(e) => setSecretAccessKey(e.target.value)}
                  placeholder={hasSavedSecret ? '••••••••••••••••' : 'Enter S3 secret access key'}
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
                    return `Restored ${res.restored} missing/corrupted files from HF Bucket.${res.errors.length ? ` (${res.errors.length} errors)` : ''}`;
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
                    value={ghOwner}
                    onChange={(e) => setGhOwner(e.target.value)}
                    placeholder="username"
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="gh-repo" className="block text-xs text-zinc-400 mb-1">Private Repo Name</label>
                  <input
                    id="gh-repo"
                    type="text"
                    value={ghRepo}
                    onChange={(e) => setGhRepo(e.target.value)}
                    placeholder="maxxendata-ledger"
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="gh-branch" className="block text-xs text-zinc-400 mb-1">Branch</label>
                <input
                  id="gh-branch"
                  type="text"
                  value={ghBranch}
                  onChange={(e) => setGhBranch(e.target.value)}
                  placeholder="main"
                  className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="gh-token" className="block text-xs text-zinc-400 mb-1">
                  Personal Access Token {hasSavedGhToken ? '(saved — enter new to replace)' : ''}
                </label>
                <input
                  id="gh-token"
                  type="password"
                  value={ghToken}
                  onChange={(e) => setGhToken(e.target.value)}
                  placeholder={hasSavedGhToken ? '••••••••••••••••' : 'github_pat_...'}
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
                    return `Encrypted manifest.enc pushed (${res.itemCount} entries, commit ${res.commitSha.slice(0, 7)}).`;
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242D] disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 text-blue-400" />
                <span>{busyAction === 'gh-push' ? 'Pushing...' : 'Push Encrypted manifest.enc'}</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('gh-restore', async () => {
                    const res = await restoreGitHubLedger();
                    return `Restored ${res.restoredItems} encrypted index entries from GitHub Ledger.`;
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

        {/* Auto-lock + Save */}
        <div className="rounded-2xl border border-[#27272A] bg-[#121216] px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <label htmlFor="autolock-select" className="text-xs font-medium text-zinc-300">
              In-Memory Master Key Auto-Lock
            </label>
            <select
              id="autolock-select"
              value={autoLockMinutes}
              onChange={(e) => setAutoLockMinutes(Number(e.target.value))}
              className="rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-1.5 text-xs text-white focus:border-blue-500 focus:outline-none"
            >
              <option value={5}>5 minutes</option>
              <option value={15}>15 minutes</option>
              <option value={30}>30 minutes</option>
              <option value={60}>60 minutes</option>
              <option value={120}>120 minutes</option>
            </select>
          </div>

          <button
            type="submit"
            disabled={busyAction !== null}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-5 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{busyAction === 'save' ? 'Saving...' : 'Save Configuration'}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
