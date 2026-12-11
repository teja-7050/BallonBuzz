// M8: template sync, tags + opt-out, broadcasts (schedule, pause, retry, counts), automations.
const { pool, signedIn } = require('./helpers');
const { startMockGraph, graphError } = require('./mock-graph');
const { postWebhook, inboundText, envelope, ensureAccount, ts } = require('./wa-helpers');
const { createWorker } = require('../src/queue/worker-loop');
const handlers = require('../src/queue/handlers');
const broadcasts = require('../src/broadcasts/broadcasts.service');
const automations = require('../src/automations/automations.service');
const { HANDLERS } = require('../src/agent/tools/handlers');
const { env } = require('../src/config/env');
const bus = require('../src/realtime/bus');

let graph; let owner; let agent; let worker; let tenantId; let accountId;
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const drain = () => worker.drain({ timeoutMs: 30_000 });
let seq = 0;

/** A customer who messaged us (returns contact + conversation ids). */
async function customer(name) {
  seq += 1;
  const phone = `9197${String(Date.now()).slice(-6)}${String(seq).padStart(2, '0')}`.slice(0, 12);
  await postWebhook(inboundText(`wamid.MK${Date.now()}${seq}`, 'Hi', phone, name));
  await drain();
  const r = await one(`SELECT ct.id AS contact_id, cv.id AS conversation_id, ct.phone FROM contacts ct JOIN conversations cv ON cv.contact_id = ct.id WHERE ct.phone = $1`, [phone]);
  return { ...r, name };
}
const say = async (c, text) => { await postWebhook(inboundText(`wamid.MKS${Date.now()}${++seq}`, text, c.phone, c.name)); await drain(); };
const status = (wamid, st) => postWebhook(envelope({ statuses: [{ id: wamid, status: st, timestamp: ts(), recipient_id: '1' }] }));

