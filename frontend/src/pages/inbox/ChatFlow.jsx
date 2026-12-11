// Inbox details: the flow running in this chat (with Stop), or start one.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { FlowArrow, Play, Stop } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { RUN_STATUS } from '@/pages/flows/RunsSheet';

export default function ChatFlow({ conversationId }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [pick, setPick] = useState(null);
  const key = ['conversation', conversationId, 'flow'];
  const { data } = useQuery({ queryKey: key, queryFn: async () => (await api.get(`/flows/conversation/${conversationId}`)).data, refetchInterval: 30_000 });
  const done = () => { qc.invalidateQueries({ queryKey: ['conversation', conversationId] }); qc.invalidateQueries({ queryKey: ['messages', conversationId] }); };
  const start = useMutation({
    mutationFn: async (flowId) => (await api.post(`/flows/${flowId}/start`, { conversation_id: conversationId })).data,
    onSuccess: () => { toast.success('Flow started'); setPick(null); done(); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const stop = useMutation({
    mutationFn: async (runId) => (await api.post(`/flows/runs/${runId}/stop`, {})).data,
    onSuccess: () => { toast.success('Flow stopped'); done(); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  if (!data) return null;
  const { run, flows } = data;
  if (!run && (!flows.length || !can('inbox:write'))) return null;
  const [label] = run ? RUN_STATUS[run.status] || [run.status] : [];
  return (
    <section className="mt-4">
      <h3 className="mb-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">Flow</h3>
      {run ? (
        <div className="rounded-lg border border-primary/30 bg-primary/5 p-2.5 text-sm">
          <div className="flex items-center gap-2">
            <FlowArrow size={16} className="shrink-0 text-primary" />
            <Link to={`/flows/${run.flow_id}`} className="min-w-0 flex-1 truncate font-bold hover:underline">{run.flow_name}</Link>
            {can('inbox:write') && <Button size="xs" variant="ghost" className="text-destructive" disabled={stop.isPending} onClick={() => stop.mutate(run.id)}><Stop size={12} /> Stop</Button>}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {label}{run.step ? ` · ${run.step}` : ''}{run.wake_at ? ` · until ${new Date(run.wake_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}
          </p>
          {run.status === 'active' && <p className="mt-1 text-[11px] text-muted-foreground">The flow answers this customer; the AI stays quiet until it ends.</p>}
        </div>
      ) : (
        <div className="flex items-center gap-1.5">
          <NativeSelect value={pick || ''} placeholder="Start a flow…" className="h-8 flex-1" aria-label="Flow to start" onChange={setPick}
            options={flows.map((f) => [f.id, f.name])} />
          <Button size="sm" disabled={!pick || start.isPending} onClick={() => start.mutate(pick)}><Play size={13} /> Start</Button>
        </div>
      )}
    </section>
  );
}
