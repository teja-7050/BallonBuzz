// Flow graphs: the step types, where each step's arrows go, and the checks a flow must pass
// before it can be switched on. Pure functions (no database), shared by the API and the engine.
//
// A graph is { nodes: [{ key, type, x, y, config }] }. Arrows live inside each step's config:
//   next                 single-exit steps
//   buttons[i].next      Buttons step (one arrow per button)
//   rows[i].next         List step (one arrow per row)
//   yes / no             Condition step
// so a flow can be copied without rewriting ids.

const TYPES = {
  start: { label: 'Start' },
  message: { label: 'Send message' },
  buttons: { label: 'Buttons', waits: true },
  list: { label: 'List menu', waits: true },
  media: { label: 'Send photo / file' },
  template: { label: 'Send template' },
  question: { label: 'Ask a question', waits: true },
  condition: { label: 'Condition' },
  wait: { label: 'Wait' },
  tag: { label: 'Tag the contact' },
  team: { label: 'Hand to team', end: true },
  ai: { label: 'Hand to AI', end: true },
  end: { label: 'End', end: true },
};

const LIMITS = { text: 4096, interactive: 1024, header: 60, footer: 60, button: 20, buttons: 3, rows: 10, rowTitle: 24, rowDescription: 72, listButton: 20, caption: 1024 };
const VAR_RE = /^[a-z][a-z0-9_]{0,30}$/;
const RESERVED_VARS = new Set(['name', 'first_name', 'phone']);
const CONDITION_FIELDS = ['var', 'reply', 'tag', 'time', 'name'];
const OPS = {
  var: ['equals', 'not_equals', 'contains', 'not_contains', 'is_set', 'is_empty', 'gt', 'lt'],
  reply: ['equals', 'not_equals', 'contains', 'not_contains'],
  name: ['is_set', 'is_empty'],
  tag: ['has', 'not_has'],
  time: ['between'],
};

/** Outgoing arrows of a step: [{ id, label, target }]. `id` is the canvas handle id. */
function outputs(node) {
  const c = node.config || {};
  switch (node.type) {
    case 'buttons': return (c.buttons || []).map((b, i) => ({ id: `button:${b.id}`, label: b.title || `Button ${i + 1}`, target: b.next || null }));
    case 'list': return (c.rows || []).map((r, i) => ({ id: `row:${r.id}`, label: r.title || `Row ${i + 1}`, target: r.next || null }));
    case 'condition': return [{ id: 'yes', label: 'Yes', target: c.yes || null }, { id: 'no', label: 'No', target: c.no || null }];
    default: return TYPES[node.type]?.end ? [] : [{ id: 'next', label: null, target: c.next || null }];
  }
}

/** The config change that points one output of `node` at `target` (null clears it). */
function connect(node, handle, target) {
  const c = node.config || {};
  const t = target || null;
  if (handle === 'next') return { ...c, next: t };
  if (handle === 'yes' || handle === 'no') return { ...c, [handle]: t };
  const [kind, id] = String(handle).split(':');
  if (kind === 'button') return { ...c, buttons: (c.buttons || []).map((b) => (b.id === id ? { ...b, next: t } : b)) };
  if (kind === 'row') return { ...c, rows: (c.rows || []).map((r) => (r.id === id ? { ...r, next: t } : r)) };
  return c;
}

/** Fills {{name}}, {{first_name}}, {{phone}} and saved answers ({{event_date}}…); unknown ones become empty. */
function fill(text, vars = {}) {
  return String(text ?? '').replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/gi, (_, k) => {
    const v = vars[k.toLowerCase()];
    return v == null ? '' : String(v);
  });
}

const blank = (s) => !String(s ?? '').trim();

/**
 * Problems with a flow. severity "error" blocks switching it on; "warning" is advice.
 * @param {object} flow { trigger_type, trigger_config, graph, settings }
 * @param {object} [ctx] { templates: Map(name -> status), galleryIds: Set }
 * @returns {{severity:'error'|'warning', node?:string, message:string}[]}
 */
