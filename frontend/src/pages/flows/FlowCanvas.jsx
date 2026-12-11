// The drag-and-drop canvas: steps are cards, arrows are drawn from a card's dots to another card.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow, Background, Controls, MiniMap, Handle, Position, useReactFlow, applyNodeChanges, MarkerType,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Warning, WarningCircle, Users } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { STEPS, TONE, CARD_W, outputs, summary, connect } from './flowModel';

function StepCard({ data, selected }) {
  const { node, issues, reached, trigger } = data;
  const meta = STEPS[node.type] || STEPS.message;
  const Icon = meta.icon;
  const outs = outputs(node);
  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.length - errors;
  const text = node.type === 'start' ? trigger : summary(node);
  const multi = ['buttons', 'list', 'condition'].includes(node.type);
  return (
    <div
      style={{ width: CARD_W }}
      className={cn('rounded-xl border bg-card text-left shadow-sm transition-shadow',
        selected ? 'border-primary ring-2 ring-primary/30' : errors ? 'border-destructive' : 'border-border hover:border-primary/50',
        node.type === 'start' && 'border-emerald-500/60')}
    >
      {node.type !== 'start' && <Handle type="target" position={Position.Left} className="!size-3 !border-2 !border-card !bg-muted-foreground" />}
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-md', TONE[meta.tone])}><Icon size={14} weight="bold" /></span>
        <span className="min-w-0 flex-1 truncate text-xs font-bold">{meta.label}</span>
        {reached > 0 && <span className="flex items-center gap-0.5 rounded-full bg-muted px-1.5 text-[10px] font-bold text-muted-foreground" title={`${reached} customers reached this step`}><Users size={10} />{reached}</span>}
        {errors > 0 ? <WarningCircle size={15} weight="fill" className="text-destructive" />
          : warnings > 0 ? <Warning size={14} weight="fill" className="text-amber-500" /> : null}
      </div>
      <div className="px-3 py-2">
        <p className={cn('line-clamp-3 whitespace-pre-line text-xs', text ? 'text-foreground/90' : 'italic text-muted-foreground')}>{text || 'Click to set up'}</p>
        <p className="mt-1 font-mono text-[9px] text-muted-foreground/70">{node.key}</p>
      </div>
      {multi && (
        <div className="space-y-1 border-t bg-muted/30 px-2 py-1.5">
          {outs.map((o) => (
            <div key={o.id} className="relative flex items-center rounded-md bg-background/80 px-2 py-1 text-[11px] font-semibold">
              <span className="truncate pr-3">{o.label}</span>
              <Handle type="source" id={o.id} position={Position.Right}
                className={cn('!size-3 !border-2 !border-card', o.target ? '!bg-primary' : '!bg-muted-foreground')} style={{ right: -14 }} />
            </div>
          ))}
        </div>
      )}
      {!multi && outs.length === 1 && (
        <Handle type="source" id="next" position={Position.Right} className={cn('!size-3 !border-2 !border-card', outs[0].target ? '!bg-primary' : '!bg-muted-foreground')} />
      )}
    </div>
  );
}

const NODE_TYPES = { step: StepCard };

/** Needs a <ReactFlowProvider> around it (the editor page provides one, so the palette can place steps too).
 *
 * @param nodes        the flow's steps [{key,type,x,y,config}]
 * @param onNodesChange(nodes) whole-array updates (positions, arrows, deletions)
 * @param selected / onSelect  the step open in the side panel (null = flow settings)
 * @param onAdd(type, position) a step dropped from the palette
 */
