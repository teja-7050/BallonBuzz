// Runs flows in chats. A run walks the graph step by step, sending messages, and stops to wait
// for the customer at Buttons / List / Question steps (status "active") or at a Wait step
// (status "waiting", woken by a flow_resume job). While a run is "active" the flow answers the
// customer instead of the AI. Everything for one chat happens under a per-chat lock.
const { query, withTx } = require('../db/pool');
const logger = require('../lib/logger');
const { conflict, notFound, badRequest } = require('../lib/errors');
const { enqueue } = require('../queue/jobs');
const bus = require('../realtime/bus');
const graph = require('./graph');

const LIVE = ['active', 'waiting'];
const MAX_STEPS = 50;

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

async function lockChat(c, conversationId) {
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flow:${conversationId}`]);
}

async function event(c, run, type, node, detail = {}) {
  await c.query(`INSERT INTO flow_run_events (tenant_id, run_id, type, node, detail) VALUES ($1,$2,$3,$4,$5)`,
    [run.tenant_id, run.id, type, node || null, JSON.stringify(detail)]);
}

async function loadFlow(c, id) {
  const { rows: [f] } = await c.query(`SELECT * FROM flows WHERE id = $1`, [id]);
  return f || null;
}

const nodeMap = (flow) => new Map((flow.graph?.nodes || []).map((n) => [n.key, n]));

async function varsFor(c, run) {
  const { rows: [ct] } = await c.query(`SELECT name, phone FROM contacts WHERE id = $1`, [run.contact_id]);
  const name = ct?.name || '';
  return { ...run.vars, name: name || 'there', first_name: name ? name.split(/\s+/)[0] : 'there', phone: ct?.phone ? `+${ct.phone}` : '' };
}

async function saveRun(c, run, patch) {
  Object.assign(run, patch);
  await c.query(
    `UPDATE flow_runs SET status = $2, current_node = $3, vars = $4, repeats = $5, wake_at = $6, last_step_at = now() WHERE id = $1`,
    [run.id, run.status, run.current_node, JSON.stringify(run.vars || {}), run.repeats || 0, run.wake_at || null]);
}

async function finish(c, run, status, reason) {
  await c.query(`UPDATE flow_runs SET status = $2, end_reason = $3, ended_at = now(), wake_at = NULL, vars = $4 WHERE id = $1`,
    [run.id, status, reason || null, JSON.stringify(run.vars || {})]);
  run.status = status;
  await event(c, run, status, run.current_node, reason ? { reason } : {});
  await bus.publish({ tenantId: run.tenant_id, type: 'conversation.updated', conversation_id: run.conversation_id }, c);
}

// ── Sending ─────────────────────────────────────────────────────────────

async function send(c, run, node, type, content, extra = {}) {
  const { enqueueMessage } = require('../whatsapp/outbound.service');
  const msg = await enqueueMessage({
    tenantId: run.tenant_id, conversationId: run.conversation_id, type, content, senderType: 'bot',
    galleryItemId: extra.galleryItemId, extra: { flow: { flow_id: run.flow_id, run_id: run.id, node: node.key } },
  }, c);
  await event(c, run, 'sent', node.key, { type, message_id: msg.id });
  return msg;
}

const choiceId = (node, id) => `f:${node.key}:${id}`;

/** Sends the prompt of a step that waits for the customer (Buttons, List, Question). */
async function sendPrompt(c, run, node, vars, prefix) {
  const cfg = node.config || {};
  const text = graph.fill(cfg.text, vars);
  if (node.type === 'buttons') {
    const full = prefix ? `${prefix}\n\n${text}` : text;
    return send(c, run, node, 'buttons', {
      text: full.slice(0, graph.LIMITS.interactive),
      ...(cfg.header ? { header: graph.fill(cfg.header, vars) } : {}), ...(cfg.footer ? { footer: cfg.footer } : {}),
      buttons: (cfg.buttons || []).map((b) => ({ id: choiceId(node, b.id), title: b.title })),
    });
  }
  if (node.type === 'list') {
    const full = prefix ? `${prefix}\n\n${text}` : text;
    return send(c, run, node, 'list', {
      text: full.slice(0, graph.LIMITS.interactive), button: cfg.button,
      sections: [{ title: (cfg.section || 'Options').slice(0, 24), rows: (cfg.rows || []).map((r) => ({ id: choiceId(node, r.id), title: r.title, ...(r.description ? { description: r.description } : {}) })) }],
    });
  }
  if (node.type === 'question' && cfg.expect === 'location') {
    return send(c, run, node, 'location_request', { text: (prefix ? `${prefix}\n\n${text}` : text).slice(0, graph.LIMITS.interactive) });
  }
  return send(c, run, node, 'text', { text: prefix ? `${prefix}\n\n${text}` : text });
}

async function sendTemplate(c, run, node) {
  const render = require('../templates/render');
  const { rows: [x] } = await c.query(
    `SELECT cv.whatsapp_account_id, ct.name, ct.phone,
            (SELECT row_to_json(l) FROM (SELECT l.event_date, o.name AS occasion FROM leads l LEFT JOIN occasions o ON o.id = l.occasion_id
                                          WHERE l.conversation_id = cv.id ORDER BY l.created_at DESC LIMIT 1) l) AS lead
       FROM conversations cv JOIN contacts ct ON ct.id = cv.contact_id WHERE cv.id = $1`, [run.conversation_id]);
  const { rows: [tpl] } = await c.query(
    `SELECT * FROM templates WHERE tenant_id = $1 AND name = $2 AND status = 'approved' AND ($3::uuid IS NULL OR whatsapp_account_id = $3)
      ORDER BY updated_at DESC LIMIT 1`, [run.tenant_id, node.config.template, x.whatsapp_account_id]);
  if (!tpl) { await event(c, run, 'skipped', node.key, { reason: `Template "${node.config.template}" is not approved` }); return; }
  const { rows: [biz] } = await c.query(`SELECT business_name, upi_vpa FROM business_settings WHERE tenant_id = $1`, [run.tenant_id]);
  const vals = render.values({ contact: { name: x.name, phone: x.phone }, business: biz || {}, lead: x.lead || null });
  const { content, missing } = render.buildContent(tpl, vals);
  if (missing.length) { await event(c, run, 'skipped', node.key, { reason: `Template fields not filled: ${missing.join(', ')}` }); return; }
  await send(c, run, node, 'template', { ...content, preview_text: render.preview(tpl, vals) });
}

async function sendMedia(c, run, node, vars) {
  const cfg = node.config || {};
  let link = cfg.url;
  if (cfg.gallery_item_id) {
    const { rows: [g] } = await c.query(
      `SELECT a.public_url FROM gallery_items i JOIN gallery_assets a ON a.id = i.asset_id WHERE i.id = $1 AND i.tenant_id = $2`, [cfg.gallery_item_id, run.tenant_id]);
    if (!g) { await event(c, run, 'skipped', node.key, { reason: 'The gallery photo was removed' }); return; }
    link = g.public_url;
  }
  const content = { link, ...(cfg.caption ? { caption: graph.fill(cfg.caption, vars) } : {}), ...(cfg.media_type === 'document' && cfg.filename ? { filename: cfg.filename } : {}) };
  await send(c, run, node, cfg.media_type, content, { galleryItemId: cfg.gallery_item_id || undefined });
}

async function tagContact(c, run, node) {
  const cfg = node.config || {};
  const name = String(cfg.tag).trim();
  if (cfg.action === 'remove') {
    await c.query(
      `DELETE FROM contact_tags ct USING tags t WHERE ct.tag_id = t.id AND ct.contact_id = $1 AND t.tenant_id = $2 AND lower(t.name) = lower($3)`,
      [run.contact_id, run.tenant_id, name]);
  } else {
    const { rows: [t] } = await c.query(
      `INSERT INTO tags (tenant_id, name) VALUES ($1,$2) ON CONFLICT (tenant_id, lower(name)) DO UPDATE SET name = tags.name RETURNING id`, [run.tenant_id, name]);
    await c.query(`INSERT INTO contact_tags (contact_id, tag_id, tenant_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [run.contact_id, t.id, run.tenant_id]);
  }
  await event(c, run, 'tag', node.key, { action: cfg.action || 'add', tag: name });
}