const TEMPLATE_LIST = (extra = []) => ({
  data: [
    { id: 'm1', name: 'bb_booking_confirmed', language: 'en', status: 'APPROVED', category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Hi {{1}}, booking {{2}} confirmed. Date {{3}}, venue {{4}}. Paid {{5}}, balance {{6}}.' }] },
    { id: 'm2', name: 'diwali_offer', language: 'en', status: 'APPROVED', category: 'MARKETING',
      components: [{ type: 'BODY', text: 'Hi {{1}} 🪔 {{2}} on all balloon decorations this Diwali! Reply to book.' }] },
    ...extra,
  ],
  paging: {},
});

beforeAll(async () => {
  graph = await startMockGraph(Number(process.env.GRAPH_MOCK_PORT));
  owner = await signedIn('owner');
  agent = await signedIn('agent');
  ({ id: tenantId } = await one(`SELECT id FROM tenants WHERE slug = 'balloonsbuzz'`));
  await ensureAccount(owner);
  ({ id: accountId } = await one(`SELECT id FROM whatsapp_accounts WHERE tenant_id = $1 AND is_primary`, [tenantId]));
  worker = createWorker({ handlers, concurrency: 4, pollMs: 50 });
});
afterAll(async () => {
  await pool.query(`UPDATE automations SET is_active = false WHERE tenant_id = $1`, [tenantId]);
  await pool.query(`UPDATE business_settings SET staff_alert_phones = '{}' WHERE tenant_id = $1`, [tenantId]);
  await bus.stop(); await graph.close(); await pool.end();
});
beforeEach(() => graph.reset());

describe('templates', () => {
  test('sync from Meta: approved, rejected and later-deleted templates; admin settings survive', async () => {
    graph.respond(200, TEMPLATE_LIST([{ id: 'm3', name: 'old_promo', language: 'en', status: 'REJECTED', rejected_reason: 'INVALID_FORMAT', category: 'MARKETING', components: [] }]));
    const r = await owner.post('/api/templates/sync', {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ total: 3, added: 3 });
    const req = graph.requests[0];
    expect(req.path).toBe(`/${env.META_API_VERSION}/2233445566/message_templates`);
    expect(req.url).toMatch(/fields=id%2Cname%2Clanguage%2Cstatus/);
    const conf = r.body.templates.find((t) => t.name === 'bb_booking_confirmed');
    expect(conf).toMatchObject({ status: 'approved', purpose: 'booking_confirmation', placeholders: [1, 2, 3, 4, 5, 6] });
    expect(conf.variable_map).toMatchObject({ 1: 'contact.first_name', 2: 'booking.code' });
    expect(r.body.templates.find((t) => t.name === 'old_promo')).toMatchObject({ status: 'rejected', rejected_reason: 'INVALID_FORMAT' });

    const diwali = r.body.templates.find((t) => t.name === 'diwali_offer');
    expect((await owner.patch(`/api/templates/${diwali.id}`, { variable_map: { 3: 'contact.name' } })).status).toBe(400);
    expect((await owner.patch(`/api/templates/${diwali.id}`, { variable_map: { 1: 'nope' } })).status).toBe(400);
    expect((await owner.patch(`/api/templates/${diwali.id}`, { purpose: 'event_reminder', variable_map: { 1: 'contact.first_name', 2: 'static' } })).status).toBe(400);
    const ok = await owner.patch(`/api/templates/${diwali.id}`, { purpose: 'broadcast', variable_map: { 1: 'contact.first_name', 2: 'static' } });
    expect(ok.status).toBe(200);

    graph.respond(200, TEMPLATE_LIST());                       // old_promo deleted at Meta
    const again = await owner.post('/api/templates/sync', {});
    expect(again.body).toMatchObject({ added: 0, updated: 2 });
    expect(again.body.templates.find((t) => t.name === 'old_promo').status).toBe('disabled');
    expect(again.body.templates.find((t) => t.name === 'diwali_offer')).toMatchObject({ purpose: 'broadcast', variable_map: { 1: 'contact.first_name', 2: 'static' } });
    expect((await agent.post('/api/templates/sync', {})).status).toBe(403);
  });

  test('submit a recommended template to Meta for approval', async () => {
    graph.respond(200, { id: 'm9', status: 'PENDING', category: 'UTILITY' });
    const r = await owner.post('/api/templates/recommended/bb_event_reminder', {});
    expect(r.status).toBe(201);
    expect(r.body.template).toMatchObject({ name: 'bb_event_reminder', status: 'pending', purpose: 'event_reminder' });
    const body = graph.requests[0].body;
    expect(body).toMatchObject({ name: 'bb_event_reminder', category: 'UTILITY', language: 'en' });
    expect(body.components[0].example.body_text[0]).toHaveLength(5);
  });

  test('without a connected number the page is told to connect it (not a server error)', async () => {
    const { status } = await one(`SELECT status FROM whatsapp_accounts WHERE is_primary`);
    await pool.query(`UPDATE whatsapp_accounts SET status = 'disconnected' WHERE is_primary`);
    try {
      for (const r of [await owner.post('/api/templates/recommended/bb_review_request', {}), await owner.post('/api/templates/sync', {})]) {
        expect(r.status).toBe(409);
        expect(r.body.error).toMatch(/Connect your WhatsApp number first/);
      }
      expect(graph.requests).toHaveLength(0);
    } finally {
      await pool.query(`UPDATE whatsapp_accounts SET status = $1 WHERE is_primary`, [status]);
    }
  });
});

describe('tags and opt-out', () => {
  test('tag customers; STOP opts out (with a reply, no AI) and START opts back in', async () => {
    const a = await customer('Asha Rao');
    const t = await agent.put(`/api/contacts/${a.contact_id}/tags`, { names: ['Diwali 2026', 'repeat'] });
    expect(t.status).toBe(200);
    expect(t.body.tags.map((x) => x.name)).toEqual(['Diwali 2026', 'repeat']);
    expect((await agent.put(`/api/contacts/${a.contact_id}/tags`, { names: ['diwali 2026'] })).body.tags).toHaveLength(1);   // case-insensitive, same tag

    await say(a, 'STOP');
    expect(await one(`SELECT opted_in FROM contacts WHERE id = $1`, [a.contact_id])).toEqual({ opted_in: false });
    const reply = await one(`SELECT sender_type, body FROM messages WHERE conversation_id = $1 AND direction = 'outbound' ORDER BY created_at DESC LIMIT 1`, [a.conversation_id]);
    expect(reply).toMatchObject({ sender_type: 'system' });
    expect(reply.body).toMatch(/won’t receive offers/);
    expect(await one(`SELECT count(*)::int AS n FROM jobs WHERE name = 'ai_reply' AND payload->>'conversation_id' = $1 AND created_at > now() - interval '1 minute'`, [a.conversation_id])).toEqual({ n: 1 });   // only the first "Hi"

    await say(a, 'start');
    expect(await one(`SELECT opted_in FROM contacts WHERE id = $1`, [a.contact_id])).toEqual({ opted_in: true });
  });
});

describe('broadcasts', () => {
  let tagId; let diwaliId; let c1; let c2; let c3;
  beforeAll(async () => {
    c1 = await customer('Priya Sharma'); c2 = await customer('Rahul Verma'); c3 = await customer('Sneha (opted out)');
    for (const c of [c1, c2, c3]) await owner.put(`/api/contacts/${c.contact_id}/tags`, { names: ['vip'] });
    ({ id: tagId } = await one(`SELECT id FROM tags WHERE tenant_id = $1 AND lower(name) = 'vip'`, [tenantId]));
    await say(c3, 'unsubscribe');
    ({ id: diwaliId } = await one(`SELECT id FROM templates WHERE name = 'diwali_offer'`));
  });

  test('audience preview excludes opted-out customers', async () => {
    const r = await owner.post('/api/broadcasts/audience', { tags_any: [tagId] });
    expect(r.body).toMatchObject({ count: 2, opted_out_excluded: 1 });
    expect(r.body.sample.map((s) => s.name).sort()).toEqual(['Priya Sharma', 'Rahul Verma']);
  });

  test('a template that is not ready is refused', async () => {
    const tpl = await one(`SELECT id FROM templates WHERE name = 'diwali_offer'`);
    expect((await owner.post('/api/broadcasts', { name: 'No text', template_id: tpl.id, audience_filter: { tags_any: [tagId] } })).status).toBe(400);   // {{2}} static text missing
    const conf = await one(`SELECT id FROM templates WHERE name = 'bb_booking_confirmed'`);
    expect((await owner.post('/api/broadcasts', { name: 'Wrong', template_id: conf.id, audience_filter: {} })).body.error).toMatch(/booking field/);
  });

  test('send now: personalised templates go out; delivery, read and reply are counted; opt-outs are never messaged', async () => {
    const created = await owner.post('/api/broadcasts', { name: 'Diwali VIP', template_id: diwaliId, variables: { 2: '20% off' }, audience_filter: { tags_any: [tagId] } });
    expect(created.status).toBe(201);
    const id = created.body.broadcast.id;
    expect((await owner.post(`/api/broadcasts/${id}/schedule`, {})).body.broadcast.status).toBe('scheduled');
    await drain();

    const sent = graph.requests.filter((r) => r.body?.type === 'template');
    expect(sent).toHaveLength(2);
    expect(sent.map((r) => r.body.to).sort()).toEqual([c1.phone, c2.phone].sort());
    const priya = sent.find((r) => r.body.to === c1.phone);
    expect(priya.body.template).toMatchObject({ name: 'diwali_offer', components: [{ type: 'body', parameters: [{ type: 'text', text: 'Priya' }, { type: 'text', text: '20% off' }] }] });

    let b = (await owner.get(`/api/broadcasts/${id}`)).body;
    expect(b.broadcast).toMatchObject({ status: 'completed', total_count: 2, sent_count: 2, skipped_count: 0 });
    const msg = await one(`SELECT body FROM messages WHERE conversation_id = $1 AND message_type = 'template'`, [c1.conversation_id]);
    expect(msg.body).toBe('Hi Priya 🪔 20% off on all balloon decorations this Diwali! Reply to book.');

    const wamid = (await one(`SELECT wa_message_id FROM broadcast_recipients WHERE broadcast_id = $1 AND phone = $2`, [id, c1.phone])).wa_message_id;
    await status(wamid, 'delivered'); await status(wamid, 'read'); await drain();
    await say(c1, 'Interested! What designs?');
    b = (await owner.get(`/api/broadcasts/${id}`)).body;
    expect(b.broadcast).toMatchObject({ delivered_count: 1, read_count: 1, replied_count: 1 });
    expect((await owner.get(`/api/broadcasts/${id}?status=replied`)).body.recipients.map((r) => r.phone)).toEqual([c1.phone]);
  });

  test('someone who opts out after the broadcast starts is skipped', async () => {
    const c4 = await customer('Late Optout');
    await owner.put(`/api/contacts/${c4.contact_id}/tags`, { names: ['late'] });
    const { id: lateTag } = await one(`SELECT id FROM tags WHERE lower(name) = 'late'`);
    const { body: { broadcast } } = await owner.post('/api/broadcasts', { name: 'Late', template_id: diwaliId, variables: { 2: 'Free name board' }, audience_filter: { tags_any: [lateTag] } });
    await pool.query(`UPDATE broadcasts SET status = 'scheduled', scheduled_at = now() WHERE id = $1`, [broadcast.id]);
    await broadcasts.startJob({ broadcast_id: broadcast.id });      // audience frozen: c4 is pending
    await pool.query(`UPDATE contacts SET opted_in = false, opted_out_at = now() WHERE id = $1`, [c4.contact_id]);
    await broadcasts.batchJob({ broadcast_id: broadcast.id });
    const r = await one(`SELECT status, error_message FROM broadcast_recipients WHERE broadcast_id = $1`, [broadcast.id]);
    expect(r).toEqual({ status: 'skipped', error_message: 'Opted out' });
    expect((await broadcasts.get(tenantId, broadcast.id)).status).toBe('completed');
    await pool.query(`UPDATE contacts SET opted_in = true, opted_out_at = NULL WHERE id = $1`, [c4.contact_id]);
  });

  test('pause holds back unsent messages; resume finishes the job', async () => {
    await pool.query(`INSERT INTO tags (tenant_id, name) VALUES ($1, 'bulk') ON CONFLICT DO NOTHING`, [tenantId]);
    const { id: bulk } = await one(`SELECT id FROM tags WHERE lower(name) = 'bulk'`);
    const stamp = String(Date.now()).slice(-5);
    await pool.query(
      `WITH c AS (INSERT INTO contacts (tenant_id, phone, name, source)
                  SELECT $1, '91955' || $2 || lpad(i::text, 2, '0'), 'Bulk ' || i, 'import' FROM generate_series(0, 29) i RETURNING id)
       INSERT INTO contact_tags (contact_id, tag_id, tenant_id) SELECT id, $3, $1 FROM c`, [tenantId, stamp, bulk]);

    const { body: { broadcast } } = await owner.post('/api/broadcasts', { name: 'Bulk', template_id: diwaliId, variables: { 2: '10% off' }, audience_filter: { tags_any: [bulk] } });
    await pool.query(`UPDATE broadcasts SET status = 'scheduled', scheduled_at = now() WHERE id = $1`, [broadcast.id]);
    await broadcasts.startJob({ broadcast_id: broadcast.id });
    await pool.query(`DELETE FROM jobs WHERE name = 'broadcast_batch' AND payload->>'broadcast_id' = $1`, [broadcast.id]);
    await broadcasts.batchJob({ broadcast_id: broadcast.id });                           // first 25 queued, not sent yet
    await pool.query(`DELETE FROM jobs WHERE name = 'broadcast_batch' AND payload->>'broadcast_id' = $1`, [broadcast.id]);
    expect((await broadcasts.get(tenantId, broadcast.id)).total_count).toBe(30);

    const p = await owner.post(`/api/broadcasts/${broadcast.id}/pause`, {});
    expect(p.body.broadcast.status).toBe('paused');
    await worker.drain({ timeoutMs: 120_000 });
    expect(graph.requests.filter((r) => r.body?.type === 'template')).toHaveLength(0);   // nothing slipped out
    expect(await one(`SELECT count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id = $1 AND status = 'pending'`, [broadcast.id])).toEqual({ n: 30 });

    expect((await owner.post(`/api/broadcasts/${broadcast.id}/resume`, {})).body.broadcast.status).toBe('running');
    // 30 sends over a far-away test database take a while: give the queue more time
    await worker.drain({ timeoutMs: 150_000 });
    expect(graph.requests.filter((r) => r.body?.type === 'template')).toHaveLength(30);
    expect(await broadcasts.get(tenantId, broadcast.id)).toMatchObject({ status: 'completed', sent_count: 30 });
  }, 400_000);

  test('failed sends can be retried', async () => {
    const c5 = await customer('Retry Me');
    await owner.put(`/api/contacts/${c5.contact_id}/tags`, { names: ['retry'] });
    const { id: tag } = await one(`SELECT id FROM tags WHERE lower(name) = 'retry'`);
    graph.respond(400, graphError(131026, 'Message undeliverable').body);
    const { body: { broadcast } } = await owner.post('/api/broadcasts', { name: 'Retry', template_id: diwaliId, variables: { 2: 'Offer' }, audience_filter: { tags_any: [tag] } });
    await owner.post(`/api/broadcasts/${broadcast.id}/schedule`, {});
    await drain();
    let b = await broadcasts.get(tenantId, broadcast.id);
    expect(b).toMatchObject({ status: 'completed', failed_count: 1, sent_count: 0 });
    const retry = await owner.post(`/api/broadcasts/${broadcast.id}/retry-failed`, {});
    expect(retry.body.retried).toBe(1);
    await drain();
    b = await broadcasts.get(tenantId, broadcast.id);
    expect(b).toMatchObject({ status: 'completed', failed_count: 0, sent_count: 1 });
  });

  test('scheduled for later, then cancelled: nothing is sent', async () => {
    const { body: { broadcast } } = await owner.post('/api/broadcasts', { name: 'Later', template_id: diwaliId, variables: { 2: 'x' }, audience_filter: { tags_any: [tagId] } });
    const at = new Date(Date.now() + 3600_000).toISOString();
    expect((await owner.post(`/api/broadcasts/${broadcast.id}/schedule`, { at })).body.broadcast.status).toBe('scheduled');
    expect((await owner.post(`/api/broadcasts/${broadcast.id}/cancel`, {})).body.broadcast.status).toBe('cancelled');
    await pool.query(`UPDATE jobs SET run_at = now() WHERE name = 'broadcast_start' AND payload->>'broadcast_id' = $1`, [broadcast.id]);
    await drain();
    expect(await broadcasts.get(tenantId, broadcast.id)).toMatchObject({ status: 'cancelled', total_count: 0 });
    expect((await agent.post('/api/broadcasts', { name: 'x', template_id: diwaliId })).status).toBe(403);
  });
});

describe('automations and follow-ups', () => {
  const istIn = (hours) => {
    const d = new Date(Date.now() + 330 * 60_000 + hours * 3600_000);
    return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) };
  };
  async function booking(c, { status: st = 'confirmed', inHours = 10, advance = 3000, createdHoursAgo = 0 } = {}) {
    const { date, time } = istIn(inHours);
    const { id: pkg } = await one(`SELECT id FROM packages WHERE key = 'semi_arch'`);
    const { rows: [b] } = await pool.query(
      `INSERT INTO bookings (tenant_id, contact_id, package_id, event_date, event_time, venue_address, quoted_price, agreed_price, floor_price, advance_amount, status, created_at)
       VALUES ($1,$2,$3,$4,$5,'Flat 9, Kondapur',10000,10000,9000,$6,$7, now() - make_interval(hours => $8)) RETURNING *`,
      [tenantId, c.contact_id, pkg, date, time, advance, st, createdHoursAgo]);
    return b;
  }
  const setAuto = (key, patch) => pool.query(`UPDATE automations SET is_active = $2, trigger_config = trigger_config || $3::jsonb WHERE tenant_id = $1 AND key = $4`,
    [tenantId, patch.is_active ?? true, JSON.stringify(patch.trigger_config || {}), key]);

  test('the event reminder is sent once per booking, however often the check runs', async () => {
    const c = await customer('Event Soon');
    const b = await booking(c, { inHours: 10 });
    await setAuto('event_reminder', { trigger_config: { offset_hours: -24 } });
    await automations.runDue({ tenantId });
    await automations.runDue({ tenantId });
    await owner.post('/api/automations/run', {});
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE booking_id = $1`, [b.id])).toEqual({ n: 1 });
    await drain();
    const f = await one(`SELECT status, kind, message_id FROM followups WHERE booking_id = $1`, [b.id]);
    expect(f).toMatchObject({ status: 'sent', kind: 'event_reminder' });
    const m = await one(`SELECT body, sender_type FROM messages WHERE id = $1`, [f.message_id]);
    expect(m.body).toMatch(/Flat 9, Kondapur/);
    expect(m.body).toMatch(/Balance on the day: ₹10,000/);
    await automations.runDue({ tenantId });
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE booking_id = $1`, [b.id])).toEqual({ n: 1 });
    await setAuto('event_reminder', { is_active: false });
  });

  test('a quote nudge is cancelled when the customer replies first, and sent when they stay quiet', async () => {
    await setAuto('quote_nudge_3h', { trigger_config: { delay_minutes: 180 } });
    const quiet = await customer('Quiet Quinn');
    const busy = await customer('Busy Bee');
    for (const c of [quiet, busy]) {
      const ctx = { tenantId, conversationId: c.conversation_id, runId: null, allowed: new Set(), nextDelay: () => 0, toolConfig: {} };
      const q = await HANDLERS.get_pricing({ package_key: 'semi_arch' }, ctx);
      await pool.query(`UPDATE quotes SET created_at = now() - interval '4 hours' WHERE id = $1`, [q.quote_id]);
      await pool.query(`UPDATE messages SET created_at = now() - interval '5 hours' WHERE conversation_id = $1`, [c.conversation_id]);
    }
    await automations.runDue({ tenantId });
    // the follow-ups are queued; one customer replies before they go out
    await pool.query(`UPDATE jobs SET run_at = now() + interval '1 hour' WHERE name = 'send_followup' AND status = 'queued'`);
    await postWebhook(inboundText(`wamid.BUSY${Date.now()}`, 'Sorry, was busy. Is Sunday ok?', busy.phone, busy.name));
    await drain();
    await pool.query(`UPDATE jobs SET run_at = now() WHERE name = 'send_followup' AND status = 'queued'`);
    await drain();
    const fq = await one(`SELECT f.status, m.body FROM followups f LEFT JOIN messages m ON m.id = f.message_id WHERE f.conversation_id = $1`, [quiet.conversation_id]);
    expect(fq).toMatchObject({ status: 'sent', body: 'Hi Quiet 👋 Did you get a chance to look at the designs? Happy to help you pick one 🎈' });
    const fb = await one(`SELECT status, cancel_reason FROM followups WHERE conversation_id = $1`, [busy.conversation_id]);
    expect(fb).toEqual({ status: 'cancelled', cancel_reason: 'customer replied' });
    await setAuto('quote_nudge_3h', { is_active: false });
  });

  test('advance reminder after the delay, with the amount still due and the UPI ID', async () => {
    await pool.query(`UPDATE business_settings SET upi_vpa = 'balloonsbuzz@okhdfc' WHERE tenant_id = $1`, [tenantId]);
    const c = await customer('Advance Due');
    const b = await booking(c, { status: 'advance_pending', inHours: 24 * 10, createdHoursAgo: 13 });
    await setAuto('advance_reminder', { trigger_config: { delay_minutes: 720 } });
    await automations.runDue({ tenantId });
    await drain();
    const f = await one(`SELECT f.status, m.body FROM followups f JOIN messages m ON m.id = f.message_id WHERE f.booking_id = $1`, [b.id]);
    expect(f.status).toBe('sent');
    expect(f.body).toMatch(/₹3,000/);
    expect(f.body).toMatch(/balloonsbuzz@okhdfc/);
    await setAuto('advance_reminder', { is_active: false });
  });

  test('handover alerts the team phones with the approved template', async () => {
    await pool.query(
      `INSERT INTO templates (tenant_id, whatsapp_account_id, name, language, category, status, purpose, components, variable_map)
       VALUES ($1,$2,'bb_handover_alert','en','UTILITY','approved','handover_alert',$3,$4)`,
      [tenantId, accountId, JSON.stringify([{ type: 'BODY', text: 'Chat needs a person: {{1}} ({{2}}). Reason: {{3}}.' }]),
        JSON.stringify({ 1: 'contact.name', 2: 'contact.phone', 3: 'handover.reason' })]);
    await pool.query(`UPDATE business_settings SET staff_alert_phones = '{919392534625}' WHERE tenant_id = $1`, [tenantId]);
    await setAuto('handover_staff_alert', {});
    const c = await customer('Needs Human');
    graph.reset();
    await say(c, 'Can I talk to a person please');
    const alert = graph.requests.find((r) => r.body?.type === 'template' && r.body.to === '919392534625');
    expect(alert.body.template).toMatchObject({ name: 'bb_handover_alert' });
    expect(alert.body.template.components[0].parameters.map((p) => p.text)).toEqual(['Needs Human', `+${c.phone}`, 'Customer asked for a person ("talk to a person")']);
    await setAuto('handover_staff_alert', { is_active: false });
  });

  test('automation settings are validated; follow-ups can be listed and cancelled', async () => {
    const list = (await owner.get('/api/automations')).body.automations;
    const nudge = list.find((a) => a.key === 'quote_nudge_3h');
    expect((await owner.patch(`/api/automations/${nudge.id}`, { action_config: { text: 'Only ₹5,000 today!' } })).status).toBe(400);
    expect((await owner.patch(`/api/automations/${nudge.id}`, { trigger_config: { delay_minutes: 1 } })).status).toBe(400);
    expect((await owner.patch(`/api/automations/${nudge.id}`, { trigger_config: { offset_hours: 5 } })).status).toBe(400);
    const ok = await owner.patch(`/api/automations/${nudge.id}`, { trigger_config: { delay_minutes: 240 }, action_config: { text: 'Hi {{contact.first_name}}, still thinking? 🎈' } });
    expect(ok.body.automation).toMatchObject({ trigger_config: { delay_minutes: 240 }, action_config: { text: 'Hi {{contact.first_name}}, still thinking? 🎈' } });

    const c = await customer('Pending One');
    await pool.query(
      `INSERT INTO followups (tenant_id, contact_id, conversation_id, kind, idempotency_key, scheduled_at, content)
       VALUES ($1,$2,$3,'agent_scheduled',$4, now() + interval '2 days', '{"type":"text","text":"hello"}')`, [tenantId, c.contact_id, c.conversation_id, `t:${c.contact_id}`]);
    const pending = (await owner.get('/api/followups?status=pending')).body.followups.find((f) => f.contact_name === 'Pending One');
    expect(pending).toBeTruthy();
    expect((await owner.post(`/api/followups/${pending.id}/cancel`, {})).status).toBe(200);
    expect((await owner.post(`/api/followups/${pending.id}/cancel`, {})).status).toBe(400);
  });
});