export default function FlowCanvas({ nodes, onNodesChange, selected, onSelect, onAdd, issues, reached, trigger, focusKey }) {
  const rf = useReactFlow();
  const wrapper = useRef(null);
  const issuesBy = useMemo(() => {
    const m = new Map();
    for (const i of issues) if (i.node) m.set(i.node, [...(m.get(i.node) || []), i]);
    return m;
  }, [issues]);

  const derived = useMemo(() => nodes.map((n) => ({
    id: n.key, type: 'step', position: { x: n.x ?? 0, y: n.y ?? 0 }, selected: n.key === selected, deletable: n.type !== 'start',
    data: { node: n, issues: issuesBy.get(n.key) || [], reached: reached?.[n.key] || 0, trigger },
  })), [nodes, selected, issuesBy, reached, trigger]);
  const [rfNodes, setRfNodes] = useState(derived);
  useEffect(() => { setRfNodes(derived); }, [derived]);

  const edges = useMemo(() => nodes.flatMap((n) => outputs(n).filter((o) => o.target && nodes.some((m) => m.key === o.target)).map((o) => ({
    id: `${n.key}|${o.id}|${o.target}`, source: n.key, sourceHandle: o.id, target: o.target,
    type: 'smoothstep', markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    label: n.type === 'condition' ? o.label : undefined, labelBgPadding: [4, 2], labelStyle: { fontSize: 10, fontWeight: 700 },
    style: { strokeWidth: 1.75 },
  }))), [nodes]);

  // Fit once the flow is on screen, and when the validator asks to show a step. A long flow
  // would only fit at a zoom where the cards can't be read: then it opens at a readable zoom
  // with the Start step on the left, and the minimap / scroll show the rest.
  const fitted = useRef(false);
  useEffect(() => {
    if (fitted.current || !nodes.length) return;
    fitted.current = true;
    setTimeout(() => {
      const box = wrapper.current?.getBoundingClientRect();
      if (!box?.width) return rf.fitView({ padding: 0.15, maxZoom: 1 });
      const xs = nodes.map((n) => n.x ?? 0);
      const ys = nodes.map((n) => n.y ?? 0);
      const minX = Math.min(...xs); const minY = Math.min(...ys);
      const w = Math.max(...xs) + CARD_W - minX; const h = Math.max(...ys) + 170 - minY;
      const fit = Math.min((box.width - 80) / w, (box.height - 80) / h, 1);
      if (fit >= 0.7) return rf.fitView({ padding: 0.15, maxZoom: 1 });
      const zoom = 0.8;
      const start = nodes.find((n) => n.type === 'start') || nodes[0];
      const y = h * zoom < box.height - 80 ? (box.height - h * zoom) / 2 - minY * zoom : 40 - minY * zoom;
      rf.setViewport({ x: 40 - (start.x ?? minX) * zoom, y, zoom });
    }, 50);
  }, [nodes, rf]);
  useEffect(() => {
    if (!focusKey) return;
    const n = nodes.find((x) => x.key === focusKey);
    if (n) rf.setCenter((n.x ?? 0) + CARD_W / 2, (n.y ?? 0) + 80, { zoom: Math.max(rf.getZoom(), 0.8), duration: 400 });
  }, [focusKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const updateNode = useCallback((key, fn) => onNodesChange(nodes.map((n) => (n.key === key ? fn(n) : n))), [nodes, onNodesChange]);

  const onConnect = useCallback((c) => {
    if (!c.source || !c.target || c.source === c.target) return;
    updateNode(c.source, (n) => ({ ...n, config: connect(n, c.sourceHandle || 'next', c.target) }));
  }, [updateNode]);

  const onEdgesDelete = useCallback((deleted) => {
    let next = nodes;
    for (const e of deleted) next = next.map((n) => (n.key === e.source ? { ...n, config: connect(n, e.sourceHandle, null) } : n));
    onNodesChange(next);
  }, [nodes, onNodesChange]);

  const onNodesDelete = useCallback((deleted) => {
    const keys = new Set(deleted.map((d) => d.id));
    let next = nodes.filter((n) => !keys.has(n.key));
    next = next.map((n) => {
      let config = n.config || {};
      for (const o of outputs(n)) if (keys.has(o.target)) config = connect({ ...n, config }, o.id, null);
      return { ...n, config };
    });
    onNodesChange(next);
    if (keys.has(selected)) onSelect(null);
  }, [nodes, onNodesChange, selected, onSelect]);

  const onDragStop = useCallback((_e, _n, dragged) => {
    const moved = new Map(dragged.map((d) => [d.id, d.position]));
    onNodesChange(nodes.map((n) => (moved.has(n.key) ? { ...n, x: Math.round(moved.get(n.key).x), y: Math.round(moved.get(n.key).y) } : n)));
  }, [nodes, onNodesChange]);

  const onDrop = useCallback((e) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('application/bb-flow-step');
    if (!type) return;
    const p = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    onAdd(type, { x: Math.round(p.x - CARD_W / 2), y: Math.round(p.y - 30) });
  }, [rf, onAdd]);

  return (
    <div ref={wrapper} className="absolute inset-0" onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }} onDrop={onDrop}>
      <ReactFlow
        nodes={rfNodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodesChange={(ch) => setRfNodes((ns) => applyNodeChanges(ch, ns))}
        onNodeDragStop={onDragStop}
        onConnect={onConnect}
        onEdgesDelete={onEdgesDelete}
        onNodesDelete={onNodesDelete}
        onNodeClick={(_e, n) => onSelect(n.id)}
        onPaneClick={() => onSelect(null)}
        deleteKeyCode={['Backspace', 'Delete']}
        minZoom={0.15}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
        defaultEdgeOptions={{ interactionWidth: 18 }}
      >
        <Background gap={22} size={1.2} />
        <Controls showInteractive={false} position="bottom-left" />
        <MiniMap
          pannable zoomable position="bottom-right" style={{ width: 168, height: 104 }}
          className="!hidden overflow-hidden rounded-md border !bg-card shadow-sm md:!block"
          maskColor="rgba(120, 120, 120, 0.18)"
          nodeColor={(n) => (n.data?.node?.type === 'start' ? '#10b981' : '#94a3b8')}
        />
      </ReactFlow>
    </div>
  );
}

/** Where a new step goes: the free spot nearest the middle of what is on screen, so it never
 *  lands on top of another card. */
export function useDropPoint() {
  const rf = useReactFlow();
  return useCallback(() => {
    const el = document.querySelector('.react-flow');
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    const c = rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    const W = CARD_W; const H = 150; const GAP = 30;
    const taken = rf.getNodes().map((n) => ({
      x: n.position.x, y: n.position.y, w: n.measured?.width || W, h: n.measured?.height || H,
    }));
    const free = (x, y) => taken.every((t) => x + W + GAP <= t.x || t.x + t.w + GAP <= x || y + H + GAP <= t.y || t.y + t.h + GAP <= y);
    const spots = [];
    for (let i = -3; i <= 3; i++) for (let j = -5; j <= 5; j++) spots.push({ x: c.x - W / 2 + i * (W + GAP + 10), y: c.y - H / 2 + j * 90 });
    spots.sort((a, b) => Math.hypot(a.x - c.x, a.y - c.y) - Math.hypot(b.x - c.x, b.y - c.y));
    const p = spots.find((s) => free(s.x, s.y)) || { x: c.x - W / 2, y: c.y - H / 2 };
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }, [rf]);
}
