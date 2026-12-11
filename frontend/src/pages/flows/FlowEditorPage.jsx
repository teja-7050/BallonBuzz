import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ReactFlowProvider } from '@xyflow/react';
import { toast } from 'sonner';
import { ArrowLeft, FloppyDisk, Play, ClockCounterClockwise, WarningCircle, Warning, CheckCircle, GearSix, MagicWand } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { NativeSelect } from '@/components/ui/native-select';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';
import FlowCanvas, { useDropPoint } from './FlowCanvas';
import StepForm, { Field } from './StepForm';
import RunsSheet from './RunsSheet';
import { STEPS, ADDABLE, TONE, TRIGGERS, defaultConfig, newKey, autoLayout } from './flowModel';
import { triggerText } from './FlowsPage';

const EDITABLE = ['name', 'description', 'trigger_type', 'trigger_config', 'graph', 'settings'];
const pick = (f) => Object.fromEntries(EDITABLE.map((k) => [k, f[k]]));
// Editor notices go to the bottom: at the top right they would cover Save, Test and the on/off switch.
// Fixed ids: a failed save inside "switch on" or "test" shows once, not twice, and leaving the
// editor clears them (at the bottom of another page they would cover its input).
const AT = { position: 'bottom-center', id: 'flow-editor-info' };
const ERR = { position: 'bottom-center', id: 'flow-editor-error' };

export default function FlowEditorPage() {
  return <ReactFlowProvider><Editor /></ReactFlowProvider>;
}

