// The right-hand panel: settings of the selected step, and where each of its arrows goes.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Trash, MagnifyingGlass, X } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { NativeSelect } from '@/components/ui/native-select';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { STEPS, LIMITS, outputs, connect, newOptionId, OP_LABEL } from './flowModel';

export function Field({ label, hint, count, max, children, className }) {
  return (
    <label className={cn('block', className)}>
      <span className="mb-1 flex items-baseline justify-between gap-2 text-xs font-bold text-muted-foreground">
        <span>{label}</span>
        {max != null && <span className={cn('font-normal tabular-nums', count > max && 'font-bold text-destructive')}>{count}/{max}</span>}
      </span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  );
}

/** Answers saved by questions / menus in this flow, usable as {{name}} in texts and in conditions. */
export function savedAnswers(nodes) {
  return [...new Set(nodes.map((n) => n.config?.save_as).filter(Boolean))];
}

function VarChips({ nodes, onPick }) {
  const vars = ['first_name', 'name', ...savedAnswers(nodes)];
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {vars.map((v) => (
        <button key={v} type="button" onClick={() => onPick(`{{${v}}}`)}
          className="rounded-md border bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:border-primary hover:text-primary">{`{{${v}}}`}</button>
      ))}
    </div>
  );
}

function TextWithVars({ label, value, onChange, max, nodes, rows = 4, placeholder, hint }) {
  return (
    <Field label={label} count={(value || '').length} max={max} hint={hint}>
      <Textarea rows={rows} value={value || ''} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      <VarChips nodes={nodes} onPick={(v) => onChange(`${value || ''}${v}`)} />
    </Field>
  );
}

const saveAsHint = 'Small letters, numbers and _ (e.g. event_date). Use it later as {{event_date}} or in a Condition.';
const cleanVar = (v) => v.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, '').slice(0, 31);

