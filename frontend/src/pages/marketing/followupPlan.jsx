import { useQuery } from '@tanstack/react-query';
import { Plus, Trash } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { api } from '@/lib/api';

/** The follow-up plan (days + templates) and the templates it can use. */
export function useFollowupPlan(enabled = true) {
  return useQuery({ queryKey: ['followup-plan'], enabled, queryFn: async () => (await api.get('/followup-plan')).data });
}

const STATUS = { approved: 'approved', pending: 'waiting for Meta approval', rejected: 'rejected by Meta', draft: 'not submitted', paused: 'paused by Meta', disabled: 'disabled' };
const bodyOf = (t) => (t?.components || []).find((c) => c.type === 'BODY')?.text || '';
const buttonsOf = (t) => ((t?.components || []).find((c) => c.type === 'BUTTONS')?.buttons || []).map((b) => b.text);

/** A WhatsApp-style preview of a template body with its quick-reply buttons. */
export function TemplatePreview({ body, buttons = [], className = 'text-xs' }) {
  return (
    <div className={className}>
      <p className="rounded-md bg-[#d9fdd3] px-2.5 py-1.5 whitespace-pre-line text-[#111b21] dark:bg-[#005c4b] dark:text-[#e9edef]">{body}</p>
      {buttons.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {buttons.map((b) => <span key={b} className="rounded-md border bg-card px-2 py-0.5 font-bold text-sky-600 dark:text-sky-400">↩ {b}</span>)}
        </div>
      )}
    </div>
  );
}

/** Rows of "after N days → template" (mode "before": N days before the birthday, 0 = on the day). */
export function StepsEditor({ steps, onChange, templates = [], disabled, mode = 'after' }) {
  const before = mode === 'before';
  const key = before ? 'days_before' : 'days';
  const byName = Object.fromEntries(templates.map((t) => [t.name, t]));
  const setStep = (i, patch) => onChange(steps.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const last = Number(steps[steps.length - 1]?.[key] || 0);
  const next = before ? { days_before: Math.max(0, last - 2), template: null } : { days: Math.min(60, last + 3), template: null };
  return (
    <div className="space-y-3">
      {steps.map((s, i) => {
        const t = byName[s.template];
        return (
          <div key={i} className="rounded-lg border bg-background p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-bold">Message {i + 1}:</span>
              {!before && <span>after</span>}
              <Input type="number" min={before ? 0 : 1} max={before ? 30 : 60} value={s[key]} disabled={disabled} className="w-20" aria-label={`Message ${i + 1} days`}
                onChange={(e) => setStep(i, { [key]: e.target.value === '' ? '' : Math.round(Number(e.target.value)) })} />
              <span>{before
                ? (Number(s[key]) === 0 ? 'days before = on the birthday, send' : `${Number(s[key]) === 1 ? 'day' : 'days'} before the birthday, send`)
                : `${Number(s[key]) === 1 ? 'day' : 'days'}, send`}</span>
              <NativeSelect value={s.template || ''} disabled={disabled} onChange={(e) => setStep(i, { template: e.target.value || null })}
                className="min-w-52 flex-1" aria-label={`Message ${i + 1} template`}>
                <option value="">Choose a template…</option>
                {templates.map((x) => <option key={x.name} value={x.name}>{x.name} ({STATUS[x.status] || x.status})</option>)}
              </NativeSelect>
              {steps.length > 1 && !disabled && (
                <Button size="icon-sm" variant="ghost" aria-label={`Remove message ${i + 1}`} onClick={() => onChange(steps.filter((_, j) => j !== i))}><Trash size={15} /></Button>
              )}
            </div>
            {t && <TemplatePreview body={bodyOf(t)} buttons={buttonsOf(t)} className="mt-2 text-xs" />}
            {t && t.status !== 'approved' && <p className="mt-1 text-xs text-destructive">Not approved yet: this message will be skipped until Meta approves the template.</p>}
          </div>
        );
      })}
      {steps.length < 5 && !disabled && (
        <Button size="sm" variant="outline" onClick={() => onChange([...steps, next])}><Plus size={14} /> Add a message</Button>
      )}
      {!templates.length && <p className="text-xs text-muted-foreground">No WhatsApp templates yet. Submit the ready-made follow-up templates on the Templates page; Meta usually approves them within a day.</p>}
    </div>
  );
}

export const FOLLOWUP_RULES = 'Messages go out between 10 am and 8 pm. They stop by themselves when the customer replies, or when the enquiry is booked or lost.';