// ── Conditions ──────────────────────────────────────────────────────────

function istMinutes(now = new Date()) {
  const d = new Date(now.getTime() + 330 * 60_000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

async function checkRule(c, run, r, vars) {
  const cmp = (val) => {
    const a = norm(val);
    const b = norm(r.value);
    switch (r.op) {
      case 'equals': return a === b;
      case 'not_equals': return a !== b;
      case 'contains': return !!b && a.includes(b);
      case 'not_contains': return !b || !a.includes(b);
      case 'is_set': return a.length > 0;
      case 'is_empty': return a.length === 0;
      case 'gt': case 'lt': {
        const n = Number(String(val ?? '').replace(/[^\d.-]/g, ''));
        if (!Number.isFinite(n) || String(val ?? '').trim() === '') return false;
        return r.op === 'gt' ? n > Number(r.value) : n < Number(r.value);
      }
      default: return false;
    }
  };
  switch (r.field) {
    case 'var': return cmp(run.vars?.[r.var]);
    case 'reply': return cmp(run.vars?._reply);
    case 'name': {
      const { rows: [ct] } = await c.query(`SELECT name FROM contacts WHERE id = $1`, [run.contact_id]);
      return cmp(ct?.name);
    }
    case 'tag': {
      const { rows } = await c.query(
        `SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = $1 AND lower(t.name) = lower($2)`, [run.contact_id, String(r.value).trim()]);
      return r.op === 'has' ? rows.length > 0 : rows.length === 0;
    }
    case 'time': {
      const [from, to] = r.value.split('-').map((t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; });
      const now = istMinutes();
      return from <= to ? now >= from && now < to : now >= from || now < to;
    }
    default: return false;
  }
}

async function conditionHolds(c, run, cfg, vars) {
  const results = [];
  for (const r of cfg.rules || []) results.push(await checkRule(c, run, r, vars));
  return cfg.match === 'any' ? results.some(Boolean) : results.length > 0 && results.every(Boolean);
}

// ── Walking the graph ───────────────────────────────────────────────────

/**
 * Runs steps from `key` until the flow waits or ends.
 * @returns {{ status, aiNow?: boolean, error?: Error }}
 */
async function advance(c, run, flow, key) {
  const nodes = nodeMap(flow);
  for (let i = 0; i < MAX_STEPS; i += 1) {
    if (!key) { await finish(c, run, 'completed', 'Reached the last step'); return { status: run.status }; }
    const node = nodes.get(key);
    if (!node) { await finish(c, run, 'failed', `Step "${key}" is missing`); return { status: run.status }; }
    run.current_node = node.key;
    await event(c, run, 'step', node.key, { type: node.type });
    const cfg = node.config || {};
    const vars = await varsFor(c, run);
    try {
      switch (node.type) {
        case 'start': key = cfg.next; break;
        case 'message': await send(c, run, node, 'text', { text: graph.fill(cfg.text, vars) }); key = cfg.next; break;
        case 'media': await sendMedia(c, run, node, vars); key = cfg.next; break;
        case 'template': await sendTemplate(c, run, node); key = cfg.next; break;
        case 'tag': await tagContact(c, run, node); key = cfg.next; break;
        case 'condition': {
          const yes = await conditionHolds(c, run, cfg, vars);
          await event(c, run, 'branch', node.key, { result: yes ? 'yes' : 'no' });
          key = yes ? cfg.yes : cfg.no;
          break;
        }
        case 'buttons': case 'list': case 'question':
          await sendPrompt(c, run, node, vars);
          await saveRun(c, run, { status: 'active', current_node: node.key, repeats: 0, wake_at: null });
          return { status: 'active' };
        case 'wait': {
          if (run.is_sandbox) { await event(c, run, 'wait', node.key, { skipped: 'test chat' }); key = cfg.next; break; }
          const wakeAt = new Date(Date.now() + graph.waitMinutes(cfg) * 60_000);
          await saveRun(c, run, { status: 'waiting', current_node: node.key, wake_at: wakeAt });
          await enqueue({ tenantId: run.tenant_id, name: 'flow_resume', payload: { run_id: run.id, node: node.key }, runAt: wakeAt,
            uniqueKey: `flow_resume:${run.id}:${node.key}:${wakeAt.getTime()}`, maxAttempts: 3 }, c);
          await event(c, run, 'wait', node.key, { until: wakeAt.toISOString() });
          return { status: 'waiting' };
        }
        case 'team': {
          if (cfg.text) await send(c, run, node, 'text', { text: graph.fill(cfg.text, vars) });
          const { switchMode } = require('../conversations/handover.service');
          await switchMode(c, { tenantId: run.tenant_id, conversationId: run.conversation_id, to: 'human', trigger: 'system',
            reason: cfg.reason || 'A flow handed the chat to the team', metadata: { via: 'flow', flow_id: run.flow_id } });
          await finish(c, run, 'handed_to_team', cfg.reason || 'Handed to the team');
          return { status: run.status };
        }
        case 'ai':
          await finish(c, run, 'handed_to_ai', 'Handed to the AI');
          return { status: run.status, aiNow: cfg.reply_now !== false };
        case 'end':
          if (cfg.text) await send(c, run, node, 'text', { text: graph.fill(cfg.text, vars) });
          await finish(c, run, 'completed', 'Reached an End step');
          return { status: run.status };
        default:
          await finish(c, run, 'failed', `Unknown step type "${node.type}"`);
          return { status: run.status };
      }
    } catch (err) {
      if (!err.status) throw err;   // database / programming error: roll back
      // A message WhatsApp would refuse (24-hour window closed, bad content): stop here.
      await finish(c, run, 'failed', `${graph.TYPES[node.type]?.label || node.type}: ${err.message}`);
      return { status: run.status, error: err };
    }
  }
  await finish(c, run, 'failed', 'Too many steps in a row without waiting for the customer');
  return { status: run.status };
}

async function startRun(c, flow, { conversationId, contactId, startedBy = 'trigger', userId = null }) {
  const { rows: [cv] } = await c.query(`SELECT is_sandbox FROM conversations WHERE id = $1`, [conversationId]);
  const start = (flow.graph?.nodes || []).find((n) => n.type === 'start');
  if (!start) throw badRequest('This flow has no Start step');
  const { rows: [run] } = await c.query(
    `INSERT INTO flow_runs (tenant_id, flow_id, conversation_id, contact_id, status, current_node, started_by, started_by_user, is_sandbox)
     VALUES ($1,$2,$3,$4,'active',$5,$6,$7,$8) RETURNING *`,
    [flow.tenant_id, flow.id, conversationId, contactId, start.key, startedBy, userId, !!cv?.is_sandbox]);
  await event(c, run, 'started', start.key, { by: startedBy, version: flow.version });
  const r = await advance(c, run, flow, start.key);
  await bus.publish({ tenantId: flow.tenant_id, type: 'conversation.updated', conversation_id: conversationId }, c);
  return { run, ...r };
}

// ── Customer replies ────────────────────────────────────────────────────

/** The option a reply picks: a tapped id (this step or another menu of the same flow), the option's text, or its number. */
function matchChoice(flow, node, msg) {
  const nodes = flow.graph?.nodes || [];
  const id = msg.payload?.id;
  if (id && String(id).startsWith('f:')) {
    const [, key, cid] = String(id).split(':');
    const owner = nodes.find((n) => n.key === key && ['buttons', 'list'].includes(n.type));
    const opts = owner ? (owner.type === 'buttons' ? owner.config?.buttons : owner.config?.rows) || [] : [];
    const hit = opts.find((o) => o.id === cid);
    if (hit) return { option: hit, node: owner };
  }
  const opts = (node.type === 'buttons' ? node.config?.buttons : node.config?.rows) || [];
  const text = norm(msg.text);
  if (!text) return null;
  const byTitle = opts.find((o) => norm(o.title) === text);
  if (byTitle) return { option: byTitle, node };
  const num = /^\d{1,2}$/.test(text) ? Number(text) : NaN;
  if (num >= 1 && num <= opts.length) return { option: opts[num - 1], node };
  return null;
}

function parseAnswer(expect, msg) {
  switch (expect || 'text') {
    case 'number': {
      const m = String(msg.text || '').replace(/,/g, '').match(/-?\d+(\.\d+)?/);
      return m ? m[0] : null;
    }
    case 'photo': return msg.type === 'image' ? (msg.text || 'Photo received') : null;
    case 'location': {
      if (msg.type !== 'location') return null;
      const p = msg.payload || {};
      return msg.text || p.address || p.name || (p.latitude != null ? `${p.latitude},${p.longitude}` : 'Location received');
    }
    default: {
      const t = String(msg.text || '').trim();
      return t ? t.slice(0, 500) : null;
    }
  }
}

const RETRY = {
  buttons: 'Please tap one of the options below 👇',
  list: 'Please choose one of the options from the menu 👇',
  question: { text: 'Sorry, I didn\'t catch that.', number: 'Please reply with a number.', photo: 'Please send a photo.', location: 'Please share the location using the button below 📍' },
};

async function onReply(c, run, flow, msg) {
  const node = nodeMap(flow).get(run.current_node);
  if (!node) { await finish(c, run, 'failed', 'The step it was waiting on was deleted'); return { consumed: false }; }
  run.vars = { ...(run.vars || {}), _reply: msg.text || '' };
  await event(c, run, 'reply', node.key, { type: msg.type, length: String(msg.text || '').length });
  const cfg = node.config || {};

  let next;
  let matched = false;
  if (node.type === 'buttons' || node.type === 'list') {
    const hit = matchChoice(flow, node, msg);
    if (hit) {
      matched = true;
      next = hit.option.next || null;
      if (hit.node.config?.save_as) run.vars[hit.node.config.save_as] = hit.option.title;
      await event(c, run, 'chose', hit.node.key, { option: hit.option.title });
    }
  } else if (node.type === 'question') {
    const val = parseAnswer(cfg.expect, msg);
    if (val != null) {
      matched = true;
      next = cfg.next || null;
      run.vars[cfg.save_as] = val;
      if (cfg.save_to_name && (cfg.expect || 'text') === 'text') {
        await c.query(`UPDATE contacts SET name = $2 WHERE id = $1`, [run.contact_id, val.slice(0, 100)]);
      }
      await event(c, run, 'saved', node.key, { as: cfg.save_as });
    }
  }
  if (matched) {
    await saveRun(c, run, { repeats: 0 });
    return { consumed: true, ...(await advance(c, run, flow, next)) };
  }

  const s = graph.settingsOf(flow);
  if ((run.repeats || 0) < s.repeat) {
    await saveRun(c, run, { repeats: (run.repeats || 0) + 1 });
    await event(c, run, 'repeated', node.key, {});
    const prefix = cfg.retry_text || (node.type === 'question' ? RETRY.question[cfg.expect || 'text'] : RETRY[node.type]);
    try {
      await sendPrompt(c, run, node, await varsFor(c, run), prefix);
    } catch (err) {
      if (!err.status) throw err;
      await finish(c, run, 'failed', err.message);
      return { consumed: false };
    }
    return { consumed: true, status: 'active' };
  }
  if (s.on_no_match === 'team') {
    const { switchMode } = require('../conversations/handover.service');
    await switchMode(c, { tenantId: run.tenant_id, conversationId: run.conversation_id, to: 'human', trigger: 'system',
      reason: `Flow "${flow.name}": the customer's answer didn't fit`, metadata: { via: 'flow', flow_id: flow.id } });
    await finish(c, run, 'handed_to_team', 'The customer answered something else');
    return { consumed: true };
  }
  await finish(c, run, 'handed_to_ai', 'The customer answered something else; the AI replies');
  return { consumed: false };
}

// ── Triggers ────────────────────────────────────────────────────────────

async function findTrigger(c, tenantId, contactId, msg) {
  const { rows: flows } = await c.query(
    `SELECT * FROM flows WHERE tenant_id = $1 AND status = 'active' AND trigger_type <> 'manual'
      ORDER BY CASE trigger_type WHEN 'template_button' THEN 0 WHEN 'keyword' THEN 1 ELSE 2 END, activated_at NULLS LAST, created_at`, [tenantId]);
  if (!flows.length) return null;
  const text = norm(msg.text);
  let first = null;
  for (const f of flows) {
    const tc = f.trigger_config || {};
    let hit = false;
    if (f.trigger_type === 'keyword' && text) {
      hit = (tc.keywords || []).some((k) => {
        const kw = norm(k);
        if (!kw) return false;
        return tc.match === 'contains' ? ` ${text} `.includes(` ${kw} `) : text === kw;
      });
    } else if (f.trigger_type === 'template_button' && msg.type === 'button' && text) {
      hit = (tc.buttons || []).some((b) => norm(b) === text);
    } else if (f.trigger_type === 'first_message') {
      if (first === null) {
        const { rows: [{ n }] } = await c.query(
          `SELECT count(*)::int AS n FROM messages WHERE contact_id = $1 AND direction = 'inbound'`, [contactId]);
        first = n <= 1;
      }
      hit = first;
    }
    if (!hit) continue;
    if (tc.once_per_contact) {
      const { rows } = await c.query(`SELECT 1 FROM flow_runs WHERE flow_id = $1 AND contact_id = $2 LIMIT 1`, [f.id, contactId]);
      if (rows.length) continue;
    }
    return f;
  }
  return null;
}

/**
 * A customer message. Continues the chat's flow, or starts one when a trigger matches.
 * @param {object} p { tenantId, conversationId, contactId, type, text, payload }
 * @returns {Promise<{ consumed: boolean, aiNow?: boolean }>} consumed = the flow handled it (no AI reply),
 *   aiNow = the flow just handed over to the AI, which should answer now
 */
async function handleInbound(p) {
  const { rows: [has] } = await query(
    `SELECT EXISTS (SELECT 1 FROM flow_runs WHERE conversation_id = $1 AND status = 'active') AS run,
            EXISTS (SELECT 1 FROM flows WHERE tenant_id = $2 AND status = 'active' AND trigger_type <> 'manual') AS triggers`,
    [p.conversationId, p.tenantId]);
  if (!has.run && !has.triggers) return { consumed: false };
  return withTx(async (c) => {
    await lockChat(c, p.conversationId);
    const { rows: [cv] } = await c.query(`SELECT handling_mode FROM conversations WHERE id = $1`, [p.conversationId]);
    const { rows: [run] } = await c.query(
      `SELECT * FROM flow_runs WHERE conversation_id = $1 AND status = 'active' FOR UPDATE`, [p.conversationId]);
    const msg = { type: p.type, text: p.text, payload: p.payload || {} };
    if (run) {
      if (cv.handling_mode !== 'bot') { await finish(c, run, 'stopped', 'A team member has the chat'); return { consumed: false }; }
      const flow = await loadFlow(c, run.flow_id);
      const s = graph.settingsOf(flow);
      const { rows: [{ stale }] } = await c.query(`SELECT $1::timestamptz < now() - make_interval(hours => $2) AS stale`, [run.last_step_at, s.timeout_hours]);
      if (!stale) {
        const r = await onReply(c, run, flow, msg);
        return { consumed: r.consumed && !r.error, aiNow: !!r.aiNow };
      }
      await finish(c, run, 'timed_out', `No answer within ${s.timeout_hours} hours`);
    }
    if (cv.handling_mode !== 'bot') return { consumed: false };
    // Don't start over a Wait step that is still running.
    const { rows: waiting } = await c.query(`SELECT 1 FROM flow_runs WHERE conversation_id = $1 AND status = 'waiting'`, [p.conversationId]);
    if (waiting.length) return { consumed: false };
    const flow = await findTrigger(c, p.tenantId, p.contactId, msg);
    if (!flow) return { consumed: false };
    const r = await startRun(c, flow, { conversationId: p.conversationId, contactId: p.contactId, startedBy: 'trigger' });
    return { consumed: !r.error, aiNow: !!r.aiNow };
  });
}

/** After a flow hands over to the AI outside a customer message (team start, Wait step): let the AI answer. */
async function aiAfterHandover(tenantId, conversationId, isSandbox, user) {
  if (isSandbox) {
    if (!user) return;
    const { runTurn } = require('../agent/runtime');
    const { rows: [m] } = await query(`SELECT id FROM messages WHERE conversation_id = $1 AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1`, [conversationId]);
    if (m) await runTurn({ tenantId, conversationId, triggerMessageId: m.id, sandbox: true }).catch((e) => logger.warn('test chat AI after flow failed', { error: e.message }));
    return;
  }
  const { rows: [m] } = await query(`SELECT id FROM messages WHERE conversation_id = $1 AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1`, [conversationId]);
  if (!m) return;
  const { scheduleAiReply } = require('../agent/jobs');
  await scheduleAiReply({ tenantId, conversationId, messageId: m.id });
}

/** Job: a Wait step is over; carry on. */
async function resumeJob({ run_id: runId, node }) {
  const out = await withTx(async (c) => {
    const { rows: [peek] } = await c.query(`SELECT conversation_id FROM flow_runs WHERE id = $1`, [runId]);
    if (!peek) return null;
    await lockChat(c, peek.conversation_id);
    const { rows: [run] } = await c.query(`SELECT * FROM flow_runs WHERE id = $1 FOR UPDATE`, [runId]);
    if (!run || run.status !== 'waiting' || run.current_node !== node) return null;
    const { rows: [cv] } = await c.query(`SELECT handling_mode FROM conversations WHERE id = $1`, [run.conversation_id]);
    if (cv.handling_mode !== 'bot') { await finish(c, run, 'stopped', 'A team member has the chat'); return null; }
    const flow = await loadFlow(c, run.flow_id);
    const n = nodeMap(flow).get(node);
    await saveRun(c, run, { status: 'active', wake_at: null });
    await event(c, run, 'resumed', node, {});
    const r = await advance(c, run, flow, n?.config?.next);
    return { run, r };
  });
  if (out?.r.aiNow) await aiAfterHandover(out.run.tenant_id, out.run.conversation_id, false);
}

/**
 * The team starts a flow in a chat (inbox), or tries one in the test chat. Any flow already
 * running there is stopped, and the chat goes back to the bot. If the first message can't be
 * sent (e.g. the 24-hour window is closed and it isn't a template), nothing happens.
 */
async function startManual({ tenantId, flowId, conversationId, user, test = false }) {
  const out = await withTx(async (c) => {
    await lockChat(c, conversationId);
    const flow = await loadFlow(c, flowId);
    if (!flow || flow.tenant_id !== tenantId) throw notFound('Flow not found');
    if (!test && flow.status !== 'active') throw conflict('Switch this flow on before starting it in a chat');
    const { rows: [cv] } = await c.query(`SELECT id, contact_id, handling_mode, is_sandbox FROM conversations WHERE id = $1 AND tenant_id = $2`, [conversationId, tenantId]);
    if (!cv) throw notFound('Conversation not found');
    const { rows: live } = await c.query(`SELECT * FROM flow_runs WHERE conversation_id = $1 AND status = ANY($2) FOR UPDATE`, [conversationId, LIVE]);
    for (const r of live) await finish(c, r, 'stopped', 'Another flow was started');
    if (cv.handling_mode !== 'bot') {
      const { switchMode } = require('../conversations/handover.service');
      await switchMode(c, { tenantId, conversationId, to: 'bot', trigger: 'agent_resume', actorUserId: user.id, reason: `Started flow "${flow.name}"` });
    }
    const r = await startRun(c, flow, { conversationId, contactId: cv.contact_id, startedBy: test ? 'test' : 'team', userId: user.id });
    if (r.error) throw conflict(r.error.message, { code: r.error.code || 'flow_send_failed' });
    return { r, isSandbox: cv.is_sandbox };
  });
  if (out.r.aiNow) await aiAfterHandover(tenantId, conversationId, out.isSandbox, user);
  return { run_id: out.r.run.id, status: out.r.status };
}

async function stopRun(tenantId, runId, reason = 'Stopped by the team') {
  return withTx(async (c) => {
    const { rows: [peek] } = await c.query(`SELECT conversation_id FROM flow_runs WHERE id = $1 AND tenant_id = $2`, [runId, tenantId]);
    if (!peek) throw notFound('Flow run not found');
    await lockChat(c, peek.conversation_id);
    const { rows: [run] } = await c.query(`SELECT * FROM flow_runs WHERE id = $1 FOR UPDATE`, [runId]);
    if (!LIVE.includes(run.status)) return { stopped: false };
    await finish(c, run, 'stopped', reason);
    return { stopped: true };
  });
}

/** Stops whatever flow is running in a chat (customer asked for a person, said STOP…). */
async function stopFor(conversationId, reason) {
  const { rows } = await query(`SELECT id, tenant_id FROM flow_runs WHERE conversation_id = $1 AND status = ANY($2)`, [conversationId, LIVE]);
  for (const r of rows) await stopRun(r.tenant_id, r.id, reason);
}

/** True while a flow is waiting for this chat's customer to answer (the AI stays quiet). */
async function isAnswering(conversationId) {
  const { rows } = await query(`SELECT 1 FROM flow_runs WHERE conversation_id = $1 AND status = 'active'`, [conversationId]);
  return rows.length > 0;
}

module.exports = { handleInbound, startManual, stopRun, stopFor, resumeJob, isAnswering, aiAfterHandover, matchChoice, parseAnswer, norm, _advance: advance };