export default function StepForm({ node, nodes, options, onChange, onDelete, issues }) {
  const meta = STEPS[node.type];
  const c = node.config || {};
  const set = (patch) => onChange({ ...c, ...patch });
  const others = nodes.filter((n) => n.key !== node.key && n.type !== 'start');
  const Icon = meta.icon;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <Icon size={20} weight="duotone" className="text-primary" />
        <div className="min-w-0 flex-1">
          <h2 className="font-bold">{meta.label}</h2>
          <p className="text-xs text-muted-foreground">{meta.help}</p>
        </div>
        {node.type !== 'start' && <Button size="icon-sm" variant="ghost" aria-label="Delete step" className="text-destructive" onClick={onDelete}><Trash size={16} /></Button>}
      </div>
      {issues.length > 0 && (
        <ul className="space-y-1 rounded-lg bg-destructive/5 p-2 text-xs">
          {issues.map((i, ix) => <li key={ix} className={i.severity === 'error' ? 'text-destructive' : 'text-amber-700 dark:text-amber-400'}>{i.severity === 'error' ? '●' : '▲'} {i.message}</li>)}
        </ul>
      )}

      {node.type === 'message' && <TextWithVars label="Message" value={c.text} max={LIMITS.text} nodes={nodes} rows={6} onChange={(text) => set({ text })} placeholder="Hello {{first_name}} 🎈" />}

      {node.type === 'buttons' && (
        <>
          <Field label="Heading (optional)" count={(c.header || '').length} max={LIMITS.header}>
            <Input value={c.header || ''} onChange={(e) => set({ header: e.target.value })} />
          </Field>
          <TextWithVars label="Message" value={c.text} max={LIMITS.interactive} nodes={nodes} onChange={(text) => set({ text })} placeholder="What are you celebrating?" />
          <Field label="Footer (optional)" count={(c.footer || '').length} max={LIMITS.footer}>
            <Input value={c.footer || ''} onChange={(e) => set({ footer: e.target.value })} />
          </Field>
          <Options items={c.buttons || []} max={LIMITS.buttons} titleMax={LIMITS.button} noun="button"
            onChange={(buttons) => set({ buttons })} />
          <Field label="Save the choice as (optional)" hint={saveAsHint}>
            <Input value={c.save_as || ''} placeholder="occasion" onChange={(e) => set({ save_as: cleanVar(e.target.value) || undefined })} className="font-mono" />
          </Field>
        </>
      )}

      {node.type === 'list' && (
        <>
          <TextWithVars label="Message" value={c.text} max={LIMITS.interactive} nodes={nodes} onChange={(text) => set({ text })} placeholder="Which package would you like?" />
          <Field label="Menu button" count={(c.button || '').length} max={LIMITS.listButton} hint="The customer taps this to open the options">
            <Input value={c.button || ''} onChange={(e) => set({ button: e.target.value })} />
          </Field>
          <Options items={c.rows || []} max={LIMITS.rows} titleMax={LIMITS.rowTitle} noun="option" withDescription
            onChange={(rows) => set({ rows })} />
          <Field label="Save the choice as (optional)" hint={saveAsHint}>
            <Input value={c.save_as || ''} placeholder="package" onChange={(e) => set({ save_as: cleanVar(e.target.value) || undefined })} className="font-mono" />
          </Field>
        </>
      )}

      {node.type === 'question' && (
        <>
          <TextWithVars label="Question" value={c.text} max={LIMITS.text} nodes={nodes} onChange={(text) => set({ text })} placeholder="When is the event? Please share the date." />
          <Field label="Save the answer as" hint={saveAsHint}>
            <Input value={c.save_as || ''} placeholder="event_date" onChange={(e) => set({ save_as: cleanVar(e.target.value) })} className="font-mono" />
          </Field>
          <Field label="Expected answer">
            <NativeSelect value={c.expect || 'text'} onChange={(v) => set({ expect: v || 'text' })}
              options={[['text', 'Any text'], ['number', 'A number (budget, guests…)'], ['photo', 'A photo'], ['location', 'A location pin']]} />
          </Field>
          {(c.expect || 'text') === 'text' && (
            <label className="flex items-center justify-between gap-3 text-sm">
              <span>Also save as the customer's name</span>
              <Switch checked={!!c.save_to_name} onCheckedChange={(v) => set({ save_to_name: v })} />
            </label>
          )}
          <Field label="If the answer doesn't fit (optional)" hint="Sent before asking again. Leave empty for the default.">
            <Input value={c.retry_text || ''} placeholder="Sorry, I didn't catch that." onChange={(e) => set({ retry_text: e.target.value || undefined })} />
          </Field>
        </>
      )}

      {node.type === 'media' && <MediaFields c={c} set={set} nodes={nodes} />}

      {node.type === 'template' && <TemplateFields c={c} set={set} templates={options?.templates || []} />}

      {node.type === 'condition' && <ConditionFields c={c} set={set} nodes={nodes} tags={options?.tags || []} />}

      {node.type === 'wait' && (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Wait"><Input type="number" min={1} value={c.amount ?? ''} onChange={(e) => set({ amount: e.target.value === '' ? '' : Number(e.target.value) })} /></Field>
            <Field label="Unit"><NativeSelect value={c.unit || 'minutes'} onChange={(v) => set({ unit: v || 'minutes' })} options={[['minutes', 'Minutes'], ['hours', 'Hours'], ['days', 'Days']]} /></Field>
          </div>
          <p className="text-xs text-muted-foreground">If the customer writes during the wait, the AI answers as usual and the flow carries on afterwards. Waits are skipped in the test chat. After a day or more, WhatsApp only allows templates.</p>
        </>
      )}

      {node.type === 'tag' && (
        <>
          <Field label="Action"><NativeSelect value={c.action || 'add'} onChange={(v) => set({ action: v || 'add' })} options={[['add', 'Add the tag'], ['remove', 'Remove the tag']]} /></Field>
          <Field label="Tag" hint="A new tag is created if it doesn't exist yet">
            <Input list="flow-tags" value={c.tag || ''} onChange={(e) => set({ tag: e.target.value })} placeholder="Hot lead" />
            <datalist id="flow-tags">{(options?.tags || []).map((t) => <option key={t.name} value={t.name} />)}</datalist>
          </Field>
        </>
      )}

      {node.type === 'team' && (
        <>
          <TextWithVars label="Message to the customer (optional)" value={c.text} max={LIMITS.text} nodes={nodes} rows={3} onChange={(text) => set({ text })} />
          <Field label="Why (shown to the team)" hint="The chat moves to Needs human and the team's alert phones are notified">
            <Input value={c.reason || ''} onChange={(e) => set({ reason: e.target.value })} placeholder="Customer wants to talk to the team" />
          </Field>
        </>
      )}

      {node.type === 'ai' && (
        <label className="flex items-center justify-between gap-3 rounded-lg border p-3 text-sm">
          <span>
            <span className="block font-bold">AI replies right away</span>
            <span className="block text-xs text-muted-foreground">Off: the AI waits for the customer's next message. The AI sees everything said in the flow.</span>
          </span>
          <Switch checked={c.reply_now !== false} onCheckedChange={(v) => set({ reply_now: v })} />
        </label>
      )}

      {node.type === 'end' && <TextWithVars label="Closing message (optional)" value={c.text} max={LIMITS.text} nodes={nodes} rows={3} onChange={(text) => set({ text })} />}

      {node.type === 'start' && <p className="rounded-lg bg-muted/50 p-3 text-sm text-muted-foreground">How this flow starts is set under <b>Flow settings</b> (click an empty part of the canvas).</p>}

      {outputs(node).length > 0 && (
        <div className="space-y-2 border-t pt-3">
          <h3 className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Goes to</h3>
          {outputs(node).map((o) => (
            <Field key={o.id} label={o.label ? `“${o.label}” →` : 'Next step →'}>
              <NativeSelect value={o.target || ''} placeholder="— nothing (the flow ends) —" onChange={(v) => onChange(connect({ ...node, config: c }, o.id, v))}
                options={others.map((n) => [n.key, `${STEPS[n.type].label} · ${n.key}`])} />
            </Field>
          ))}
          <p className="text-[11px] text-muted-foreground">Or drag from a dot on the card to another step.</p>
        </div>
      )}
    </div>
  );
}

