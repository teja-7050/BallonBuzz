import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Cake, ChatCircle, MagnifyingGlass, PencilSimple, Pause, Play } from '@phosphor-icons/react';
import { PageHeader } from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { NativeSelect } from '@/components/ui/native-select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/pages/ai/fields';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';
import { useFollowupPlan, StepsEditor } from './followupPlan';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TABS = [['upcoming', 'Upcoming'], ['all', 'All'], ['stopped', 'Stopped']];
const when = (d) => (d === 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`);

export default function BirthdaysPage() {
  const { can } = useAuth();
  const [filter, setFilter] = useState('upcoming');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState(null);
  const qc = useQueryClient();
  const { data = [], isLoading } = useQuery({
    queryKey: ['birthdays', filter, q],
    queryFn: async () => (await api.get('/birthdays', { params: { filter, q: q || undefined } })).data.birthdays,
  });
  const patch = useMutation({
    mutationFn: async ({ id, body }) => (await api.patch(`/birthdays/${id}`, body)).data.birthday,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['birthdays'] }); toast.success('Saved'); setEditing(null); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const canWrite = can('leads:write');
  return (
    <>
      <PageHeader title="Birthdays" description="Every birthday enquiry is saved here automatically: customer, phone, event and date. In the following years the birthday messages remind them before the day and wish them on it." />
      {can('automations:read') && <PlanCard canWrite={can('automations:write')} />}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex gap-1.5" role="tablist" aria-label="Birthdays">
          {TABS.map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={filter === k} onClick={() => setFilter(k)}
              className={cn('rounded-full border px-3 py-1 text-sm font-bold', filter === k ? 'border-primary bg-primary text-primary-foreground' : 'bg-card hover:bg-muted')}>{label}</button>
          ))}
        </div>
        <div className="relative ml-auto w-full sm:w-72">
          <MagnifyingGlass size={16} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, phone, event…" className="pl-8" aria-label="Search birthdays" />
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border bg-card">
        {isLoading && <p className="p-4 text-sm text-muted-foreground">Loading…</p>}
        {!isLoading && !data.length && <p className="p-6 text-center text-sm text-muted-foreground">No birthdays here yet. They are added as soon as a birthday enquiry has a date.</p>}
        <ul className="divide-y">
          {data.map((b) => (
            <li key={b.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1.3fr)_130px_150px_auto]">
              <span className="min-w-0">
                <span className="block truncate font-bold">{b.contact_name || `+${b.contact_phone}`}</span>
                <span className="block truncate text-xs text-muted-foreground">+{b.contact_phone}</span>
              </span>
              <span className="min-w-0 text-sm">
                <span className="block truncate">{b.person_name ? <b>{b.person_name}</b> : <span className="text-muted-foreground">Whose birthday: not known</span>}{b.turning != null && ` · turning ${b.turning}`}</span>
                <span className="block truncate text-xs text-muted-foreground">{b.event || 'Birthday'} · enquired {b.first_year}</span>
              </span>
              <span className="text-sm">
                <span className="flex items-center gap-1 font-bold"><Cake size={14} className="text-primary" /> {b.birth_day} {MONTHS[b.birth_month - 1]}</span>
                <span className="text-xs text-muted-foreground">{when(b.days_until)}</span>
              </span>
              <span className="text-xs">
                {b.status === 'stopped'
                  ? <span className="rounded-full bg-muted px-2 py-0.5 font-bold text-muted-foreground" title={b.stopped_reason || ''}>Stopped{b.stopped_reason ? ` · ${b.stopped_reason}` : ''}</span>
                  : b.drip_this_time
                    ? <span className="rounded-full bg-success/15 px-2 py-0.5 font-bold text-success">Messages {b.days_until <= 10 ? 'running' : 'scheduled'}</span>
                    : <span className="rounded-full bg-muted px-2 py-0.5 font-bold text-muted-foreground">Messages from next year</span>}
                {b.contact_opted_in === false && <span className="mt-0.5 block text-destructive">Replied STOP: no messages</span>}
              </span>
              <span className="col-span-2 flex justify-end gap-1 md:col-span-1">
                {b.conversation_id && <Button size="icon-sm" variant="ghost" aria-label="Open chat" nativeButton={false} render={<Link to={`/inbox/${b.conversation_id}`} />}><ChatCircle size={15} /></Button>}
                {canWrite && <Button size="icon-sm" variant="ghost" aria-label="Edit birthday" onClick={() => setEditing(b)}><PencilSimple size={15} /></Button>}
                {canWrite && (b.status === 'active'
                  ? <Button size="sm" variant="outline" onClick={() => patch.mutate({ id: b.id, body: { status: 'stopped' } })}><Pause size={14} /> Stop</Button>
                  : <Button size="sm" variant="outline" onClick={() => patch.mutate({ id: b.id, body: { status: 'active' } })}><Play size={14} /> Resume</Button>)}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {editing && <EditDialog b={editing} onClose={() => setEditing(null)} onSave={(body) => patch.mutate({ id: editing.id, body })} saving={patch.isPending} />}
    </>
  );
}

function EditDialog({ b, onClose, onSave, saving }) {
  const [f, setF] = useState({ person_name: b.person_name || '', birth_month: b.birth_month, birth_day: b.birth_day, age_then: b.age_then ?? '', notes: b.notes || '' });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Birthday of {b.contact_name || `+${b.contact_phone}`}</DialogTitle>
          <DialogDescription>Saved from their enquiry. Correct the date or add whose birthday it is.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Field id="bd-person" label="Whose birthday"><Input id="bd-person" value={f.person_name} onChange={set('person_name')} placeholder="e.g. Aarav (son)" /></Field>
          <div className="grid grid-cols-3 gap-2">
            <Field id="bd-day" label="Day"><Input id="bd-day" type="number" min={1} max={31} value={f.birth_day} onChange={set('birth_day')} /></Field>
            <Field id="bd-month" label="Month">
              <NativeSelect id="bd-month" value={String(f.birth_month)} onChange={(v) => setF((x) => ({ ...x, birth_month: v || x.birth_month }))}
                options={MONTHS.map((m, i) => [String(i + 1), m])} />
            </Field>
            <Field id="bd-age" label={`Age in ${b.first_year}`}><Input id="bd-age" type="number" min={0} max={120} value={f.age_then} onChange={set('age_then')} /></Field>
          </div>
          <Field id="bd-notes" label="Notes"><Textarea id="bd-notes" rows={2} value={f.notes} onChange={set('notes')} /></Field>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={saving} onClick={() => onSave({ person_name: f.person_name, birth_month: Number(f.birth_month), birth_day: Number(f.birth_day),
            age_then: f.age_then === '' ? null : Number(f.age_then), notes: f.notes })}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The birthday drip: which days before the birthday, which templates, on/off. */
function PlanCard({ canWrite }) {
  const qc = useQueryClient();
  const { data: plan } = useQuery({ queryKey: ['birthday-plan'], queryFn: async () => (await api.get('/birthdays/plan')).data.plan });
  const { data: tpl } = useFollowupPlan();
  const [steps, setSteps] = useState(null);
  const [on, setOn] = useState(false);
  useEffect(() => { if (plan) { setSteps(plan.steps); setOn(!!plan.enabled); } }, [plan]);
  const save = useMutation({
    mutationFn: async () => (await api.put('/birthdays/plan', { enabled: on, steps: steps.map((s) => ({ days_before: Number(s.days_before), template: s.template || null })) })).data,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['birthday-plan'] }); qc.invalidateQueries({ queryKey: ['drips'] }); toast.success('Birthday messages saved'); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  if (!steps || !tpl) return null;
  return (
    <article className="mb-4 rounded-xl border bg-card p-4">
      <div className="flex items-start gap-3">
        <Cake size={20} className="mt-0.5 shrink-0 text-primary" weight="fill" />
        <div className="min-w-0 flex-1">
          <p className="font-bold">Birthday messages {plan?.paused && <span className="ml-1 rounded-full bg-accent px-2 py-0.5 text-xs">Paused</span>}</p>
          <p className="text-sm text-muted-foreground">
            From the year after their enquiry. Reminders stop when the customer replies or has a new enquiry; the wish on the day always goes.
            “Not interested” stops everything. Track, pause or stop it under <Link to="/drips" className="font-bold text-primary">Drip campaigns</Link>.
          </p>
        </div>
        <Switch checked={on} disabled={!canWrite} onCheckedChange={setOn} aria-label="Birthday messages on or off" />
      </div>
      <div className="mt-3"><StepsEditor mode="before" steps={steps} onChange={setSteps} templates={tpl.templates} disabled={!canWrite} /></div>
      {canWrite && <Button size="sm" className="mt-3" onClick={() => save.mutate()} disabled={save.isPending}>Save</Button>}
    </article>
  );
}
