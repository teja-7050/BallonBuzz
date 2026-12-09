import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChatCircle, Pause, Play, Stop, PencilSimple } from '@phosphor-icons/react';
import { PageHeader } from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';

const EDIT = { enquiry_followup: '/followups', birthday_drip: '/birthdays' };
const STATE = {
  in_progress: ['In progress', 'bg-primary/10 text-primary'], completed: ['Completed', 'bg-success/15 text-success'],
  replied: ['Replied', 'bg-success/15 text-success'], not_interested: ['Not interested', 'bg-destructive/10 text-destructive'], stopped: ['Stopped', 'bg-muted text-muted-foreground'],
};
const at = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—');

export default function DripsPage() {
  const { can } = useAuth();
  const canWrite = can('automations:write');
  const qc = useQueryClient();
  const [kind, setKind] = useState('enquiry_followup');
  const { data: campaigns = [] } = useQuery({ queryKey: ['drips'], queryFn: async () => (await api.get('/drips')).data.campaigns, refetchInterval: 60_000 });
  const act = useMutation({
    mutationFn: async ({ k, action }) => (await api.post(`/drips/${k}/${action}`, {})).data,
    onSuccess: (r, { action }) => {
      qc.invalidateQueries({ queryKey: ['drips'] }); qc.invalidateQueries({ queryKey: ['drip-people'] });
      qc.invalidateQueries({ queryKey: ['followup-plan'] }); qc.invalidateQueries({ queryKey: ['birthday-plan'] });
      toast.success(action === 'pause' ? 'Paused: waiting messages are held' : action === 'resume' ? `Resumed${r.affected ? `: ${r.affected} waiting message(s) will go out` : ''}` : `Stopped${r.affected ? `: ${r.affected} waiting message(s) cancelled` : ''}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <>
      <PageHeader title="Drip campaigns" description="Follow-up and birthday messages that go out on their own: who is in them, what was sent and answered. Pause holds waiting messages; Stop cancels them and switches the campaign off." />
      <div className="grid gap-3 lg:grid-cols-2">
        {campaigns.map((c) => (
          <article key={c.kind} className={cn('rounded-xl border bg-card p-4', kind === c.kind && 'ring-2 ring-primary/40')}>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => setKind(c.kind)} className="text-left font-bold hover:underline">{c.name}</button>
              <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-bold',
                c.paused ? 'bg-accent text-accent-foreground' : c.on ? 'bg-success/15 text-success' : 'bg-muted text-muted-foreground')}>
                {c.paused ? 'Paused' : c.on ? 'On (automatic)' : c.kind === 'enquiry_followup' ? 'Manual starts only' : 'Off'}
              </span>
              <Button size="icon-sm" variant="ghost" className="ml-auto" aria-label="Edit plan" nativeButton={false} render={<Link to={EDIT[c.kind]} />}><PencilSimple size={15} /></Button>
            </div>
            <dl className="mt-3 grid grid-cols-3 gap-2 text-sm sm:grid-cols-4">
              <Stat k="Customers" v={c.people} />
              <Stat k="In progress" v={c.in_progress} />
              <Stat k="Waiting messages" v={c.waiting} sub={c.next_at ? `next ${at(c.next_at)}` : null} />
              <Stat k="Sent" v={c.sent} sub={c.failed ? `${c.failed} failed` : null} />
              <Stat k="Read" v={c.read} />
              <Stat k="Replied" v={c.replied} />
              <Stat k="Not interested" v={c.not_interested} />
              {c.kind === 'enquiry_followup' ? <Stat k="Booked after" v={c.booked} /> : <Stat k="Skipped" v={c.skipped} />}
            </dl>
            {canWrite && (
              <div className="mt-3 flex flex-wrap gap-2">
                {c.paused
                  ? <Button size="sm" onClick={() => act.mutate({ k: c.kind, action: 'resume' })} disabled={act.isPending}><Play size={14} /> Resume</Button>
                  : <Button size="sm" variant="outline" onClick={() => act.mutate({ k: c.kind, action: 'pause' })} disabled={act.isPending}><Pause size={14} /> Pause</Button>}
                <Button size="sm" variant="outline" className="text-destructive" disabled={act.isPending}
                  onClick={() => window.confirm(`Stop “${c.name}”? All waiting messages are cancelled and the campaign is switched off.`) && act.mutate({ k: c.kind, action: 'stop' })}>
                  <Stop size={14} /> Stop
                </Button>
              </div>
            )}
          </article>
        ))}
      </div>
      <People kind={kind} name={campaigns.find((c) => c.kind === kind)?.name} canWrite={canWrite} />
    </>
  );
}

function Stat({ k, v, sub }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{k}</dt>
      <dd className="text-lg font-extrabold tabular-nums">{v ?? 0}</dd>
      {sub && <dd className="text-[11px] text-muted-foreground">{sub}</dd>}
    </div>
  );
}

function People({ kind, name, canWrite }) {
  const [filter, setFilter] = useState('active');
  const qc = useQueryClient();
  const { data = [], isLoading } = useQuery({
    queryKey: ['drip-people', kind, filter],
    queryFn: async () => (await api.get(`/drips/${kind}/recipients`, { params: { filter } })).data.recipients,
  });
  const stop = useMutation({
    mutationFn: async (contactId) => (await api.post(`/drips/${kind}/recipients/${contactId}/stop`, {})).data,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['drip-people'] }); qc.invalidateQueries({ queryKey: ['drips'] }); toast.success('Stopped for this customer'); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <section className="mt-6">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="mr-2 text-sm font-extrabold">{name || 'Customers'}</h2>
        {[['active', 'In progress'], ['all', 'Everyone']].map(([k, l]) => (
          <button key={k} type="button" onClick={() => setFilter(k)} className={cn('rounded-full px-2.5 py-0.5 text-xs font-bold', filter === k ? 'bg-primary text-primary-foreground' : 'bg-muted')}>{l}</button>
        ))}
      </div>
      <ul className="divide-y rounded-xl border bg-card text-sm">
        {isLoading && <li className="px-4 py-4 text-muted-foreground">Loading…</li>}
        {!isLoading && !data.length && <li className="px-4 py-4 text-muted-foreground">Nobody here yet.</li>}
        {data.map((r) => {
          const [label, tone] = STATE[r.state];
          return (
            <li key={r.contact_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
              <span className="min-w-0 flex-1">
                <b>{r.contact_name || `+${r.contact_phone}`}</b> <span className="text-muted-foreground">· +{r.contact_phone}</span>
                <span className="block text-xs text-muted-foreground">
                  {r.sent} of {r.total} sent{r.last_sent_at ? ` · last ${at(r.last_sent_at)}` : ''}{r.waiting ? ` · next ${at(r.next_at)}` : ''}{r.last_reason && r.state !== 'in_progress' ? ` · ${r.last_reason}` : ''}
                </span>
              </span>
              <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-bold', tone)}>{label}</span>
              {r.conversation_id && <Button size="icon-sm" variant="ghost" aria-label="Open chat" nativeButton={false} render={<Link to={`/inbox/${r.conversation_id}`} />}><ChatCircle size={15} /></Button>}
              {canWrite && r.waiting > 0 && <Button size="sm" variant="ghost" onClick={() => stop.mutate(r.contact_id)} disabled={stop.isPending}><Stop size={14} /> Stop</Button>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