function Options({ items, max, titleMax, noun, withDescription, onChange }) {
  const update = (i, patch) => onChange(items.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="space-y-2">
      <span className="text-xs font-bold text-muted-foreground">{noun === 'button' ? 'Buttons' : 'Options'} ({items.length}/{max})</span>
      {items.map((it, i) => (
        <div key={it.id} className="rounded-lg border p-2">
          <div className="flex items-center gap-1.5">
            <span className="w-5 text-center text-xs font-bold text-muted-foreground">{i + 1}</span>
            <Input value={it.title || ''} aria-label={`${noun} ${i + 1}`} onChange={(e) => update(i, { title: e.target.value })}
              className={cn('h-8 flex-1', (it.title || '').length > titleMax && 'border-destructive')} />
            <span className={cn('w-10 text-right text-[10px] tabular-nums text-muted-foreground', (it.title || '').length > titleMax && 'font-bold text-destructive')}>{(it.title || '').length}/{titleMax}</span>
            {items.length > 1 && <Button size="icon-xs" variant="ghost" aria-label={`Remove ${noun} ${i + 1}`} onClick={() => onChange(items.filter((_, j) => j !== i))}><X size={12} /></Button>}
          </div>
          {withDescription && (
            <Input value={it.description || ''} placeholder="Description (optional)" onChange={(e) => update(i, { description: e.target.value || undefined })}
              className={cn('mt-1.5 h-7 text-xs', (it.description || '').length > LIMITS.rowDescription && 'border-destructive')} />
          )}
        </div>
      ))}
      {items.length < max && (
        <Button size="sm" variant="outline" onClick={() => onChange([...items, { id: newOptionId(), title: '', next: null }])}><Plus size={14} /> Add {noun}</Button>
      )}
    </div>
  );
}

