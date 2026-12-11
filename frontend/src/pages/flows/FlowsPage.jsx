import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, FlowArrow, Copy, Trash, PencilSimple, Lightning, Sparkle } from '@phosphor-icons/react';
import { PageHeader } from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';
import { TRIGGERS } from './flowModel';

const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : null);

export function triggerText(f) {
  const tc = f.trigger_config || {};
  if (f.trigger_type === 'keyword') return `Keyword: ${(tc.keywords || []).filter(Boolean).map((k) => `"${k}"`).join(', ') || '—'}`;
  if (f.trigger_type === 'template_button') return `Template button: ${(tc.buttons || []).filter(Boolean).map((k) => `"${k}"`).join(', ') || '—'}`;
  return TRIGGERS[f.trigger_type]?.label || f.trigger_type;
}

export default function FlowsPage() {
  const { can } = useAuth();
  const canWrite = can('automations:write');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const { data: flows = [], isLoading } = useQuery({ queryKey: ['flows'], queryFn: async () => (await api.get('/flows')).data.flows, refetchInterval: 60_000 });
  const done = () => qc.invalidateQueries({ queryKey: ['flows'] });

  const toggle = useMutation({
    mutationFn: async ({ id, on }) => (await api.post(`/flows/${id}/status`, { status: on ? 'active' : 'paused' })).data.flow,
    onSuccess: (f) => { done(); toast.success(f.status === 'active' ? `"${f.name}" is on` : `"${f.name}" is off`); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const copy = useMutation({
    mutationFn: async (id) => (await api.post(`/flows/${id}/duplicate`, {})).data.flow,
    onSuccess: (f) => { done(); navigate(`/flows/${f.id}`); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const del = useMutation({
    mutationFn: async (id) => api.delete(`/flows/${id}`),
    onSuccess: () => { done(); toast.success('Flow deleted'); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <>
      <PageHeader
        title="Flows"
        description="Step-by-step WhatsApp conversations: menus with buttons, questions that save the answers, conditions, waits, and handing over to the AI or the team. While a flow runs in a chat, it answers instead of the AI."
        actions={canWrite && <Button onClick={() => setCreating(true)}><Plus size={16} /> New flow</Button>}
      />
      {isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : flows.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border-2 border-dashed p-10 text-center">
          <FlowArrow size={36} className="text-primary" />
          <p className="font-bold">No flows yet</p>
          <p className="max-w-md text-sm text-muted-foreground">Start from the welcome menu (occasion buttons → event date → area → the AI takes over) or build your own.</p>
          {canWrite && <Button onClick={() => setCreating(true)}><Plus size={16} /> New flow</Button>}
        </div>
      ) : (
        <div className="grid gap-3">
          {flows.map((f) => (
            <article key={f.id} className="rounded-xl border bg-card p-4">
              <div className="flex flex-wrap items-center gap-3">
                <Link to={`/flows/${f.id}`} className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate font-bold hover:underline">{f.name}</h2>
                    <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-bold',
                      f.status === 'active' ? 'bg-success/15 text-success' : f.status === 'paused' ? 'bg-accent text-accent-foreground' : 'bg-muted text-muted-foreground')}>
                      {f.status === 'active' ? 'On' : f.status === 'paused' ? 'Off' : 'Draft'}
                    </span>
                    {f.live > 0 && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-bold text-primary">{f.live} running now</span>}
                  </div>
                  <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground"><Lightning size={13} /> {triggerText(f)} · {f.steps} steps</p>
                  {f.description && <p className="mt-1 line-clamp-1 text-sm text-muted-foreground">{f.description}</p>}
                </Link>
                {canWrite && (
                  <div className="flex items-center gap-1">
                    <Switch checked={f.status === 'active'} disabled={toggle.isPending} onCheckedChange={(on) => toggle.mutate({ id: f.id, on })} aria-label={`Switch ${f.name} on or off`} />
                    <Button size="icon-sm" variant="ghost" aria-label="Edit" nativeButton={false} render={<Link to={`/flows/${f.id}`} />}><PencilSimple size={15} /></Button>
                    <Button size="icon-sm" variant="ghost" aria-label="Duplicate" onClick={() => copy.mutate(f.id)}><Copy size={15} /></Button>
                    <Button size="icon-sm" variant="ghost" aria-label="Delete" disabled={f.status === 'active'}
                      title={f.status === 'active' ? 'Switch it off first' : 'Delete'}
                      onClick={() => window.confirm(`Delete "${f.name}" and its history?`) && del.mutate(f.id)}><Trash size={15} /></Button>
                  </div>
                )}
              </div>
              <dl className="mt-3 grid grid-cols-3 gap-2 text-sm sm:grid-cols-6">
                <Stat k="Runs" v={f.runs} />
                <Stat k="Finished" v={f.completed} />
                <Stat k="To the AI" v={f.handed_to_ai} />
                <Stat k="To the team" v={f.handed_to_team} />
                <Stat k="Dropped off" v={f.dropped} sub={f.failed ? `${f.failed} failed` : null} />
                <Stat k="Last run" v={when(f.last_run_at) || '—'} small />
              </dl>
            </article>
          ))}
        </div>
      )}
      <NewFlowDialog open={creating} onClose={() => setCreating(false)} onCreated={(f) => { done(); navigate(`/flows/${f.id}`); }} />
    </>
  );
}

function Stat({ k, v, sub, small }) {
  return (
    <div className="rounded-lg bg-muted/50 px-2.5 py-1.5">
      <dt className="text-[11px] text-muted-foreground">{k}</dt>
      <dd className={cn('font-bold', small && 'text-xs leading-5')}>{v}</dd>
      {sub && <dd className="text-[11px] text-destructive">{sub}</dd>}
    </div>
  );
}

function NewFlowDialog({ open, onClose, onCreated }) {
  const { data } = useQuery({ queryKey: ['flow-options'], queryFn: async () => (await api.get('/flows/options')).data, enabled: open });
  const create = useMutation({
    mutationFn: async (starter) => (await api.post('/flows', { starter })).data.flow,
    onSuccess: (f) => { onClose(); onCreated(f); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New flow</DialogTitle>
          <DialogDescription>Start from scratch or from a ready-made flow you can change.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          {(data?.starters || []).map((s) => (
            <button key={s.key} type="button" disabled={create.isPending} onClick={() => create.mutate(s.key)}
              className="flex items-start gap-3 rounded-xl border p-3 text-left transition-colors hover:border-primary hover:bg-primary/5 disabled:opacity-60">
              {s.key === 'blank' ? <Plus size={20} className="mt-0.5 text-muted-foreground" /> : <Sparkle size={20} className="mt-0.5 text-primary" />}
              <span>
                <span className="block font-bold">{s.key === 'blank' ? 'Blank flow' : s.name}</span>
                <span className="block text-sm text-muted-foreground">{s.description || 'Just a Start step. Add steps from the left panel and connect them.'}</span>
              </span>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