describe('enquiry follow-ups (days + templates)', () => {
  const plan = require('../src/followups/plan.service');
  const BODY = 'Hello {{1}}, this is BalloonsBuzz following up on your decoration enquiry.';
  beforeAll(async () => {
    for (const [name, st] of [['bb_followup_1', 'approved'], ['bb_followup_2', 'approved'], ['bb_followup_3', 'pending']]) {
      await pool.query(
        `INSERT INTO templates (tenant_id, whatsapp_account_id, name, language, category, status, components, purpose, variable_map)
         VALUES ($1,$2,$3,'en','MARKETING',$4,$5,'enquiry_followup','{"1":"contact.first_name"}')
         ON CONFLICT (whatsapp_account_id, name, language) DO UPDATE SET status = EXCLUDED.status`,
        [tenantId, accountId, name, st, JSON.stringify([{ type: 'BODY', text: BODY }])]);
    }
  });
  afterAll(async () => {
    await pool.query(`UPDATE business_settings SET extra = extra - 'followup_plan' WHERE tenant_id = $1`, [tenantId]);
  });
  async function enquiry(name, status = 'qualifying') {
    const c = await customer(name);
    const { rows: [l] } = await pool.query(
      `INSERT INTO leads (tenant_id, contact_id, conversation_id, status) VALUES ($1,$2,$3,$4) RETURNING id`, [tenantId, c.contact_id, c.conversation_id, status]);
    return { ...c, lead_id: l.id };
  }
  const STEPS = [{ days: 1, template: 'bb_followup_1' }, { days: 3, template: 'bb_followup_2' }, { days: 7, template: 'bb_followup_3' }];
  const sendNow = (leadId, step) => pool.query(
    `UPDATE jobs SET run_at = now() WHERE name = 'send_followup' AND status = 'queued'
        AND payload->>'followup_id' IN (SELECT id::text FROM followups WHERE lead_id = $1 AND (content->>'step')::int = $2)`, [leadId, step]);

  test('messages go out between 10 am and 8 pm IST', () => {
    const ist = (iso) => new Date(`${iso}+05:30`);
    expect(plan.sendTime(ist('2026-12-10T14:00:00')).toISOString()).toBe(ist('2026-12-10T14:00:00').toISOString());
    expect(plan.sendTime(ist('2026-12-10T21:30:00')).toISOString()).toBe(ist('2026-12-11T10:00:00').toISOString());
    expect(plan.sendTime(ist('2026-12-10T06:00:00')).toISOString()).toBe(ist('2026-12-10T10:00:00').toISOString());
  });

  test('the plan is validated and saved', async () => {
    const put = (body) => owner.put('/api/followup-plan', body);
    expect((await put({ steps: [{ days: 3, template: 'bb_followup_1' }, { days: 2, template: 'bb_followup_2' }] })).status).toBe(400);
    expect((await put({ steps: [{ days: 0, template: 'bb_followup_1' }] })).status).toBe(400);
    expect((await put({ steps: [{ days: 1, template: 'no_such_template' }] })).status).toBe(400);
    expect((await put({ steps: [{ days: 1, template: null }], auto_start: true })).status).toBe(400);
    expect((await agent.put('/api/followup-plan', { steps: STEPS })).status).toBe(403);
    expect((await put({ steps: STEPS })).status).toBe(200);
    const got = (await owner.get('/api/followup-plan')).body;
    expect(got.plan).toEqual({ steps: STEPS, auto_start: false, paused: false });
    expect(got.templates.map((t) => t.name)).toEqual(expect.arrayContaining(['bb_followup_1', 'bb_followup_3']));
  });

  test('started from Contacts & Leads: sent on the chosen days, stopped by a reply; booked enquiries are skipped', async () => {
    const quiet = await enquiry('Quiet Kavya');
    const booked = await enquiry('Booked Bina', 'won');
    const r = await owner.post('/api/leads/followups', { lead_ids: [quiet.lead_id, booked.lead_id] });
    expect(r.status).toBe(200);
    expect(r.body.started).toBe(1);
    expect(r.body.skipped).toEqual([expect.objectContaining({ lead_id: booked.lead_id, reason: 'already booked' })]);
    const { rows: fs } = await pool.query(`SELECT scheduled_at, content FROM followups WHERE lead_id = $1 ORDER BY scheduled_at`, [quiet.lead_id]);
    expect(fs.map((f) => f.content.days)).toEqual([1, 3, 7]);
    for (const f of fs) {
      const h = new Date(new Date(f.scheduled_at).getTime() + 330 * 60_000).getUTCHours();
      expect(h >= 10 && h < 20).toBe(true);
    }
    expect(new Date(fs[0].scheduled_at).getTime()).toBeGreaterThan(Date.now() + 20 * 3600_000);
    const listed = (await owner.get('/api/leads?status=open&limit=200')).body.leads.find((l) => l.id === quiet.lead_id);
    expect(listed.followup).toMatchObject({ step: 1, of: 3 });

    await sendNow(quiet.lead_id, 1);
    await drain();
    const first = await one(`SELECT f.status, m.message_type, m.body FROM followups f JOIN messages m ON m.id = f.message_id WHERE f.lead_id = $1 AND (f.content->>'step')::int = 1`, [quiet.lead_id]);
    expect(first).toMatchObject({ status: 'sent', message_type: 'template' });
    expect(first.body).toMatch(/^Hello Quiet, this is BalloonsBuzz/);
    const sent = graph.requests.find((q) => q.body?.type === 'template');
    expect(sent.body.template).toMatchObject({ name: 'bb_followup_1' });

    await say(quiet, 'Yes, still interested');
    const rest = await pool.query(`SELECT status, cancel_reason FROM followups WHERE lead_id = $1 AND (content->>'step')::int > 1`, [quiet.lead_id]);
    expect(rest.rows).toEqual([{ status: 'cancelled', cancel_reason: 'customer replied' }, { status: 'cancelled', cancel_reason: 'customer replied' }]);
  });

  test('a Utility enquiry update quotes the occasion and event date, with fallbacks when they are missing', async () => {
    const body = 'Hello {{1}}, this is an update on your decoration request.\nOccasion: {{2}}\nEvent date: {{3}}';
    await pool.query(
      `INSERT INTO templates (tenant_id, whatsapp_account_id, name, language, category, status, components, purpose, variable_map)
       VALUES ($1,$2,'bb_enquiry_update_1','en','UTILITY','approved',$3,'enquiry_followup','{"1":"contact.first_name","2":"lead.occasion","3":"lead.event_date"}')
       ON CONFLICT (whatsapp_account_id, name, language) DO NOTHING`, [tenantId, accountId, JSON.stringify([{ type: 'BODY', text: body }])]);
    const { id: occ } = await one(`SELECT id FROM occasions WHERE tenant_id = $1 AND name = 'Birthday'`, [tenantId]);
    const dated = await enquiry('Dated Divya');
    await pool.query(`UPDATE leads SET occasion_id = $2, event_date = '2027-01-20' WHERE id = $1`, [dated.lead_id, occ]);
    const vague = await enquiry('Vague Varun');
    expect((await owner.post('/api/leads/followups', { lead_ids: [dated.lead_id, vague.lead_id], steps: [{ days: 1, template: 'bb_enquiry_update_1' }] })).status).toBe(200);
    await sendNow(dated.lead_id, 1);
    await sendNow(vague.lead_id, 1);
    await drain();
    const sentBody = async (leadId) => (await one(`SELECT m.body FROM followups f JOIN messages m ON m.id = f.message_id WHERE f.lead_id = $1`, [leadId])).body;
    expect(await sentBody(dated.lead_id)).toBe('Hello Dated, this is an update on your decoration request.\nOccasion: Birthday\nEvent date: 20 Jan 2027');
    expect(await sentBody(vague.lead_id)).toBe('Hello Vague, this is an update on your decoration request.\nOccasion: Not shared yet\nEvent date: Not confirmed yet');
  });

  test('a template not yet approved, or an enquiry booked meanwhile, is skipped; Stop cancels what is waiting', async () => {
    const a = await enquiry('Pending Tpl');
    await owner.post('/api/leads/followups', { lead_ids: [a.lead_id], steps: [{ days: 1, template: 'bb_followup_3' }, { days: 2, template: 'bb_followup_1' }] });
    await sendNow(a.lead_id, 1);
    await drain();
    expect(await one(`SELECT status, cancel_reason FROM followups WHERE lead_id = $1 AND (content->>'step')::int = 1`, [a.lead_id]))
      .toEqual({ status: 'skipped', cancel_reason: 'template "bb_followup_3" is not approved for this number yet' });
    await pool.query(`UPDATE leads SET status = 'won' WHERE id = $1`, [a.lead_id]);
    await sendNow(a.lead_id, 2);
    await drain();
    expect(await one(`SELECT status, cancel_reason FROM followups WHERE lead_id = $1 AND (content->>'step')::int = 2`, [a.lead_id]))
      .toEqual({ status: 'skipped', cancel_reason: 'enquiry booked' });

    const b = await enquiry('Stop Me');
    await owner.post('/api/leads/followups', { lead_ids: [b.lead_id] });
    const stop = await owner.post('/api/leads/followups/stop', { lead_ids: [b.lead_id] });
    expect(stop.body).toEqual({ stopped: 3 });
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE lead_id = $1 AND status = 'pending'`, [b.lead_id])).toEqual({ n: 0 });
    expect((await agent.post('/api/leads/followups', { lead_ids: [b.lead_id] })).status).toBe(200);   // agents can follow up their leads
  });

  test('automatic start: once per quiet spell, first message right away', async () => {
    await owner.put('/api/followup-plan', { steps: STEPS.slice(0, 2), auto_start: true });
    const q = await enquiry('Auto Arjun');
    const fresh = await enquiry('Fresh Farah');
    await pool.query(`UPDATE conversations SET last_message_at = now() - interval '25 hours', last_inbound_at = now() - interval '25 hours' WHERE id = $1`, [q.conversation_id]);
    await pool.query(`UPDATE followups SET created_at = now() - interval '2 days' WHERE lead_id = $1`, [q.lead_id]);
    await automations.runDue({ tenantId });
    await automations.runDue({ tenantId });
    const { rows } = await pool.query(`SELECT scheduled_at, content FROM followups WHERE lead_id = $1 ORDER BY scheduled_at`, [q.lead_id]);
    expect(rows.map((r) => r.content.step)).toEqual([1, 2]);
    expect(new Date(rows[0].scheduled_at).getTime()).toBeLessThan(Date.now() + 15 * 3600_000);   // now, or 10 am if it is night
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE lead_id = $1`, [fresh.lead_id])).toEqual({ n: 0 });
    // after our message the chat is "active" again, but the same quiet spell never restarts the plan
    await pool.query(`UPDATE conversations SET last_message_at = now() - interval '25 hours' WHERE id = $1`, [q.conversation_id]);
    await automations.runDue({ tenantId });
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE lead_id = $1`, [q.lead_id])).toEqual({ n: 2 });
    await owner.put('/api/followup-plan', { steps: STEPS, auto_start: false });
  });
});

describe('birthdays, drip campaigns and "Not interested"', () => {
  const birthdays = require('../src/birthdays/birthdays.service');
  const BODY = 'Hello {{1}}, BalloonsBuzz here about the birthday.';
  const DAY = 86_400_000;
  const istDate = (ms) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
  let birthdayOcc;
  beforeAll(async () => {
    ({ id: birthdayOcc } = await one(`SELECT id FROM occasions WHERE tenant_id = $1 AND name = 'Birthday'`, [tenantId]));
    for (const name of ['bb_bday_reminder_1', 'bb_bday_reminder_2', 'bb_bday_wish']) {
      await pool.query(
        `INSERT INTO templates (tenant_id, whatsapp_account_id, name, language, category, status, components, purpose, variable_map)
         VALUES ($1,$2,$3,'en','MARKETING','approved',$4,'birthday_drip','{"1":"contact.first_name"}')
         ON CONFLICT (whatsapp_account_id, name, language) DO UPDATE SET status = 'approved'`,
        [tenantId, accountId, name, JSON.stringify([{ type: 'BODY', text: BODY }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Not interested' }] }])]);
    }
  });
  afterAll(async () => {
    await pool.query(`UPDATE business_settings SET extra = extra - 'birthday_plan' - 'followup_plan' WHERE tenant_id = $1`, [tenantId]);
  });
  const PLAN = { enabled: true, steps: [{ days_before: 10, template: 'bb_bday_reminder_1' }, { days_before: 5, template: 'bb_bday_reminder_2' }, { days_before: 0, template: 'bb_bday_wish' }] };

  /** A customer whose birthday enquiry was last year, with the birthday `inDays` from now. */
  async function lastYearsBirthday(name, inDays) {
    const c = await customer(name);
    const day = istDate(Date.now() + inDays * DAY);
    const lastYear = `${Number(day.slice(0, 4)) - 1}${day.slice(4)}`;
    const { rows: [l] } = await pool.query(
      `INSERT INTO leads (tenant_id, contact_id, conversation_id, status, occasion_id, event_date, notes, created_at)
       VALUES ($1,$2,$3,'won',$4,$5,'For: boy. Age: 1', now() - interval '1 year') RETURNING id`, [tenantId, c.contact_id, c.conversation_id, birthdayOcc, lastYear]);
    await birthdays.syncFromLeads(tenantId);
    const b = await one(`SELECT * FROM birthdays WHERE lead_id = $1`, [l.id]);
    return { ...c, lead_id: l.id, birthday: b };
  }
  const sendDue = async () => { await pool.query(`UPDATE jobs SET run_at = now() WHERE name = 'send_followup' AND status = 'queued'`); await drain(); };

  test('birthday enquiries are saved automatically (and follow a corrected date); other occasions are not', async () => {
    const c = await lastYearsBirthday('Bday Bhavana', 20);
    expect(c.birthday).toMatchObject({ source: 'enquiry', status: 'active', age_then: 1, event: 'Birthday' });
    const other = await customer('Wedding Wendy');
    const { id: wedding } = await one(`SELECT id FROM occasions WHERE tenant_id = $1 AND name <> 'Birthday' AND name !~* 'birthday' LIMIT 1`, [tenantId]);
    await pool.query(`INSERT INTO leads (tenant_id, contact_id, conversation_id, occasion_id, event_date, status) VALUES ($1,$2,$3,$4,'2026-05-05','won')`, [tenantId, other.contact_id, other.conversation_id, wedding]);
    await birthdays.syncFromLeads(tenantId);
    expect(await one(`SELECT count(*)::int AS n FROM birthdays WHERE contact_id = $1`, [other.contact_id])).toEqual({ n: 0 });
    await pool.query(`UPDATE leads SET event_date = '2025-03-14' WHERE id = $1`, [c.lead_id]);
    await birthdays.syncFromLeads(tenantId);
    expect(await one(`SELECT birth_month, birth_day, first_year FROM birthdays WHERE id = $1`, [c.birthday.id])).toEqual({ birth_month: 3, birth_day: 14, first_year: 2025 });
    const list = (await owner.get('/api/birthdays?filter=all')).body.birthdays;
    expect(list.find((b) => b.id === c.birthday.id)).toMatchObject({ contact_name: 'Bday Bhavana', turning: expect.any(Number) });
  });

  test('the drip: a reminder 10 days before; after a reply the next reminder is left out; the wish goes on the day', async () => {
    expect((await owner.put('/api/birthdays/plan', { ...PLAN, steps: [{ days_before: 5, template: 'x' }, { days_before: 10, template: 'y' }] })).status).toBe(400);
    expect((await owner.put('/api/birthdays/plan', PLAN)).status).toBe(200);
    const c = await lastYearsBirthday('Drip Divya', 10);
    const plan = await birthdays.getPlan(tenantId);
    await birthdays.runDrip(tenantId, plan);
    await birthdays.runDrip(tenantId, plan);
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE kind = 'birthday_drip' AND contact_id = $1`, [c.contact_id])).toEqual({ n: 1 });
    await sendDue();
    const first = await one(`SELECT f.status, m.message_type FROM followups f JOIN messages m ON m.id = f.message_id WHERE f.kind = 'birthday_drip' AND f.contact_id = $1`, [c.contact_id]);
    expect(first).toEqual({ status: 'sent', message_type: 'template' });
    // the inbox shows the template's buttons; Meta gets only name, language and components
    const sentMsg = await one(`SELECT m.payload FROM followups f JOIN messages m ON m.id = f.message_id WHERE f.kind = 'birthday_drip' AND f.contact_id = $1`, [c.contact_id]);
    expect(sentMsg.payload.send.content.buttons).toEqual(['Not interested']);
    const inInbox = (await owner.get(`/api/conversations/${c.conversation_id}/messages`)).body.messages.find((m) => m.message_type === 'template');
    expect(inInbox.payload).toEqual({ send_type: 'template', options: ['Not interested'] });
    const toMeta = graph.requests.find((q) => q.body?.template?.name === 'bb_bday_reminder_1');
    expect(Object.keys(toMeta.body.template).sort()).toEqual(['components', 'language', 'name']);

    await pool.query(`UPDATE followups SET sent_at = now() - interval '1 hour' WHERE kind = 'birthday_drip' AND contact_id = $1`, [c.contact_id]);
    await say(c, 'Yes, show designs');
    await birthdays.runDrip(tenantId, plan, new Date(Date.now() + 5 * DAY));     // 5 days before: replied, so no reminder
    await birthdays.runDrip(tenantId, plan, new Date(Date.now() + 10 * DAY));    // on the day: the wish
    const { rows } = await pool.query(`SELECT content FROM followups WHERE kind = 'birthday_drip' AND contact_id = $1 ORDER BY created_at`, [c.contact_id]);
    expect(rows.map((r) => r.content.template)).toEqual(['bb_bday_reminder_1', 'bb_bday_wish']);
  });

  test('"Not interested" (the template button) stops birthday and follow-up messages, closes the enquiry, and the bot stays quiet', async () => {
    const c = await lastYearsBirthday('No Thanks Nisha', 10);
    await birthdays.runDrip(tenantId, await birthdays.getPlan(tenantId));
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE kind = 'birthday_drip' AND contact_id = $1 AND status = 'pending'`, [c.contact_id])).toEqual({ n: 1 });
    const { rows: [l] } = await pool.query(`INSERT INTO leads (tenant_id, contact_id, conversation_id, status) VALUES ($1,$2,$3,'quoted') RETURNING id`,
      [tenantId, c.contact_id, c.conversation_id]);
    await pool.query(`INSERT INTO templates (tenant_id, whatsapp_account_id, name, language, category, status, components, variable_map)
                      VALUES ($1,$2,'bb_followup_1','en','MARKETING','approved','[{"type":"BODY","text":"Hello {{1}}"}]','{"1":"contact.first_name"}')
                      ON CONFLICT (whatsapp_account_id, name, language) DO NOTHING`, [tenantId, accountId]);
    await owner.post('/api/leads/followups', { lead_ids: [l.id], steps: [{ days: 2, template: 'bb_followup_1' }] });
    await postWebhook(envelope({ contacts: [{ profile: { name: c.name }, wa_id: c.phone }],
      messages: [{ from: c.phone, id: `wamid.NI${Date.now()}`, timestamp: ts(), type: 'button', button: { text: 'Not interested', payload: 'Not interested' } }] }));
    await drain();
    expect(await one(`SELECT status, stopped_reason FROM birthdays WHERE id = $1`, [c.birthday.id])).toEqual({ status: 'stopped', stopped_reason: 'Customer replied "Not interested"' });
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE contact_id = $1 AND status = 'pending'`, [c.contact_id])).toEqual({ n: 0 });
    expect(await one(`SELECT status, lost_reason FROM leads WHERE id = $1`, [l.id])).toEqual({ status: 'lost', lost_reason: 'Customer said "Not interested"' });
    const last = await one(`SELECT sender_type, body FROM messages WHERE conversation_id = $1 AND direction = 'outbound' ORDER BY created_at DESC LIMIT 1`, [c.conversation_id]);
    expect(last).toMatchObject({ sender_type: 'system', body: expect.stringMatching(/^Noted, thank you/) });
    expect(await one(`SELECT count(*)::int AS n FROM ai_runs WHERE conversation_id = $1`, [c.conversation_id])).toEqual({ n: 0 });
  });

  test('drip campaigns: tracked, paused (messages held), resumed (sent), stopped (cancelled, switched off); stop for one customer', async () => {
    const c = await lastYearsBirthday('Pause Pooja', 10);
    await owner.post('/api/drips/birthday_drip/pause', {});
    await birthdays.runDrip(tenantId, await birthdays.getPlan(tenantId));          // paused: nothing new starts
    expect(await one(`SELECT count(*)::int AS n FROM followups WHERE kind = 'birthday_drip' AND contact_id = $1`, [c.contact_id])).toEqual({ n: 0 });
    await owner.post('/api/drips/birthday_drip/resume', {});
    await birthdays.runDrip(tenantId, await birthdays.getPlan(tenantId));
    await owner.post('/api/drips/birthday_drip/pause', {});
    await sendDue();
    expect(await one(`SELECT status FROM followups WHERE kind = 'birthday_drip' AND contact_id = $1`, [c.contact_id])).toEqual({ status: 'pending' });
    const resumed = await owner.post('/api/drips/birthday_drip/resume', {});
    expect(resumed.body.affected).toBeGreaterThanOrEqual(1);
    await sendDue();
    expect(await one(`SELECT status FROM followups WHERE kind = 'birthday_drip' AND contact_id = $1`, [c.contact_id])).toEqual({ status: 'sent' });

    const ov = (await owner.get('/api/drips')).body.campaigns.find((x) => x.kind === 'birthday_drip');
    expect(ov).toMatchObject({ on: true, paused: false });
    expect(ov.sent).toBeGreaterThanOrEqual(2);
    expect(ov.not_interested).toBeGreaterThanOrEqual(1);
    const people = (await owner.get('/api/drips/birthday_drip/recipients?filter=all')).body.recipients;
    expect(people.find((p) => p.contact_id === c.contact_id)).toMatchObject({ sent: 1, total: 1, state: 'completed' });
    expect(people.find((p) => p.contact_name === 'No Thanks Nisha')).toMatchObject({ state: 'not_interested' });

    const d = await lastYearsBirthday('Stop Sunil', 10);
    await birthdays.runDrip(tenantId, await birthdays.getPlan(tenantId));
    expect((await owner.post(`/api/drips/birthday_drip/recipients/${d.contact_id}/stop`, {})).body).toEqual({ stopped: 1 });
    expect(await one(`SELECT status FROM birthdays WHERE id = $1`, [d.birthday.id])).toEqual({ status: 'stopped' });

    const e = await lastYearsBirthday('Stop All', 10);
    await birthdays.runDrip(tenantId, await birthdays.getPlan(tenantId));
    expect((await agent.post('/api/drips/birthday_drip/stop', {})).status).toBe(403);
    expect((await owner.post('/api/drips/birthday_drip/stop', {})).body.affected).toBeGreaterThanOrEqual(1);
    expect(await one(`SELECT status, cancel_reason FROM followups WHERE kind = 'birthday_drip' AND contact_id = $1`, [e.contact_id]))
      .toEqual({ status: 'cancelled', cancel_reason: 'campaign stopped by the team' });
    expect((await birthdays.getPlan(tenantId)).enabled).toBe(false);
  });

  test('the drip templates are submitted to Meta with a "Not interested" button', async () => {
    graph.respond(200, { id: 'm10', status: 'PENDING', category: 'MARKETING' });
    const r = await owner.post('/api/templates/recommended/bb_bday_wish', {});
    expect(r.status).toBe(201);
    const body = graph.requests[0].body;
    expect(body.components[1]).toEqual({ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Thank you' }, { type: 'QUICK_REPLY', text: 'Not interested' }] });
    expect(r.body.template.components[1].type).toBe('BUTTONS');
  });
});