function MediaFields({ c, set, nodes }) {
  const [picking, setPicking] = useState(false);
  const [q, setQ] = useState('');
  const { data: chosen } = useQuery({
    queryKey: ['gallery-item', c.gallery_item_id], enabled: !!c.gallery_item_id,
    queryFn: async () => (await api.get(`/gallery/items/${c.gallery_item_id}`)).data.item,
  });
  const { data: found } = useQuery({
    queryKey: ['flow-gallery', q], enabled: picking,
    queryFn: async () => (await api.get('/gallery/items', { params: { status: 'sendable', q: q || undefined, limit: 24 } })).data.items,
  });
  return (
    <>
      <Field label="Type">
        <NativeSelect value={c.media_type || 'image'} onChange={(v) => set({ media_type: v || 'image', ...(v !== 'image' ? { gallery_item_id: null } : {}) })}
          options={[['image', 'Photo'], ['video', 'Video'], ['document', 'Document (PDF…)']]} />
      </Field>
      {(c.media_type || 'image') === 'image' && (
        <div className="space-y-2">
          <span className="text-xs font-bold text-muted-foreground">From the gallery</span>
          {c.gallery_item_id ? (
            <div className="flex items-center gap-2 rounded-lg border p-2">
              {chosen?.thumb_url && <img src={chosen.thumb_url} alt="" className="size-14 rounded-md object-cover" />}
              <span className="min-w-0 flex-1 truncate text-sm">{chosen?.title || 'Gallery photo'}</span>
              <Button size="xs" variant="ghost" onClick={() => set({ gallery_item_id: null })}>Remove</Button>
            </div>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setPicking((p) => !p)}><MagnifyingGlass size={14} /> Pick a gallery photo</Button>
          )}
          {picking && !c.gallery_item_id && (
            <div className="rounded-lg border p-2">
              <Input value={q} placeholder="Search (theme, title…)" onChange={(e) => setQ(e.target.value)} className="h-8" />
              <div className="mt-2 grid max-h-64 grid-cols-3 gap-1.5 overflow-y-auto">
                {(found || []).map((g) => (
                  <button key={g.id} type="button" title={g.title} onClick={() => { set({ gallery_item_id: g.id, url: '' }); setPicking(false); }}
                    className="overflow-hidden rounded-md border hover:ring-2 hover:ring-primary">
                    <img src={g.thumb_url} alt={g.title} className="aspect-square w-full object-cover" loading="lazy" />
                  </button>
                ))}
                {found && !found.length && <p className="col-span-3 p-2 text-xs text-muted-foreground">No photos found.</p>}
              </div>
            </div>
          )}
        </div>
      )}
      {!c.gallery_item_id && (
        <Field label={(c.media_type || 'image') === 'image' ? 'Or a public link' : 'Public link'} hint="Must start with https:// and open without signing in">
          <Input value={c.url || ''} placeholder="https://…" onChange={(e) => set({ url: e.target.value.trim() })} />
        </Field>
      )}
      {c.media_type === 'document' && (
        <Field label="File name (optional)"><Input value={c.filename || ''} placeholder="BalloonsBuzz price list.pdf" onChange={(e) => set({ filename: e.target.value || undefined })} /></Field>
      )}
      <TextWithVars label="Caption (optional)" value={c.caption} max={LIMITS.caption} nodes={nodes} rows={2} onChange={(caption) => set({ caption })} />
    </>
  );
}

const STATUS = { approved: 'approved', pending: 'pending', rejected: 'rejected', paused: 'paused', disabled: 'disabled' };

