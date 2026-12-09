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

/** Rows of "after N days → template". */
export function StepsEditor({ steps, onChange, templates = [], disabled }) {
  const byName = Object.fromEntries(templates.map((t) => [t.name, t]));
  const setStep = (i, patch) => onChange(steps.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const last = steps[steps.length - 1]?.days || 0;
  return (
    <div className="space-y-3">
      {steps.map((s, i) => {
        const t = byName[s.template];
        return (
          <div key={i} className="rounded-lg border bg-background p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-bold">Message {i + 1}:</span>
              <span>after</span>
              <Input type="number" min={1} max={60} value={s.days} disabled={disabled} className="w-20" aria-label={`Message ${i + 1} days`}
                onChange={(e) => setStep(i, { days: e.target.value === '' ? '' : Math.round(Number(e.target.value)) })} />
              <span>{Number(s.days) === 1 ? 'day' : 'days'}, send</span>
              <NativeSelect value={s.template || ''} disabled={disabled} onChange={(e) => setStep(i, { template: e.target.value || null })}
                className="min-w-52 flex-1" aria-label={`Message ${i + 1} template`}>
                <option value="">Choose a template…</option>
                {templates.map((x) => <option key={x.name} value={x.name}>{x.name} ({STATUS[x.status] || x.status})</option>)}
              </NativeSelect>
              {steps.length > 1 && !disabled && (
                <Button size="icon-sm" variant="ghost" aria-label={`Remove message ${i + 1}`} onClick={() => onChange(steps.filter((_, j) => j !== i))}><Trash size={15} /></Button>
              )}
            </div>
            {t && <p className="mt-2 rounded-md bg-[#d9fdd3] px-2.5 py-1.5 text-xs whitespace-pre-line text-[#111b21] dark:bg-[#005c4b] dark:text-[#e9edef]">{bodyOf(t)}</p>}
            {t && t.status !== 'approved' && <p className="mt-1 text-xs text-destructive">Not approved yet: this message will be skipped until Meta approves the template.</p>}
          </div>
        );
      })}
      {steps.length < 5 && !disabled && (
        <Button size="sm" variant="outline" onClick={() => onChange([...steps, { days: Math.min(60, Number(last) + 3), template: null }])}><Plus size={14} /> Add a message</Button>
      )}
      {!templates.length && <p className="text-xs text-muted-foreground">No WhatsApp templates yet. Submit the ready-made follow-up templates on the Templates page; Meta usually approves them within a day.</p>}
    </div>
  );
}

export const FOLLOWUP_RULES = 'Messages go out between 10 am and 8 pm. They stop by themselves when the customer replies, or when the enquiry is booked or lost.';
