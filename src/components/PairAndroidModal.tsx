import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, QrCode, Smartphone, X } from 'lucide-react';
import { fetchSettings } from '../api/vaultClient';
import type { AndroidPairingPayload } from '../types/vault';

interface PairAndroidModalProps {
  onClose: () => void;
}

export function PairAndroidModal({ onClose }: PairAndroidModalProps) {
  const [payload, setPayload] = useState<AndroidPairingPayload | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    fetchSettings()
      .then(async (res) => {
        if (!active) return;
        setPayload(res.pairingPayload);
        const qrJson = JSON.stringify(res.pairingPayload);
        const url = await QRCode.toDataURL(qrJson, {
          width: 260,
          margin: 2,
          color: {
            dark: '#09090B',
            light: '#FFFFFF',
          },
        });
        if (active) setQrDataUrl(url);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to generate pairing QR.');
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  function handleCopy() {
    if (!payload) return;
    navigator.clipboard.writeText(JSON.stringify(payload, null, 2)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Pair Android App (QR Code)"
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-xl rounded-2xl border border-[#27272A] bg-[#121216] overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#27272A]">
          <div className="flex items-center gap-2.5">
            <QrCode className="w-5 h-5 text-blue-400" />
            <h2 className="text-base font-semibold text-white">Pair Android MAXXENDATA App</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close pairing modal"
            className="p-1.5 rounded-lg border border-[#27272A] text-zinc-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-950/30 p-3 text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="flex flex-col sm:flex-row gap-6 items-center">
            <div className="w-[220px] h-[220px] shrink-0 rounded-xl bg-white p-2 flex items-center justify-center border border-[#27272A]">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt="Android MAXXENDATA QR pairing code"
                  className="w-full h-full object-contain"
                />
              ) : (
                <span className="text-xs text-zinc-600">Generating QR...</span>
              )}
            </div>

            <div className="flex-1 space-y-3 text-xs">
              <div className="flex items-center gap-2 text-zinc-200 font-medium">
                <Smartphone className="w-4 h-4 text-blue-400" />
                <span>Scan with Kotlin Android Companion</span>
              </div>
              <p className="text-zinc-400 leading-relaxed">
                Shares the server endpoint, PBKDF2-SHA256 salt (600,000 iterations), and Layer 3/4 bucket targets. Your Master Passphrase is never included in the QR code.
              </p>

              {payload && (
                <div className="rounded-lg border border-[#27272A] bg-[#09090B] p-3 space-y-1.5 font-mono text-[11px]">
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">serverUrl</span>
                    <span className="text-zinc-200 truncate max-w-[180px]">{payload.serverUrl}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">kdfIterations</span>
                    <span className="text-zinc-200">{payload.kdfIterations}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">kdfSalt</span>
                    <span className="text-zinc-200 truncate max-w-[180px]">{payload.kdfSalt}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">hfBucket</span>
                    <span className="text-zinc-200 truncate max-w-[180px]">
                      {payload.hfBucketConfig.bucketName || 'Not set'}
                    </span>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="border-t border-[#27272A] pt-4 flex items-center justify-between gap-4 text-xs">
            <span className="text-zinc-400 font-mono truncate">
              POST /api/check-dedup · PUT /api/upload/chunk
            </span>
            <button
              type="button"
              onClick={handleCopy}
              disabled={!payload}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#27272A] bg-[#1A1A20] px-3 py-1.5 font-medium text-zinc-200 hover:bg-[#24242D] cursor-pointer shrink-0"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Copied JSON' : 'Copy Pairing JSON'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