function Editor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { can } = useAuth();
  const canWrite = can('automations:write');
  const { data: flow, error } = useQuery({ queryKey: ['flow', id], queryFn: async () => (await api.get(`/flows/${id}`)).data.flow });
  const { data: options } = useQuery({ queryKey: ['flow-options'], queryFn: async () => (await api.get('/flows/options')).data });

  const [draft, setDraft] = useState(null);
  const [version, setVersion] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [selected, setSelected] = useState(null);
  const [focusKey, setFocusKey] = useState(null);
  const [issues, setIssues] = useState([]);
  const [showIssues, setShowIssues] = useState(false);
  const [runsOpen, setRunsOpen] = useState(false);
  const dropPoint = useDropPoint();
  useEffect(() => () => { toast.dismiss(AT.id); toast.dismiss(ERR.id); }, []);

  // Load (and reload after saving) — unsaved edits are never overwritten by a refetch.
  useEffect(() => {
    if (!flow || dirty) return;
    const d = pick(flow);
    const nodes = d.graph?.nodes || [];
    if (nodes.length > 1 && nodes.every((n) => !n.x && !n.y)) d.graph = { ...d.graph, nodes: autoLayout(nodes) };
    setDraft(d);
    setVersion(flow.version);
    setIssues(flow.issues || []);
  }, [flow]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = useCallback((patch) => { setDraft((d) => ({ ...d, ...patch })); setDirty(true); }, []);
  const setNodes = useCallback((nodes) => change({ graph: { ...draft.graph, nodes } }), [change, draft]);

  // Check the draft as you edit.
  const timer = useRef(null);
  useEffect(() => {
    if (!draft || !dirty) return undefined;
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      try {
        const { data } = await api.post('/flows/validate', { trigger_type: draft.trigger_type, trigger_config: draft.trigger_config, graph: draft.graph, settings: draft.settings });
        setIssues(data.issues);
      } catch { /* shown on save */ }
    }, 500);
    return () => clearTimeout(timer.current);
  }, [draft, dirty]);

  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const save = useMutation({
    mutationFn: async () => (await api.put(`/flows/${id}`, { ...draft, version })).data.flow,
    onSuccess: (f) => {
      setDirty(false); setVersion(f.version); setIssues(f.issues);
      qc.setQueryData(['flow', id], f); qc.invalidateQueries({ queryKey: ['flows'] });
      toast.success('Saved', AT);
    },
    onError: (e) => {
      if (e.response?.data?.code === 'version_conflict') toast.error(errorMessage(e), { ...ERR, action: { label: 'Reload', onClick: () => { setDirty(false); qc.invalidateQueries({ queryKey: ['flow', id] }); } } });
      else toast.error(errorMessage(e), ERR);
    },
  });
  const setStatus = useMutation({
    mutationFn: async (status) => {
      if (dirty) await save.mutateAsync();
      return (await api.post(`/flows/${id}/status`, { status })).data.flow;
    },
    onSuccess: (f) => { qc.setQueryData(['flow', id], f); qc.invalidateQueries({ queryKey: ['flows'] }); setIssues(f.issues); toast.success(f.status === 'active' ? 'The flow is on' : 'The flow is off', AT); },
    onError: (e) => { toast.error(errorMessage(e), ERR); setShowIssues(true); },
  });
  const test = useMutation({
    mutationFn: async () => {
      if (dirty) await save.mutateAsync();
      return (await api.post(`/flows/${id}/test`, {})).data;
    },
    onSuccess: () => { toast.success('Started in your test chat'); navigate('/ai/test'); },
    onError: (e) => { toast.error(errorMessage(e), ERR); setShowIssues(true); },
  });

  const nodes = draft?.graph?.nodes || [];
  const selectedNode = nodes.find((n) => n.key === selected) || null;
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');

  const addStep = useCallback((type, pos) => {
    const key = newKey(type, nodes);
    const p = pos || dropPoint();
    setNodes([...nodes, { key, type, x: p.x, y: p.y, config: defaultConfig(type) }]);
    setSelected(key);
  }, [nodes, setNodes, dropPoint]);

  const updateSelected = (config) => setNodes(nodes.map((n) => (n.key === selected ? { ...n, config } : n)));
  const deleteSelected = () => {
    const rest = nodes.filter((n) => n.key !== selected).map((n) => {
      const c = { ...(n.config || {}) };
      if (c.next === selected) c.next = null;
      if (c.yes === selected) c.yes = null;
      if (c.no === selected) c.no = null;
      if (c.buttons) c.buttons = c.buttons.map((b) => (b.next === selected ? { ...b, next: null } : b));
      if (c.rows) c.rows = c.rows.map((r) => (r.next === selected ? { ...r, next: null } : r));
      return { ...n, config: c };
    });
    setNodes(rest);
    setSelected(null);
  };

  const trigger = useMemo(() => (draft ? triggerText(draft) : ''), [draft]);

  if (error) return <div className="p-8"><p className="text-destructive">{errorMessage(error)}</p><Link to="/flows" className="text-primary underline">Back to flows</Link></div>;
  if (!draft) return <div className="p-8 text-sm text-muted-foreground">Loading…</div>;

  const status = flow?.status;
  return (
    <div className="flex h-[calc(100dvh-3.5rem)] flex-col lg:h-dvh">
      {/* Header */}
      <header className="flex flex-wrap items-center gap-2 border-b bg-background px-3 py-2">
        <Button size="icon-sm" variant="ghost" aria-label="Back to flows" nativeButton={false} render={<Link to="/flows" />}><ArrowLeft size={18} /></Button>
        <Input value={draft.name} disabled={!canWrite} onChange={(e) => change({ name: e.target.value })} aria-label="Flow name"
          className="h-8 w-56 border-transparent font-bold hover:border-input focus:border-input sm:w-72" />
        <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-bold',
          status === 'active' ? 'bg-success/15 text-success' : status === 'paused' ? 'bg-accent text-accent-foreground' : 'bg-muted text-muted-foreground')}>
          {status === 'active' ? 'On' : status === 'paused' ? 'Off' : 'Draft'}
        </span>
        {dirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}
        <button type="button" onClick={() => setShowIssues((s) => !s)}
          className={cn('ml-1 flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold',
            errors.length ? 'bg-destructive/10 text-destructive' : warnings.length ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400' : 'bg-success/10 text-success')}>
          {errors.length ? <><WarningCircle size={14} weight="fill" /> {errors.length} to fix</>
            : warnings.length ? <><Warning size={14} weight="fill" /> {warnings.length} tips</> : <><CheckCircle size={14} weight="fill" /> Ready</>}
        </button>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" onClick={() => setRunsOpen(true)}><ClockCounterClockwise size={15} /> Runs{flow?.stats?.live ? ` (${flow.stats.live} live)` : ''}</Button>
          {can('agent:write') && <Button size="sm" variant="outline" disabled={test.isPending || errors.length > 0} onClick={() => test.mutate()} title={errors.length ? 'Fix the problems first' : 'Try it in your AI test chat'}><Play size={15} /> Test</Button>}
          {canWrite && <Button size="sm" variant={dirty ? 'default' : 'outline'} disabled={!dirty || save.isPending} onClick={() => save.mutate()}><FloppyDisk size={15} /> {save.isPending ? 'Saving…' : 'Save'}</Button>}
          {canWrite && (
            <label className="flex items-center gap-2 rounded-lg border px-2 py-1 text-xs font-bold">
              {status === 'active' ? 'On' : 'Off'}
              <Switch checked={status === 'active'} disabled={setStatus.isPending} onCheckedChange={(on) => setStatus.mutate(on ? 'active' : 'paused')} aria-label="Switch the flow on or off" />
            </label>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Palette */}
        {canWrite && (
          <aside className="hidden w-48 shrink-0 overflow-y-auto border-r bg-background p-2 md:block">
            <p className="px-1 pb-1 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">Add a step</p>
            {ADDABLE.map((type) => {
              const m = STEPS[type];
              const Icon = m.icon;
              return (
                <button key={type} type="button" draggable onDragStart={(e) => { e.dataTransfer.setData('application/bb-flow-step', type); e.dataTransfer.effectAllowed = 'move'; }}
                  onClick={() => addStep(type)} title={m.help}
                  className="flex w-full cursor-grab items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-sm hover:bg-muted active:cursor-grabbing">
                  <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-md', TONE[m.tone])}><Icon size={14} weight="bold" /></span>
                  <span className="truncate">{m.label}</span>
                </button>
              );
            })}
            <p className="mt-3 px-1 text-[11px] leading-snug text-muted-foreground">Click or drag a step onto the canvas, then drag from its dot to the next step. Select an arrow or step and press Delete to remove it.</p>
            <Button size="xs" variant="ghost" className="mt-2 w-full justify-start" onClick={() => setNodes(autoLayout(nodes))}><MagicWand size={13} /> Tidy up</Button>
          </aside>
        )}

        {/* Canvas */}
        <div className="relative min-w-0 flex-1 bg-muted/30">
          <FlowCanvas nodes={nodes} onNodesChange={canWrite ? setNodes : () => {}} selected={selected} onSelect={setSelected}
            onAdd={addStep} issues={issues} reached={flow?.reached} trigger={trigger} focusKey={focusKey} />
          {showIssues && issues.length > 0 && (
            <div className="absolute left-3 top-3 z-10 max-h-[45%] w-[min(420px,calc(100%-1.5rem))] overflow-y-auto rounded-xl border bg-card p-3 shadow-lg">
              <div className="mb-1 flex items-center justify-between">
                <h3 className="text-sm font-bold">{errors.length ? 'Fix before switching on' : 'Tips'}</h3>
                <button type="button" className="text-xs text-muted-foreground hover:underline" onClick={() => setShowIssues(false)}>Close</button>
              </div>
              <ul className="space-y-1 text-sm">
                {[...errors, ...warnings].map((i, ix) => (
                  <li key={ix}>
                    <button type="button" disabled={!i.node} onClick={() => { setSelected(i.node); setFocusKey(`${i.node}`); setTimeout(() => setFocusKey(null), 500); }}
                      className={cn('w-full rounded-md px-1.5 py-1 text-left hover:bg-muted', i.severity === 'error' ? 'text-destructive' : 'text-amber-700 dark:text-amber-400')}>
                      {i.severity === 'error' ? '● ' : '▲ '}{i.message}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* Side panel */}
        <aside className="w-[340px] shrink-0 overflow-y-auto border-l bg-background p-4 max-lg:hidden xl:w-[380px]">
          {selectedNode ? (
            <fieldset disabled={!canWrite} className="contents">
              <StepForm node={selectedNode} nodes={nodes} options={options} onChange={updateSelected} onDelete={deleteSelected}
                issues={issues.filter((i) => i.node === selectedNode.key)} />
            </fieldset>
          ) : (
            <fieldset disabled={!canWrite} className="contents">
              <FlowSettings draft={draft} change={change} issues={issues.filter((i) => !i.node)} />
            </fieldset>
          )}
        </aside>
      </div>

      {/* Narrow screens: the panel opens below the canvas */}
      {selectedNode && (
        <div className="max-h-[45%] overflow-y-auto border-t bg-background p-4 lg:hidden">
          <StepForm node={selectedNode} nodes={nodes} options={options} onChange={updateSelected} onDelete={deleteSelected} issues={issues.filter((i) => i.node === selectedNode.key)} />
        </div>
      )}
      <RunsSheet open={runsOpen} onClose={() => setRunsOpen(false)} flow={flow} />
    </div>
  );
}

function FlowSettings({ draft, change, issues }) {
  const tc = draft.trigger_config || {};
  const s = draft.settings || {};
  const setTc = (patch) => change({ trigger_config: { ...tc, ...patch } });
  const setS = (patch) => change({ settings: { ...s, ...patch } });
  const words = (k) => (tc[k] || []).join(', ');
  const toList = (v) => v.split(',').map((x) => x.trimStart()).slice(0, 20);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <GearSix size={20} weight="duotone" className="text-primary" />
        <div>
          <h2 className="font-bold">Flow settings</h2>
          <p className="text-xs text-muted-foreground">Click a step on the canvas to edit it.</p>
        </div>
      </div>
      {issues.length > 0 && (
        <ul className="space-y-1 rounded-lg bg-destructive/5 p-2 text-xs">
          {issues.map((i, ix) => <li key={ix} className={i.severity === 'error' ? 'text-destructive' : 'text-amber-700 dark:text-amber-400'}>{i.severity === 'error' ? '●' : '▲'} {i.message}</li>)}
        </ul>
      )}
      <Field label="Description (for the team)">
        <Textarea rows={2} value={draft.description || ''} onChange={(e) => change({ description: e.target.value || null })} />
      </Field>

      <section className="space-y-3 rounded-xl border p-3">
        <h3 className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Starts when</h3>
        <NativeSelect value={draft.trigger_type} onChange={(v) => change({ trigger_type: v || 'manual' })}
          options={Object.entries(TRIGGERS).map(([k, t]) => [k, t.label])} />
        <p className="text-xs text-muted-foreground">{TRIGGERS[draft.trigger_type]?.help}</p>
        {draft.trigger_type === 'keyword' && (
          <>
            <Field label="Keywords (comma separated)">
              <Input value={words('keywords')} placeholder="menu, price list" onChange={(e) => setTc({ keywords: toList(e.target.value) })} />
            </Field>
            <Field label="Match">
              <NativeSelect value={tc.match || 'exact'} onChange={(v) => setTc({ match: v || 'exact' })}
                options={[['exact', 'The whole message is the keyword'], ['contains', 'The message contains the keyword']]} />
            </Field>
          </>
        )}
        {draft.trigger_type === 'template_button' && (
          <Field label="Button text (one per line)" hint="Exactly as on the template, e.g. Yes, show designs">
            <Textarea rows={2} value={(tc.buttons || []).join('\n')} placeholder="Yes, show designs" onChange={(e) => setTc({ buttons: e.target.value.split('\n').slice(0, 10) })} />
          </Field>
        )}
        {draft.trigger_type !== 'manual' && (
          <label className="flex items-center justify-between gap-3 text-sm">
            <span>Only once per customer</span>
            <Switch checked={!!tc.once_per_contact} onCheckedChange={(v) => setTc({ once_per_contact: v })} />
          </label>
        )}
        {draft.trigger_type !== 'manual' && <p className="text-[11px] text-muted-foreground">Never starts while a team member has the chat. The team can also start any switched-on flow from a chat in the inbox.</p>}
      </section>

      <section className="space-y-3 rounded-xl border p-3">
        <h3 className="text-xs font-bold uppercase tracking-wide text-muted-foreground">When the answer doesn't fit</h3>
        <Field label="Ask again">
          <NativeSelect value={String(s.repeat ?? 1)} onChange={(v) => setS({ repeat: Number(v) })}
            options={[['0', 'Don\'t ask again'], ['1', 'Once'], ['2', 'Twice'], ['3', '3 times']]} />
        </Field>
        <Field label="Then">
          <NativeSelect value={s.on_no_match || 'ai'} onChange={(v) => setS({ on_no_match: v || 'ai' })}
            options={[['ai', 'The AI answers (the flow stops)'], ['team', 'Hand the chat to the team']]} />
        </Field>
        <Field label="Stop waiting for an answer after (hours)" hint="After this, the customer's next message is handled as usual">
          <Input type="number" min={1} max={168} value={s.timeout_hours ?? 24} onChange={(e) => setS({ timeout_hours: Number(e.target.value) || 24 })} />
        </Field>
      </section>

      <section className="rounded-xl bg-muted/50 p-3 text-xs text-muted-foreground">
        <p className="font-bold text-foreground">How flows and the AI work together</p>
        <p className="mt-1">While a flow waits for the customer, the flow answers and the AI stays quiet. "Hand to AI" ends the flow and the AI continues, seeing everything the customer answered. If the customer asks for a person, says STOP or "Not interested", the flow stops.</p>
      </section>
    </div>
  );
}