function TemplateFields({ c, set, templates }) {
  const t = templates.find((x) => x.name === c.template);
  const body = t?.components?.find((x) => x.type === 'BODY')?.text;
  return (
    <>
      <Field label="Template" hint="Fields like the customer's name are filled in automatically from the template's settings.">
        <NativeSelect value={c.template || ''} placeholder="Choose a template…" onChange={(v) => set({ template: v || '' })}
          options={templates.map((x) => [x.name, `${x.name} (${STATUS[x.status] || x.status})`])} />
      </Field>
      {body && <p className="whitespace-pre-line rounded-lg bg-muted/50 p-3 text-sm">{body}</p>}
      {t && t.status !== 'approved' && <p className="text-xs text-amber-700 dark:text-amber-400">Not approved by Meta yet: this step is skipped until it is.</p>}
    </>
  );
}

const FIELDS = [['var', 'A saved answer'], ['reply', 'The customer\'s last reply'], ['tag', 'A tag on the contact'], ['name', 'The customer\'s name'], ['time', 'Time now (India)']];
const OPS = {
  var: ['equals', 'not_equals', 'contains', 'not_contains', 'is_set', 'is_empty', 'gt', 'lt'],
  reply: ['equals', 'not_equals', 'contains', 'not_contains'],
  name: ['is_set', 'is_empty'],
  tag: ['has', 'not_has'],
  time: ['between'],
};

function ConditionFields({ c, set, nodes, tags }) {
  const rules = c.rules || [];
  const vars = savedAnswers(nodes);
  const update = (i, patch) => set({ rules: rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  return (
    <>
      <Field label="Go to Yes when">
        <NativeSelect value={c.match || 'all'} onChange={(v) => set({ match: v || 'all' })} options={[['all', 'All rules match'], ['any', 'Any rule matches']]} />
      </Field>
      {rules.map((r, i) => (
        <div key={i} className="space-y-1.5 rounded-lg border p-2">
          <div className="flex items-center gap-1.5">
            <NativeSelect value={r.field} className="flex-1" aria-label="What to check"
              onChange={(v) => update(i, { field: v, op: OPS[v][0], value: v === 'time' ? '10:00-20:00' : '', var: v === 'var' ? r.var || '' : undefined })}
              options={FIELDS} />
            {rules.length > 1 && <Button size="icon-xs" variant="ghost" aria-label="Remove rule" onClick={() => set({ rules: rules.filter((_, j) => j !== i) })}><X size={12} /></Button>}
          </div>
          {r.field === 'var' && (
            <>
              <Input list="flow-vars" value={r.var || ''} placeholder="event_date" className="h-8 font-mono" aria-label="Saved answer"
                onChange={(e) => update(i, { var: cleanVar(e.target.value) })} />
              <datalist id="flow-vars">{vars.map((v) => <option key={v} value={v} />)}</datalist>
            </>
          )}
          <NativeSelect value={r.op} aria-label="How to compare" onChange={(v) => update(i, { op: v })} options={OPS[r.field].map((o) => [o, OP_LABEL[o]])} />
          {!['is_set', 'is_empty'].includes(r.op) && (
            r.field === 'tag' ? (
              <>
                <Input list="flow-tags-c" value={r.value || ''} placeholder="Tag" className="h-8" aria-label="Tag" onChange={(e) => update(i, { value: e.target.value })} />
                <datalist id="flow-tags-c">{tags.map((t) => <option key={t.name} value={t.name} />)}</datalist>
              </>
            ) : (
              <Input value={r.value || ''} className="h-8" aria-label="Value"
                placeholder={r.field === 'time' ? '10:00-20:00' : ['gt', 'lt'].includes(r.op) ? '10000' : 'value'}
                onChange={(e) => update(i, { value: e.target.value })} />
            )
          )}
        </div>
      ))}
      <Button size="sm" variant="outline" onClick={() => set({ rules: [...rules, { field: 'var', var: '', op: 'equals', value: '' }] })}><Plus size={14} /> Add rule</Button>
      <p className="text-[11px] text-muted-foreground">Text is compared without caring about capitals or punctuation.</p>
    </>
  );
}
