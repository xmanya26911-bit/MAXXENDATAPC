import React, { useState } from 'react';
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, ChevronDown, ChevronUp } from 'lucide-react';
import type { VaultHealth } from '../types/vault';
import { setupVault, unlockVault } from '../api/vaultClient';

interface VaultAuthScreenProps {
  health: VaultHealth;
  onAuthenticated: (health: VaultHealth) => void;
}

export function VaultAuthScreen({ health, onAuthenticated }: VaultAuthScreenProps) {
  const isSetup = !health.initialized;
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [importedSalt, setImportedSalt] = useState('');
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
          importedSaltBase64: importedSalt.trim() || undefined,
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
    <div className="min-h-screen bg-[#09090B] text-[#F4F4F5] flex flex-col">
      {health.environment === 'cloud-sandbox' && (
        <div className="border-b border-amber-500/20 bg-amber-950/20 px-4 py-2 text-center text-xs text-amber-200">
          Cloud Preview Mode — Export &amp; run <span className="font-mono font-medium">start-windows.bat</span> on Windows for <span className="font-mono font-medium">D:\MAXXENDATA</span>
        </div>
      )}

      <main className="flex-1 flex items-center justify-center px-6 py-12">
        <div className="w-full max-w-md border border-[#27272A] bg-[#121216] rounded-2xl p-8">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-10 h-10 rounded-xl bg-blue-600/15 border border-blue-500/30 flex items-center justify-center text-blue-400">
              {isSetup ? <ShieldCheck className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-white">
                {isSetup ? 'Initialize MAXXENDATA Vault' : 'Unlock MAXXENDATA Vault'}
              </h1>
              <p className="text-xs text-zinc-400">
                PBKDF2-SHA256 · 600,000 iterations · AES-256-GCM
              </p>
            </div>
          </div>

          <div className="mb-6 rounded-xl border border-[#27272A] bg-[#09090B] px-4 py-3 text-xs text-zinc-400 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span>Storage Root</span>
              <span className="font-mono text-zinc-200 truncate max-w-[230px]" title={health.vaultRootDir}>
                {health.vaultRootDir}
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
                  className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3.5 py-2.5 pr-10 text-sm text-white placeholder-zinc-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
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
                    className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowSaltInput((v) => !v)}
                    className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
                  >
                    {showSaltInput ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    <span>Import existing KDF salt from Android QR pairing</span>
                  </button>

                  {showSaltInput && (
                    <div className="mt-2">
                      <label htmlFor="imported-salt" className="block text-xs text-zinc-400 mb-1">
                        Base64 KDF Salt (optional)
                      </label>
                      <input
                        id="imported-salt"
                        type="text"
                        value={importedSalt}
                        onChange={(e) => setImportedSalt(e.target.value)}
                        placeholder="Paste 16-byte Base64 salt from Android"
                        className="w-full rounded-lg border border-[#27272A] bg-[#09090B] px-3 py-2 font-mono text-xs text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                      />
                    </div>
                  )}
                </div>

                <label className="flex items-start gap-2.5 pt-1 text-xs text-zinc-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeSamples}
                    onChange={(e) => setIncludeSamples(e.target.checked)}
                    className="mt-0.5 rounded border-[#27272A] bg-[#09090B] text-blue-600 focus:ring-blue-500"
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
              className="w-full flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors cursor-pointer"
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
