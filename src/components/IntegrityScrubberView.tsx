import { useState } from 'react';
import { CheckCircle2, RefreshCw, ShieldAlert, ShieldCheck, Wrench } from 'lucide-react';
import { repairCorruptedBlob, runScrubber } from '../api/vaultClient';
import type { ScrubberReport, VaultHealth } from '../types/vault';

interface IntegrityScrubberViewProps {
  onHealthUpdate: (h: VaultHealth) => void;
  onDataRefresh: () => Promise<void>;
}

export function IntegrityScrubberView({
  onHealthUpdate,
  onDataRefresh,
}: IntegrityScrubberViewProps) {
  const [report, setReport] = useState<ScrubberReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [repairingId, setRepairingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleRunScan() {
    setScanning(true);
    setError(null);
    try {
      const res = await runScrubber();
      setReport(res.report);
      onHealthUpdate(res.health);
      await onDataRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Integrity scan failed.');
    } finally {
      setScanning(false);
    }
  }

  async function handleRepair(dedupId: string) {
    setRepairingId(dedupId);
    setError(null);
    try {
      const res = await repairCorruptedBlob(dedupId);
      onHealthUpdate(res.health);
      await handleRunScan();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Repair from HF Bucket failed.');
    } finally {
      setRepairingId(null);
    }
  }

  return (
    <div className="w-full space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-white tracking-tight">
            Bit-Rot Integrity Scrubber
          </h2>
          <p className="text-sm text-zinc-400 mt-1">
            Reads every encrypted <span className="font-mono">blobs/&lt;dedupId&gt;.mxd</span> file on disk and verifies its SHA-256 digest against the vault ledger.
          </p>
        </div>
        <button
          type="button"
          disabled={scanning}
          onClick={handleRunScan}
          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors cursor-pointer shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${scanning ? 'animate-spin' : ''}`} />
          <span>{scanning ? 'Scanning .mxd Blobs...' : 'Run Integrity Scan'}</span>
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-xs text-red-200">
          {error}
        </div>
      )}

      {!report ? (
        <div className="rounded-2xl border border-[#27272A] bg-[#121216] p-10 text-center">
          <ShieldCheck className="w-10 h-10 text-blue-400 mx-auto mb-3" />
          <h3 className="text-base font-medium text-white mb-1">Ready to audit vault blobs</h3>
          <p className="text-xs text-zinc-400 max-w-md mx-auto">
            Click &ldquo;Run Integrity Scan&rdquo; to compute fresh SHA-256 checksums for every stored <span className="font-mono">.mxd</span> file and verify zero bit-rot corruption.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="rounded-xl border border-[#27272A] bg-[#121216] p-4">
              <p className="text-xs text-zinc-400">Blobs Scanned</p>
              <p className="text-2xl font-semibold text-white font-mono mt-1 tabular-nums">{report.totalChecked}</p>
            </div>
            <div className="rounded-xl border border-[#27272A] bg-[#121216] p-4">
              <p className="text-xs text-zinc-400">Verified</p>
              <p className="text-2xl font-semibold text-emerald-400 font-mono mt-1 tabular-nums">{report.verifiedCount}</p>
            </div>
            <div className="rounded-xl border border-[#27272A] bg-[#121216] p-4">
              <p className="text-xs text-zinc-400">Corrupted</p>
              <p className="text-2xl font-semibold text-red-400 font-mono mt-1 tabular-nums">{report.corruptedCount}</p>
            </div>
            <div className="rounded-xl border border-[#27272A] bg-[#121216] p-4">
              <p className="text-xs text-zinc-400">Missing</p>
              <p className="text-2xl font-semibold text-amber-400 font-mono mt-1 tabular-nums">{report.missingCount}</p>
            </div>
          </div>

          <div className="rounded-2xl border border-[#27272A] bg-[#121216] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#27272A] text-zinc-400 bg-[#09090B]/50">
                    <th className="px-4 py-3 font-medium">File</th>
                    <th className="px-4 py-3 font-medium">Blob Key</th>
                    <th className="px-4 py-3 font-medium">SHA-256 Digest</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 font-medium text-right">Recovery</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#27272A]">
                  {report.results.map((row) => (
                    <tr key={row.dedupId} className="hover:bg-[#1A1A20]/60">
                      <td className="px-4 py-3 font-medium text-zinc-100">{row.originalFilename}</td>
                      <td className="px-4 py-3 font-mono text-zinc-400">
                        blobs/{row.dedupId.slice(0, 16)}….mxd
                      </td>
                      <td className="px-4 py-3 font-mono text-zinc-400">
                        {row.expectedSha256.slice(0, 16)}…
                      </td>
                      <td className="px-4 py-3">
                        {row.status === 'verified' ? (
                          <span className="inline-flex items-center gap-1.5 text-emerald-400 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Verified</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-red-400 font-medium">
                            <ShieldAlert className="w-3.5 h-3.5" />
                            <span>{row.status === 'missing' ? 'Missing' : 'Corrupted'}</span>
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {row.status !== 'verified' ? (
                          <button
                            type="button"
                            disabled={repairingId === row.dedupId}
                            onClick={() => handleRepair(row.dedupId)}
                            className="inline-flex items-center gap-1.5 rounded-md bg-amber-600/20 border border-amber-500/40 px-2.5 py-1 text-xs font-medium text-amber-200 hover:bg-amber-600/30 cursor-pointer"
                          >
                            <Wrench className="w-3 h-3" />
                            <span>{repairingId === row.dedupId ? 'Repairing...' : 'Auto-Repair from HF'}</span>
                          </button>
                        ) : (
                          <span className="text-zinc-500">Healthy</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
