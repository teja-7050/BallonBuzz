// Who went through the flow, where they are now, and what happened step by step.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChatCircle, Stop, CaretDown, CaretRight } from '@phosphor-icons/react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';
import { STEPS } from './flowModel';

export const RUN_STATUS = {
  active: ['Waiting for reply', 'bg-primary/10 text-primary'],
  waiting: ['On a wait step', 'bg-orange-500/10 text-orange-700 dark:text-orange-400'],
  completed: ['Finished', 'bg-success/15 text-success'],
  handed_to_ai: ['Handed to AI', 'bg-purple-500/10 text-purple-700 dark:text-purple-300'],
  handed_to_team: ['Handed to team', 'bg-rose-500/10 text-rose-700 dark:text-rose-300'],
  timed_out: ['No answer', 'bg-muted text-muted-foreground'],
  stopped: ['Stopped', 'bg-muted text-muted-foreground'],
  failed: ['Failed', 'bg-destructive/10 text-destructive'],
};
const at = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');

const EVENT = {
  started: 'Started', step: 'Step', sent: 'Message sent', reply: 'Customer replied', chose: 'Chose', saved: 'Answer saved', repeated: 'Asked again',
  branch: 'Condition', wait: 'Waiting', resumed: 'Carried on', tag: 'Tag', skipped: 'Skipped', completed: 'Finished', handed_to_ai: 'Handed to AI',
  handed_to_team: 'Handed to team', timed_out: 'No answer', stopped: 'Stopped', failed: 'Failed',
};

export default function RunsSheet({ open, onClose, flow }) {
  const [filter, setFilter] = useState('all');
  const { data: runs = [], isLoading } = useQuery({
    queryKey: ['flow-runs', flow?.id, filter], enabled: open && !!flow,
    queryFn: async () => (await api.get(`/flows/${flow.id}/runs`, { params: { filter } })).data.runs, refetchInterval: open ? 15_000 : false,
  });
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full gap-0 p-0 sm:!max-w-lg">
        <SheetHeader className="border-b px-5 py-4">
          <SheetTitle>Runs · {flow?.name}</SheetTitle>
          <SheetDescription>Every customer who went through this flow (test-chat runs included, marked Test).</SheetDescription>
          <div className="mt-2 flex gap-1">
            {[['all', 'All'], ['live', 'Running now'], ['ended', 'Ended']].map(([k, l]) => (
              <button key={k} type="button" onClick={() => setFilter(k)}
                className={cn('rounded-full px-2.5 py-1 text-xs font-bold', filter === k ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground')}>{l}</button>
            ))}
          </div>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto px-3 py-2">
          {isLoading ? <p className="p-3 text-sm text-muted-foreground">Loading…</p>
            : runs.length === 0 ? <p className="p-3 text-sm text-muted-foreground">No runs yet.</p>
              : runs.map((r) => <RunRow key={r.id} r={r} flow={flow} />)}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function stepLabel(flow, key) {
  const n = flow?.graph?.nodes?.find((x) => x.key === key);
  return n ? `${STEPS[n.type]?.label || n.type} · ${key}` : key;
}

function RunRow({ r, flow }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const { can } = useAuth();
  const [label, tone] = RUN_STATUS[r.status] || [r.status, 'bg-muted'];
  const live = ['active', 'waiting'].includes(r.status);
  const { data: events } = useQuery({ queryKey: ['flow-run-events', r.id], enabled: open, queryFn: async () => (await api.get(`/flows/runs/${r.id}/events`)).data.events });
  const stop = useMutation({
    mutationFn: async () => (await api.post(`/flows/runs/${r.id}/stop`, {})).data,
    onSuccess: () => { toast.success('Flow stopped for this customer'); qc.invalidateQueries({ queryKey: ['flow-runs'] }); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const answers = Object.entries(r.vars || {});
  return (
    <div className="border-b py-2 last:border-0">
      <div className="flex items-center gap-2 px-2">
        <button type="button" onClick={() => setOpen((o) => !o)} className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={open}>
          {open ? <CaretDown size={14} /> : <CaretRight size={14} />}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-bold">{r.contact_name || `+${r.contact_phone}`}{r.is_sandbox && <span className="ml-1 rounded bg-muted px-1 text-[10px] font-bold text-muted-foreground">Test</span>}</span>
            <span className="block text-[11px] text-muted-foreground">
              {at(r.started_at)}{r.started_by === 'team' ? ` · started by ${r.started_by_name || 'the team'}` : ''}
              {live && r.current_node ? ` · at ${stepLabel(flow, r.current_node)}` : r.end_reason ? ` · ${r.end_reason}` : ''}
            </span>
          </span>
          <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold', tone)}>{label}</span>
        </button>
        {!r.is_sandbox && <Button size="icon-xs" variant="ghost" aria-label="Open chat" nativeButton={false} render={<Link to={`/inbox/${r.conversation_id}`} />}><ChatCircle size={14} /></Button>}
        {live && can('inbox:write') && <Button size="icon-xs" variant="ghost" aria-label="Stop the flow for this customer" className="text-destructive" onClick={() => stop.mutate()}><Stop size={14} /></Button>}
      </div>
      {open && (
        <div className="ml-7 mt-2 space-y-2 pr-2">
          {answers.length > 0 && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-lg bg-muted/50 p-2 text-xs">
              {answers.flatMap(([k, v]) => [
                <dt key={`${k}-k`} className="font-mono text-muted-foreground">{k}</dt>,
                <dd key={`${k}-v`} className="break-words">{String(v)}</dd>,
              ])}
            </dl>
          )}
          <ol className="space-y-0.5 border-l pl-3 text-xs">
            {(events || []).filter((e) => e.type !== 'step').map((e) => (
              <li key={e.id} className="text-muted-foreground">
                <span className="tabular-nums">{new Date(e.created_at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}</span>{' '}
                <span className="font-bold text-foreground">{EVENT[e.type] || e.type}</span>
                {e.node && e.type !== 'started' ? ` · ${stepLabel(flow, e.node)}` : ''}
                {e.detail?.option ? ` · “${e.detail.option}”` : ''}
                {e.detail?.result ? ` · ${e.detail.result}` : ''}
                {e.detail?.as ? ` · as ${e.detail.as}` : ''}
                {e.detail?.tag ? ` · ${e.detail.action === 'remove' ? 'removed' : 'added'} "${e.detail.tag}"` : ''}
                {e.detail?.until ? ` · until ${at(e.detail.until)}` : ''}
                {e.detail?.reason ? ` · ${e.detail.reason}` : ''}
              </li>
            ))}
            {!events && <li className="text-muted-foreground">Loading…</li>}
          </ol>
        </div>
      )}
    </div>
  );
}
