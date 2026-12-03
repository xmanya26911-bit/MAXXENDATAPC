import { Check, Cloud, Github, HardDrive, Minus, Smartphone } from 'lucide-react';
import type { EnvironmentMode } from '../types/vault';

interface ShieldBadgeRowProps {
  phoneSynced: boolean;
  pcSynced: boolean;
  hfSynced: boolean;
  githubSynced: boolean;
  environment?: EnvironmentMode;
  compact?: boolean;
}

export function ShieldBadgeRow({
  phoneSynced,
  pcSynced,
  hfSynced,
  githubSynced,
  environment = 'cloud-sandbox',
  compact = false,
}: ShieldBadgeRowProps) {
  const pcLabel = environment === 'windows-d' ? 'PC (D:\\)' : 'PC Vault';

  if (compact) {
    const layers = [
      { key: 'P', title: `Phone: ${phoneSynced ? 'Synced' : 'Pending'}`, ok: phoneSynced },
      { key: 'D', title: `${pcLabel}: ${pcSynced ? 'Synced' : 'Missing'}`, ok: pcSynced },
      { key: 'HF', title: `HF Bucket: ${hfSynced ? 'Synced' : 'Pending'}`, ok: hfSynced },
      { key: 'GH', title: `GitHub Ledger: ${githubSynced ? 'Synced' : 'Pending'}`, ok: githubSynced },
    ];
    return (
      <div
        className="inline-flex items-center divide-x divide-[#27272A] rounded-md border border-[#27272A] bg-[#09090B]/90 text-[11px] font-mono"
        aria-label={`Protection status: Phone ${phoneSynced ? 'synced' : 'pending'}, PC ${pcSynced ? 'synced' : 'missing'}, HF ${hfSynced ? 'synced' : 'pending'}, GitHub ${githubSynced ? 'synced' : 'pending'}`}
      >
        {layers.map((layer) => (
          <span
            key={layer.key}
            title={layer.title}
            className={`px-1.5 py-0.5 flex items-center gap-0.5 ${
              layer.ok ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <span>{layer.key}</span>
            {layer.ok ? <Check className="w-2.5 h-2.5" /> : <Minus className="w-2.5 h-2.5" />}
          </span>
        ))}
      </div>
    );
  }

  const shields = [
    { label: 'Phone', ok: phoneSynced, Icon: Smartphone },
    { label: pcLabel, ok: pcSynced, Icon: HardDrive },
    { label: 'HF Bucket', ok: hfSynced, Icon: Cloud },
    { label: 'GitHub Ledger', ok: githubSynced, Icon: Github },
  ];

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {shields.map(({ label, ok, Icon }) => (
        <span
          key={label}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border whitespace-nowrap ${
            ok
              ? 'border-emerald-500/30 bg-emerald-950/25 text-emerald-300'
              : 'border-[#27272A] bg-[#121216] text-zinc-400'
          }`}
        >
          <Icon className="w-3.5 h-3.5 shrink-0" />
          <span>{label}</span>
          {ok ? (
            <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          ) : (
            <Minus className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          )}
        </span>
      ))}
    </div>
  );
}