function validate(flow, ctx = {}) {
  const issues = [];
  const err = (message, node) => issues.push({ severity: 'error', message, ...(node ? { node } : {}) });
  const warn = (message, node) => issues.push({ severity: 'warning', message, ...(node ? { node } : {}) });
  const nodes = flow.graph?.nodes || [];
  const byKey = new Map();
  for (const n of nodes) {
    if (!n.key || byKey.has(n.key)) err(`Two steps share the id "${n.key}"`, n.key);
    byKey.set(n.key, n);
    if (!TYPES[n.type]) err(`Unknown step type "${n.type}"`, n.key);
  }

  // Trigger
  const tc = flow.trigger_config || {};
  if (flow.trigger_type === 'keyword' && !(tc.keywords || []).some((k) => !blank(k))) err('Add at least one keyword that starts this flow');
  if (flow.trigger_type === 'template_button' && !(tc.buttons || []).some((k) => !blank(k))) err('Add the template button text that starts this flow');

  const starts = nodes.filter((n) => n.type === 'start');
  if (!starts.length) err('The flow needs a Start step');
  if (starts.length > 1) err('Only one Start step is allowed', starts[1].key);

  const label = (n) => TYPES[n.type]?.label || n.type;
  for (const n of nodes) {
    const c = n.config || {};
    const L = label(n);
    switch (n.type) {
      case 'message':
        if (blank(c.text)) err(`${L}: write the message`, n.key);
        else if (c.text.length > LIMITS.text) err(`${L}: max ${LIMITS.text} characters`, n.key);
        break;
      case 'buttons': {
        if (blank(c.text)) err(`${L}: write the message above the buttons`, n.key);
        else if (c.text.length > LIMITS.interactive) err(`${L}: message max ${LIMITS.interactive} characters`, n.key);
        if ((c.header || '').length > LIMITS.header) err(`${L}: heading max ${LIMITS.header} characters`, n.key);
        if ((c.footer || '').length > LIMITS.footer) err(`${L}: footer max ${LIMITS.footer} characters`, n.key);
        const bs = c.buttons || [];
        if (bs.length < 1 || bs.length > LIMITS.buttons) err(`${L}: use 1 to 3 buttons`, n.key);
        const seen = new Set();
        for (const b of bs) {
          if (blank(b.title)) err(`${L}: every button needs a label`, n.key);
          else if (b.title.length > LIMITS.button) err(`${L}: "${b.title}" is longer than ${LIMITS.button} characters`, n.key);
          const t = String(b.title || '').trim().toLowerCase();
          if (t && seen.has(t)) err(`${L}: two buttons are both "${b.title}"`, n.key);
          seen.add(t);
        }
        break;
      }
      case 'list': {
        if (blank(c.text)) err(`${L}: write the message above the menu`, n.key);
        else if (c.text.length > LIMITS.interactive) err(`${L}: message max ${LIMITS.interactive} characters`, n.key);
        if (blank(c.button)) err(`${L}: write the menu button label (e.g. "See options")`, n.key);
        else if (c.button.length > LIMITS.listButton) err(`${L}: menu button max ${LIMITS.listButton} characters`, n.key);
        const rows = c.rows || [];
        if (rows.length < 1 || rows.length > LIMITS.rows) err(`${L}: use 1 to 10 options`, n.key);
        const seen = new Set();
        for (const r of rows) {
          if (blank(r.title)) err(`${L}: every option needs a title`, n.key);
          else if (r.title.length > LIMITS.rowTitle) err(`${L}: "${r.title}" is longer than ${LIMITS.rowTitle} characters`, n.key);
          if ((r.description || '').length > LIMITS.rowDescription) err(`${L}: option descriptions max ${LIMITS.rowDescription} characters`, n.key);
          const t = String(r.title || '').trim().toLowerCase();
          if (t && seen.has(t)) err(`${L}: two options are both "${r.title}"`, n.key);
          seen.add(t);
        }
        break;
      }
      case 'media':
        if (!['image', 'video', 'document'].includes(c.media_type)) err(`${L}: choose photo, video or document`, n.key);
        if (c.gallery_item_id) {
          if (ctx.galleryIds && !ctx.galleryIds.has(c.gallery_item_id)) err(`${L}: the chosen gallery photo no longer exists`, n.key);
        } else if (!/^https:\/\/\S+$/.test(c.url || '')) err(`${L}: pick a gallery photo or paste a public https link`, n.key);
        if ((c.caption || '').length > LIMITS.caption) err(`${L}: caption max ${LIMITS.caption} characters`, n.key);
        break;
      case 'template':
        if (blank(c.template)) err(`${L}: choose a template`, n.key);
        else if (ctx.templates) {
          const st = ctx.templates.get(c.template);
          if (!st) err(`${L}: template "${c.template}" no longer exists`, n.key);
          else if (st !== 'approved') warn(`${L}: "${c.template}" is not approved by Meta yet; this step is skipped until it is`, n.key);
        }
        break;
      case 'question':
        if (blank(c.text)) err(`${L}: write the question`, n.key);
        else if (c.text.length > LIMITS.text) err(`${L}: max ${LIMITS.text} characters`, n.key);
        if (!VAR_RE.test(c.save_as || '')) err(`${L}: name the answer (small letters, numbers and _ , e.g. event_date)`, n.key);
        else if (RESERVED_VARS.has(c.save_as)) err(`${L}: "${c.save_as}" is reserved; use another name`, n.key);
        if (!['text', 'number', 'photo', 'location'].includes(c.expect || 'text')) err(`${L}: unknown answer type`, n.key);
        break;
      case 'condition': {
        const rules = c.rules || [];
        if (!rules.length) err(`${L}: add at least one rule`, n.key);
        for (const r of rules) {
          if (!CONDITION_FIELDS.includes(r.field)) { err(`${L}: unknown rule`, n.key); continue; }
          if (!OPS[r.field].includes(r.op)) err(`${L}: choose how to compare`, n.key);
          if (r.field === 'var' && !VAR_RE.test(r.var || '')) err(`${L}: choose which saved answer to check`, n.key);
          if (r.field === 'tag' && blank(r.value)) err(`${L}: choose the tag`, n.key);
          if (r.field === 'time' && !/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(r.value || '')) err(`${L}: time must look like 10:00-20:00`, n.key);
          if (['equals', 'not_equals', 'contains', 'not_contains', 'gt', 'lt'].includes(r.op) && blank(r.value)) err(`${L}: fill in the value to compare with`, n.key);
          if (['gt', 'lt'].includes(r.op) && !Number.isFinite(Number(r.value))) err(`${L}: "greater/less than" needs a number`, n.key);
        }
        break;
      }
      case 'wait': {
        const mins = waitMinutes(c);
        if (!(mins >= 1)) err(`${L}: wait at least 1 minute`, n.key);
        else if (mins > 30 * 24 * 60) err(`${L}: wait at most 30 days`, n.key);
        else if (mins >= 24 * 60) {
          const after = c.next && byKey.get(c.next);
          if (after && !['template', 'wait', 'tag', 'condition', 'ai', 'team', 'end'].includes(after.type)) {
            warn(`${L}: after a day or more the 24-hour WhatsApp window may be closed; send a template next`, n.key);
          }
        }
        break;
      }
      case 'tag':
        if (!['add', 'remove'].includes(c.action || 'add')) err(`${L}: choose add or remove`, n.key);
        if (blank(c.tag)) err(`${L}: choose the tag`, n.key);
        else if (c.tag.length > 40) err(`${L}: tag name max 40 characters`, n.key);
        break;
      case 'team':
        if ((c.text || '').length > LIMITS.text) err(`${L}: message max ${LIMITS.text} characters`, n.key);
        break;
      case 'end':
        if ((c.text || '').length > LIMITS.text) err(`${L}: message max ${LIMITS.text} characters`, n.key);
        break;
      default:
    }
    for (const o of outputs(n)) {
      if (o.target && !byKey.has(o.target)) err(`${L}: an arrow points to a step that was deleted`, n.key);
      if (o.target === n.key && !TYPES[n.type]?.waits) err(`${L}: a step can't point to itself`, n.key);
    }
    const outs = outputs(n);
    if (n.type === 'start' && !outs[0].target) err('Connect the Start step to the first step');
    else if (n.type !== 'start' && outs.length && outs.every((o) => !o.target) && !['buttons', 'list'].includes(n.type)) {
      warn(`${label(n)}: nothing comes after this step, so the flow ends here`, n.key);
    } else if (['buttons', 'list'].includes(n.type) && outs.some((o) => !o.target)) {
      warn(`${label(n)}: ${outs.filter((o) => !o.target).map((o) => `"${o.label}"`).join(', ')} not connected; choosing it ends the flow`, n.key);
    }
  }

  // Reachability from Start
  if (starts.length === 1) {
    const seen = new Set();
    const stack = [starts[0].key];
    while (stack.length) {
      const k = stack.pop();
      if (seen.has(k) || !byKey.has(k)) continue;
      seen.add(k);
      for (const o of outputs(byKey.get(k))) if (o.target) stack.push(o.target);
    }
    for (const n of nodes) if (!seen.has(n.key)) warn(`${label(n)}: not connected to the flow, so it never runs`, n.key);
  }

  // Loops that never stop to wait for the customer would send messages forever.
  const auto = (n) => !TYPES[n.type]?.waits && n.type !== 'wait';
  const state = new Map();
  const loopsAt = new Set();
  const visit = (k) => {
    state.set(k, 1);
    const n = byKey.get(k);
    for (const o of outputs(n)) {
      const t = o.target && byKey.get(o.target);
      if (!t || !auto(t)) continue;
      if (state.get(t.key) === 1) loopsAt.add(t.key);
      else if (!state.has(t.key)) visit(t.key);
    }
    state.set(k, 2);
  };
  for (const n of nodes) if (auto(n) && !state.has(n.key)) visit(n.key);
  for (const k of loopsAt) err(`${label(byKey.get(k))}: these steps loop forever without waiting for the customer`, k);

  const s = flow.settings || {};
  if (s.repeat != null && !(Number.isInteger(s.repeat) && s.repeat >= 0 && s.repeat <= 3)) err('Repeat the question 0 to 3 times');
  if (s.timeout_hours != null && !(s.timeout_hours >= 1 && s.timeout_hours <= 168)) err('Stop waiting for an answer after 1 to 168 hours');
  return issues;
}

