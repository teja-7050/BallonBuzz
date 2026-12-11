// Flow steps on the canvas: labels, icons, default settings and where each step's arrows go.
// Mirrors backend/src/flows/graph.js (the server checks every flow again on save).
import {
  PlayCircle, ChatText, ListChecks, ListBullets, Image, FileText, Question, GitBranch, Timer, Tag, UserCircle, Robot, FlagCheckered,
} from '@phosphor-icons/react';

export const STEPS = {
  start: { label: 'Start', icon: PlayCircle, tone: 'emerald', help: 'Where the flow begins' },
  message: { label: 'Send message', icon: ChatText, tone: 'sky', help: 'A text message' },
  buttons: { label: 'Buttons', icon: ListChecks, tone: 'primary', help: 'Up to 3 reply buttons; each leads somewhere', waits: true },
  list: { label: 'List menu', icon: ListBullets, tone: 'indigo', help: 'A menu of up to 10 options', waits: true },
  question: { label: 'Ask a question', icon: Question, tone: 'violet', help: 'Saves the answer (date, area, name…)', waits: true },
  media: { label: 'Send photo / file', icon: Image, tone: 'cyan', help: 'A gallery photo, video or document' },
  template: { label: 'Send template', icon: FileText, tone: 'teal', help: 'An approved template (works after 24 hours)' },
  condition: { label: 'Condition', icon: GitBranch, tone: 'amber', help: 'Yes / No based on answers, tags or time' },
  wait: { label: 'Wait', icon: Timer, tone: 'orange', help: 'Pause before the next step' },
  tag: { label: 'Tag the contact', icon: Tag, tone: 'pink', help: 'Add or remove a tag' },
  team: { label: 'Hand to team', icon: UserCircle, tone: 'rose', help: 'A person takes the chat (team alerted)', end: true },
  ai: { label: 'Hand to AI', icon: Robot, tone: 'purple', help: 'The AI agent continues the chat', end: true },
  end: { label: 'End', icon: FlagCheckered, tone: 'slate', help: 'Finish (optionally with a message)', end: true },
};
export const ADDABLE = ['message', 'buttons', 'list', 'question', 'media', 'template', 'condition', 'wait', 'tag', 'ai', 'team', 'end'];

export const TONE = {
  emerald: 'text-emerald-600 bg-emerald-500/10 dark:text-emerald-400',
  sky: 'text-sky-600 bg-sky-500/10 dark:text-sky-400',
  primary: 'text-primary bg-primary/10',
  indigo: 'text-indigo-600 bg-indigo-500/10 dark:text-indigo-400',
  violet: 'text-violet-600 bg-violet-500/10 dark:text-violet-400',
  cyan: 'text-cyan-600 bg-cyan-500/10 dark:text-cyan-400',
  teal: 'text-teal-600 bg-teal-500/10 dark:text-teal-400',
  amber: 'text-amber-600 bg-amber-500/10 dark:text-amber-400',
  orange: 'text-orange-600 bg-orange-500/10 dark:text-orange-400',
  pink: 'text-pink-600 bg-pink-500/10 dark:text-pink-400',
  rose: 'text-rose-600 bg-rose-500/10 dark:text-rose-400',
  purple: 'text-purple-600 bg-purple-500/10 dark:text-purple-400',
  slate: 'text-slate-600 bg-slate-500/10 dark:text-slate-300',
};

export const TRIGGERS = {
  keyword: { label: 'Customer types a keyword', help: 'e.g. "menu" or "price list"' },
  first_message: { label: 'A new customer\'s first message', help: 'Greets everyone who messages for the first time' },
  template_button: { label: 'Customer taps a template button', help: 'e.g. "Yes, show designs" on a reminder' },
  manual: { label: 'Started by the team', help: 'From a chat in the inbox' },
};

export const LIMITS = { text: 4096, interactive: 1024, button: 20, buttons: 3, rows: 10, rowTitle: 24, rowDescription: 72, listButton: 20, header: 60, footer: 60, caption: 1024 };

const rid = () => Math.random().toString(36).slice(2, 7);

export function defaultConfig(type) {
  switch (type) {
    case 'message': return { text: '', next: null };
    case 'buttons': return { text: '', buttons: [{ id: rid(), title: 'Yes', next: null }, { id: rid(), title: 'No', next: null }] };
    case 'list': return { text: '', button: 'See options', rows: [{ id: rid(), title: 'Option 1', next: null }] };
    case 'question': return { text: '', save_as: '', expect: 'text', next: null };
    case 'media': return { media_type: 'image', gallery_item_id: null, url: '', caption: '', next: null };
    case 'template': return { template: '', next: null };
    case 'condition': return { match: 'all', rules: [{ field: 'var', var: '', op: 'equals', value: '' }], yes: null, no: null };
    case 'wait': return { amount: 1, unit: 'hours', next: null };
    case 'tag': return { action: 'add', tag: '', next: null };
    case 'team': return { text: 'Sure, our team will reply to you here shortly 🙏', reason: '' };
    case 'ai': return { reply_now: true };
    case 'end': return { text: '' };
    default: return { next: null };
  }
}
export const newOptionId = rid;

