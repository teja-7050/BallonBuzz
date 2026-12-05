import { cn } from '@/lib/utils';

/** The brand of a WhatsApp number: a coloured chip with its short code (BB, BU…) or name. */
export function BrandBadge({ account, full = false, className }) {
  if (!account) return null;
  const color = account.color || '#64748b';
  const label = full ? (account.brand_name || account.display_name || `+${account.display_phone}`) : (account.short_code || (account.brand_name || '?').slice(0, 2).toUpperCase());
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-px text-[11px] font-extrabold', className)}
      style={{ backgroundColor: `${color}1f`, color }} title={account.brand_name || account.display_name || undefined}>
      <span className="size-1.5 rounded-full" style={{ backgroundColor: color }} aria-hidden />
      {label}
    </span>
  );
}

/** "Balloons Unlimited · +91 90000 11111" */
export const numberLabel = (a) => [a?.brand_name || a?.display_name, a?.display_phone && `+${a.display_phone}`].filter(Boolean).join(' · ');