function waitMinutes(c) {
  const mult = { minutes: 1, hours: 60, days: 24 * 60 }[c.unit || 'minutes'];
  return Number(c.amount) * (mult || NaN);
}

const DEFAULT_SETTINGS = { repeat: 1, on_no_match: 'ai', timeout_hours: 24 };
const settingsOf = (flow) => ({ ...DEFAULT_SETTINGS, ...(flow.settings || {}) });

/** Ready-made flows to start from. */
const STARTERS = {
  blank: {
    name: 'New flow', trigger_type: 'manual', trigger_config: {},
    graph: { nodes: [{ key: 'start', type: 'start', x: 0, y: 0, config: { next: null } }] },
  },
  welcome_menu: {
    name: 'Welcome menu',
    description: 'Customer types "menu": choose the occasion, share date and area, then the AI continues with designs and prices.',
    trigger_type: 'keyword', trigger_config: { keywords: ['menu'], match: 'exact' },
    graph: {
      nodes: [
        { key: 'start', type: 'start', x: 0, y: 160, config: { next: 'menu' } },
        { key: 'menu', type: 'buttons', x: 300, y: 120, config: {
          text: 'Hello {{first_name}} 🎈 Welcome to BalloonsBuzz! What are you celebrating?',
          buttons: [{ id: 'b1', title: 'Birthday', next: 'date' }, { id: 'b2', title: 'Other occasion', next: 'occasion' }, { id: 'b3', title: 'Talk to the team', next: 'team' }],
        } },
        { key: 'occasion', type: 'question', x: 640, y: 160, config: { text: 'Lovely! Which occasion is it? (anniversary, baby shower, welcome…)', save_as: 'occasion', expect: 'text', next: 'date' } },
        { key: 'date', type: 'question', x: 960, y: 40, config: { text: 'When is the event? Please share the date.', save_as: 'event_date', expect: 'text', next: 'area' } },
        { key: 'area', type: 'question', x: 1280, y: 40, config: { text: 'And which area is the venue in?', save_as: 'area', expect: 'text', next: 'ai' } },
        { key: 'ai', type: 'ai', x: 1600, y: 40, config: { reply_now: true } },
        { key: 'team', type: 'team', x: 640, y: 380, config: { text: 'Sure, our team will reply to you here shortly 🙏', reason: 'Customer chose "Talk to the team" in the welcome menu' } },
      ],
    },
  },
};

module.exports = { TYPES, LIMITS, OPS, CONDITION_FIELDS, VAR_RE, outputs, connect, fill, validate, waitMinutes, DEFAULT_SETTINGS, settingsOf, STARTERS };