export function newKey(type, nodes) {
  const taken = new Set(nodes.map((n) => n.key));
  for (let i = 1; ; i += 1) {
    const k = `${type}_${i}`;
    if (!taken.has(k)) return k;
  }
}

/** Outgoing arrows: [{ id, label, target }] (id = canvas handle). */
export function outputs(node) {
  const c = node.config || {};
  switch (node.type) {
    case 'buttons': return (c.buttons || []).map((b, i) => ({ id: `button:${b.id}`, label: b.title || `Button ${i + 1}`, target: b.next || null }));
    case 'list': return (c.rows || []).map((r, i) => ({ id: `row:${r.id}`, label: r.title || `Option ${i + 1}`, target: r.next || null }));
    case 'condition': return [{ id: 'yes', label: 'Yes', target: c.yes || null }, { id: 'no', label: 'No', target: c.no || null }];
    default: return STEPS[node.type]?.end ? [] : [{ id: 'next', label: null, target: c.next || null }];
  }
}

/** Config with one output pointed at `target` (null removes the arrow). */
export function connect(node, handle, target) {
  const c = node.config || {};
  const t = target || null;
  if (handle === 'next') return { ...c, next: t };
  if (handle === 'yes' || handle === 'no') return { ...c, [handle]: t };
  const [kind, id] = String(handle).split(':');
  if (kind === 'button') return { ...c, buttons: (c.buttons || []).map((b) => (b.id === id ? { ...b, next: t } : b)) };
  if (kind === 'row') return { ...c, rows: (c.rows || []).map((r) => (r.id === id ? { ...r, next: t } : r)) };
  return c;
}

/** Removes every arrow into `key` (when a step is deleted). */
export function unlinkAll(nodes, key) {
  return nodes.map((n) => {
    let config = n.config || {};
    for (const o of outputs(n)) if (o.target === key) config = connect({ ...n, config }, o.id, null);
    return config === n.config ? n : { ...n, config };
  });
}

const OPS = { equals: 'is', not_equals: 'is not', contains: 'contains', not_contains: 'doesn\'t contain', is_set: 'is filled', is_empty: 'is empty', gt: '>', lt: '<', has: 'has', not_has: 'doesn\'t have', between: 'between' };
export const OP_LABEL = OPS;

/** One line shown on the canvas card. */
export function summary(node) {
  const c = node.config || {};
  switch (node.type) {
    case 'message': case 'buttons': case 'list': case 'question': return c.text || '';
    case 'media': return c.caption || (c.gallery_item_id ? 'Gallery photo' : c.url ? c.url.replace(/^https:\/\//, '') : '');
    case 'template': return c.template || '';
    case 'condition': return (c.rules || []).map((r) => {
      const what = r.field === 'var' ? r.var || 'answer' : r.field === 'reply' ? 'reply' : r.field === 'tag' ? 'tag' : r.field === 'name' ? 'name' : 'time';
      return `${what} ${OPS[r.op] || r.op}${['is_set', 'is_empty'].includes(r.op) ? '' : ` ${r.value || '…'}`}`;
    }).join(c.match === 'any' ? ' or ' : ' and ');
    case 'wait': return `${c.amount || '?'} ${c.unit || 'minutes'}`;
    case 'tag': return `${c.action === 'remove' ? 'Remove' : 'Add'} "${c.tag || '…'}"`;
    case 'team': return c.reason || c.text || '';
    case 'ai': return c.reply_now === false ? 'AI answers the next message' : 'AI replies right away';
    case 'end': return c.text || '';
    default: return '';
  }
}

export const CARD_W = 260;

/** Columns by distance from Start; used when a flow has no positions yet. */
export function autoLayout(nodes) {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const depth = new Map();
  const start = nodes.find((n) => n.type === 'start');
  const queue = start ? [[start.key, 0]] : [];
  while (queue.length) {
    const [k, d] = queue.shift();
    if (depth.has(k)) continue;
    depth.set(k, d);
    for (const o of outputs(byKey.get(k))) if (o.target && byKey.has(o.target) && !depth.has(o.target)) queue.push([o.target, d + 1]);
  }
  let orphan = Math.max(0, ...depth.values()) + 1;
  const rows = new Map();
  return nodes.map((n) => {
    const d = depth.has(n.key) ? depth.get(n.key) : orphan++;
    const r = rows.get(d) || 0;
    rows.set(d, r + 1);
    return { ...n, x: d * (CARD_W + 90), y: r * 190 };
  });
}
