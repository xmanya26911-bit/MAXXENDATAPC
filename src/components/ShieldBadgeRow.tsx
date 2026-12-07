import { Check, Cloud, HardDrive, Minus, Smartphone } from 'lucide-react';
import type { EnvironmentMode } from '../types/vault';

interface ShieldBadgeRowProps {
  phoneSynced: boolean;
  pcSynced: boolean;
  hfSynced: boolean;
  environment?: EnvironmentMode;
  compact?: boolean;
}

export function ShieldBadgeRow({
  phoneSynced,
  pcSynced,
  hfSynced,
  environment = 'cloud-sandbox',
  compact = false,
}: ShieldBadgeRowProps) {
  const pcLabel = environment === 'windows-d' ? 'PC (D:\\)' : 'PC Vault';

  if (compact) {
    const layers = [
      { key: 'P', title: `Phone: ${phoneSynced ? 'Synced' : 'Pending'}`, ok: phoneSynced },
      { key: 'D', title: `${pcLabel}: ${pcSynced ? 'Synced' : 'Missing'}`, ok: pcSynced },
      { key: 'HF', title: `HF Bucket: ${hfSynced ? 'Synced' : 'Pending'}`, ok: hfSynced },
    ];
    return (
      <div
        className="inline-flex items-center divide-x divide-white/15 rounded-md border border-white/15 bg-black/90 text-[11px] font-mono"
        aria-label={`Protection status: Phone ${phoneSynced ? 'synced' : 'pending'}, PC ${pcSynced ? 'synced' : 'missing'}, HF ${hfSynced ? 'synced' : 'pending'}`}
      >
        {layers.map((layer) => (
          <span
            key={layer.key}
            title={layer.title}
            className={`px-1.5 py-0.5 flex items-center gap-0.5 ${
              layer.ok ? 'text-white' : 'text-zinc-600'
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
  ];

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {shields.map(({ label, ok, Icon }) => (
        <span
          key={label}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border whitespace-nowrap ${
            ok
              ? 'border-white/30 bg-white/10 text-white'
              : 'border-white/10 bg-[#0A0A0C] text-zinc-500'
          }`}
        >
          <Icon className="w-3.5 h-3.5 shrink-0" />
          <span>{label}</span>
          {ok ? (
            <Check className="w-3.5 h-3.5 text-white shrink-0" />
          ) : (
            <Minus className="w-3.5 h-3.5 text-zinc-600 shrink-0" />
          )}
        </span>
      ))}
    </div>
  );
}
