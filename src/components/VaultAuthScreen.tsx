import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Eye, EyeOff, KeyRound } from 'lucide-react';
import { setupVault, unlockVault } from '../api/vaultClient';
import type { VaultHealth } from '../types/vault';

interface VaultAuthScreenProps {
  health: VaultHealth;
  onAuthenticated: (health: VaultHealth) => void;
}

export function VaultAuthScreen({ health, onAuthenticated }: VaultAuthScreenProps) {
  const isSetup = !health.initialized;
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [saltHex, setSaltHex] = useState('');
  const [showSaltInput, setShowSaltInput] = useState(false);
  const [includeSamples, setIncludeSamples] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (passphrase.length < 4) {
      setError('Master Passphrase must be at least 4 characters.');
      return;
    }

    if (isSetup && passphrase !== confirmPassphrase) {
      setError('Passphrases do not match.');
      return;
    }

    setSubmitting(true);
    try {
      if (isSetup) {
        const res = await setupVault({
          passphrase,
          confirmPassphrase,
          saltHex: saltHex.trim() || undefined,
          includeSamples,
        });
        onAuthenticated(res.health);
      } else {
        const res = await unlockVault(passphrase);
        onAuthenticated(res.health);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-black text-zinc-100 flex flex-col">
      {health.environment === 'cloud-sandbox' && (
        <div className="border-b border-white/15 bg-zinc-950 px-4 py-2 text-center text-xs text-zinc-300">
          Cloud Preview Mode — Export &amp; run <span className="font-mono font-medium text-white">start-windows.bat</span> on Windows for <span className="font-mono font-medium text-white">D:\MAXXENDATA</span>
        </div>
      )}

      <main className="flex-1 flex items-center justify-center px-6 py-12">
        <div className="w-full max-w-md border border-white/15 bg-[#09090B] rounded-2xl p-8 shadow-2xl">
          <div className="flex items-center gap-3.5 mb-6">
            <img
              src="/maxxen-icon.svg"
              alt="MAXXEN"
              className="w-12 h-12 rounded-xl border border-white/20 bg-black object-cover shrink-0"
            />
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-white">
                {isSetup ? 'Initialize MAXXENDATA PC Vault' : 'Unlock MAXXENDATA PC Vault'}
              </h1>
              <p className="text-xs text-zinc-400">
                PBKDF2-HMAC-SHA256 · 310,000 iterations · MXD1 AES-256-GCM
              </p>
            </div>
          </div>

          <div className="mb-6 rounded-xl border border-white/10 bg-black px-4 py-3 text-xs text-zinc-400 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span>Storage Root</span>
              <span className="font-mono text-zinc-200 truncate max-w-[230px]" title={health.vaultRoot}>
                {health.vaultRoot}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>Key Custody</span>
              <span className="text-zinc-300">RAM-only · Never stored on disk</span>
            </div>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="master-passphrase" className="block text-xs font-medium text-zinc-300 mb-1.5">
                Master Passphrase
              </label>
              <div className="relative">
                <input
                  id="master-passphrase"
                  type={showPassword ? 'text' : 'password'}
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="Enter zero-knowledge passphrase"
                  autoFocus
                  required
                  className="w-full rounded-lg border border-white/15 bg-black px-3.5 py-2.5 pr-10 text-sm text-white placeholder-zinc-500 focus:border-white focus:outline-none focus:ring-1 focus:ring-white/40"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide passphrase' : 'Show passphrase'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-200"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {isSetup && (
              <>
                <div>
                  <label htmlFor="confirm-passphrase" className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Confirm Master Passphrase
                  </label>
                  <input
                    id="confirm-passphrase"
                    type={showPassword ? 'text' : 'password'}
                    value={confirmPassphrase}
                    onChange={(e) => setConfirmPassphrase(e.target.value)}
                    placeholder="Re-enter passphrase to verify"
                    required
                    className="w-full rounded-lg border border-white/15 bg-black px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-white focus:outline-none focus:ring-1 focus:ring-white/40"
                  />
                </div>

                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowSaltInput((v) => !v)}
                    className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
                  >
                    {showSaltInput ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    <span>Configure custom 16-byte hex salt (optional)</span>
                  </button>

                  {showSaltInput && (
                    <div className="mt-2">
                      <label htmlFor="imported-salt" className="block text-xs text-zinc-400 mb-1">
                        32-char hex saltHex (defaults to Android v1 salt)
                      </label>
                      <input
                        id="imported-salt"
                        type="text"
                        value={saltHex}
                        onChange={(e) => setSaltHex(e.target.value)}
                        placeholder="4d415858454e444154415f56315f5341"
                        className="w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-xs text-zinc-200 placeholder-zinc-600 focus:border-white focus:outline-none"
                      />
                    </div>
                  )}
                </div>

                <label className="flex items-start gap-2.5 pt-1 text-xs text-zinc-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeSamples}
                    onChange={(e) => setIncludeSamples(e.target.checked)}
                    className="mt-0.5 rounded border-white/20 bg-black accent-white"
                  />
                  <span>
                    Encrypt 4 sample photographs into <span className="font-mono text-zinc-400">blobs/</span> on setup to explore timeline &amp; integrity tools
                  </span>
                </label>
              </>
            )}

            {error && (
              <div role="alert" className="rounded-lg border border-red-500/30 bg-red-950/30 px-3.5 py-2.5 text-xs text-red-300">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2 rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-black hover:bg-zinc-200 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <KeyRound className="w-4 h-4" />
              <span>
                {submitting
                  ? 'Deriving 256-bit Master Key...'
                  : isSetup
                    ? 'Create Encrypted Vault'
                    : 'Unlock Vault'}
              </span>
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
