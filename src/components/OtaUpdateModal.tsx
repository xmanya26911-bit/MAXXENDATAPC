import React from 'react';
import { CheckCircle2, Download, RefreshCw, ShieldCheck, X } from 'lucide-react';
import type { PcOtaStatusResponse } from '../types/vault';
import { formatBytes } from '../utils/vaultHelpers';

interface OtaUpdateModalProps {
  status: PcOtaStatusResponse;
  onDismiss: () => void;
  onInstall: () => void;
}

export function OtaUpdateModal({ status, onDismiss, onInstall }: OtaUpdateModalProps) {
  const release = status.availableRelease;
  if (!release) return null;

  const isBusy = status.downloading || status.phase === 'verifying' || status.phase === 'restarting';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ota-update-title"
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md rounded-2xl border border-white/20 bg-[#09090B] p-6 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <img
              src="/maxxen-icon.svg"
              alt=""
              className="w-10 h-10 rounded-xl border border-white/20 bg-black object-cover shrink-0"
            />
            <div>
              <span className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-white">
                Vercel OTA Update
              </span>
              <h2 id="ota-update-title" className="text-base font-semibold text-white mt-1">
                Update Available: v{release.versionName}
              </h2>
            </div>
          </div>
          {!isBusy && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Later"
              className="rounded-lg p-1.5 text-zinc-400 hover:text-white hover:bg-white/10 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="rounded-xl border border-white/10 bg-black p-3.5 text-xs space-y-1.5">
          <div className="flex justify-between text-zinc-400">
            <span>Installed</span>
            <span className="font-mono text-zinc-200">
              v{status.current.versionName} (code {status.current.versionCode})
            </span>
          </div>
          <div className="flex justify-between text-zinc-400">
            <span>New Release</span>
            <span className="font-mono text-white font-semibold">
              v{release.versionName} (code {release.versionCode})
            </span>
          </div>
          {release.sizeBytes > 0 && (
            <div className="flex justify-between text-zinc-400">
              <span>Package Size</span>
              <span className="font-mono text-zinc-200">{formatBytes(release.sizeBytes)}</span>
            </div>
          )}
          {release.sha256 && (
            <div className="flex justify-between text-zinc-400">
              <span>SHA-256</span>
              <span className="font-mono text-zinc-300">{release.sha256.slice(0, 16)}…</span>
            </div>
          )}
        </div>

        {release.releaseNotes && (
          <p className="text-xs text-zinc-300 whitespace-pre-wrap rounded-xl border border-white/10 bg-[#111114] p-3 max-h-28 overflow-y-auto">
            {release.releaseNotes}
          </p>
        )}

        {(isBusy || status.phase === 'downloaded') && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-zinc-200 font-medium inline-flex items-center gap-1.5">
                {status.phase === 'restarting' ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-white" />
                    <span>Swapping MAXXENDATA.exe &amp; restarting…</span>
                  </>
                ) : status.phase === 'verifying' ? (
                  <>
                    <ShieldCheck className="w-3.5 h-3.5 text-white" />
                    <span>Verifying SHA-256 signature…</span>
                  </>
                ) : status.phase === 'downloaded' ? (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-white" />
                    <span>Verified &amp; saved: {status.downloadedFilePath}</span>
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5 text-white" />
                    <span>Downloading verified Windows build…</span>
                  </>
                )}
              </span>
              <span className="font-mono text-zinc-300 tabular-nums">{status.downloadProgress}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-zinc-900 overflow-hidden">
              <div
                className="h-full bg-white transition-all duration-150"
                style={{ width: `${status.downloadProgress}%` }}
              />
            </div>
          </div>
        )}

        {status.error && (
          <div className="rounded-lg border border-red-500/35 bg-red-950/30 px-3 py-2 text-xs text-red-200">
            {status.error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2.5 pt-1">
          {!isBusy && (
            <button
              type="button"
              onClick={onDismiss}
              className="rounded-lg border border-white/15 bg-[#111114] px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white hover:bg-[#1a1a1f] cursor-pointer"
            >
              Later
            </button>
          )}
          <button
            type="button"
            disabled={isBusy}
            onClick={onInstall}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-black hover:bg-zinc-200 disabled:opacity-50 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>
              {status.phase === 'restarting'
                ? 'Restarting…'
                : isBusy
                  ? `Updating ${status.downloadProgress}%`
                  : status.current.isPackagedExe
                    ? 'Update & Relaunch'
                    : 'Download Verified EXE'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
