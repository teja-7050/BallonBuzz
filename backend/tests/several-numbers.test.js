// Several WhatsApp numbers (one per brand): adding a second number, routing and replying per
// number, a customer of both brands, brand settings, the bot per number, templates per number.
const { pool, signedIn } = require('./helpers');
const { startMockGraph } = require('./mock-graph');
const { startMockLlm, say } = require('./mock-llm');
const { PNID, postWebhook, inboundText, ensureAccount } = require('./wa-helpers');
const { createWorker } = require('../src/queue/worker-loop');
const handlers = require('../src/queue/handlers');
const accountsSvc = require('../src/whatsapp/account.service');
const bus = require('../src/realtime/bus');
const leadsSvc = require('../src/agent/leads');

const WABA2 = '5566778899';
const PNID2 = '209876543210';
const TOKEN2 = 'EAAsecond-brand-token-000001';
let graph; let llm; let owner; let agent; let worker; let first; let second;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const drain = () => worker.drain({ timeoutMs: 30_000 });

// A message to the second number (Balloons Unlimited).
const inboundTo = (pnid, id, text, from, name) => {
  const env = inboundText(id, text, from, name);
  env.entry[0].changes[0].value.metadata = { display_phone_number: pnid === PNID2 ? '919000011111' : '919392534625', phone_number_id: pnid };
  return env;
};
const sentFrom = (pnid) => graph.requests.filter((r) => r.method === 'POST' && r.path.endsWith(`/${pnid}/messages`));

beforeAll(async () => {
  graph = await startMockGraph(Number(process.env.GRAPH_MOCK_PORT));
  llm = await startMockLlm(Number(process.env.LLM_MOCK_PORT));
  owner = await signedIn('owner');
  agent = await signedIn('agent');
  await ensureAccount(owner);
  await pool.query(
    `UPDATE ai_agent_config SET is_enabled = true, provider = 'deepseek', base_url = $1, model = 'mock-model', fallback_model = NULL,
            response_delay_min_ms = 0, response_delay_max_ms = 0`,
    [`http://127.0.0.1:${process.env.LLM_MOCK_PORT}`]);
  worker = createWorker({ handlers, concurrency: 2, pollMs: 50 });

  // Meta as the second brand's owner sees it in the Facebook popup.
  let seq = 0;
  graph.setDefault((req) => {
    const key = `${req.method} ${req.path.replace(/^\/v[\d.]+\//, '')}`;
    const ok = (body) => ({ status: 200, body });
    if (req.method === 'POST' && key.endsWith('/messages')) { seq += 1; return ok({ messages: [{ id: `wamid.SN${Date.now()}_${seq}` }] }); }
    switch (key) {
      case 'GET oauth/access_token': return ok({ access_token: TOKEN2, token_type: 'bearer' });
      case 'GET debug_token': return ok({ data: { is_valid: true, app_id: process.env.META_APP_ID, granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: [WABA2] }] } });
      case `GET ${WABA2}/phone_numbers`: return ok({ data: [{ id: PNID2, display_phone_number: '+91 90000 11111', verified_name: 'Balloons Unlimited', platform_type: 'CLOUD_API', status: 'CONNECTED', is_on_biz_app: false }] });
      case `GET ${WABA2}/subscribed_apps`: return ok({ data: [] });
      case `POST ${WABA2}/message_templates`: return ok({ id: '777000111', status: 'PENDING' });
      default: return ok(req.method === 'GET' ? { id: PNID2, display_phone_number: '+91 90000 11111', platform_type: 'CLOUD_API', status: 'CONNECTED' } : { success: true });
    }
  });
});

afterAll(async () => {
  // All suites share one test database: put the single default number back.
  await pool.query(`DELETE FROM conversations WHERE whatsapp_account_id IN (SELECT id FROM whatsapp_accounts WHERE phone_number_id = $1)`, [PNID2]);
  await pool.query(`DELETE FROM templates WHERE whatsapp_account_id IN (SELECT id FROM whatsapp_accounts WHERE phone_number_id = $1)`, [PNID2]);
  await pool.query(`UPDATE whatsapp_accounts SET is_primary = false WHERE phone_number_id = $1`, [PNID2]);
  await pool.query(`UPDATE whatsapp_accounts SET is_primary = true, bot_enabled = true, agent_instructions = NULL WHERE phone_number_id = $1`, [PNID]);
  await pool.query(`DELETE FROM whatsapp_accounts WHERE phone_number_id = $1`, [PNID2]);
  await pool.query(`UPDATE ai_agent_config SET is_enabled = false, base_url = NULL`);
  accountsSvc.clearRouteCache();
  await bus.stop(); await llm.close(); await graph.close(); await pool.end();
});

beforeEach(() => { graph.requests.length = 0; llm.reset(); });

describe('a second number', () => {
  test('connecting another number adds it; the first stays the default and keeps its chats', async () => {
    const res = await owner.post('/api/settings/whatsapp/embedded-signup', { code: 'one-time-code-456', mode: 'new' });
    expect(res.status).toBe(200);
    expect(res.body.account).toMatchObject({ phone_number_id: PNID2, is_primary: false, brand_name: 'Balloons Unlimited', status: 'connected' });

    const all = await owner.get('/api/settings/whatsapp');
    expect(all.body.accounts.map((a) => a.phone_number_id)).toEqual([PNID, PNID2]);
    expect(all.body.account.phone_number_id).toBe(PNID);                  // the default, for older screens
    expect(JSON.stringify(all.body)).not.toMatch(/EAAsecond|access_token_enc/);
    [first, second] = all.body.accounts;
    // Only this number's webhook is pointed here (never the app or the WhatsApp account).
    expect(graph.requests.some((r) => r.method === 'POST' && r.path.endsWith(`/${PNID2}`) && r.body?.webhook_configuration)).toBe(true);
  });

  test('each number gets its own chats, and replies go out from the number the customer wrote to', async () => {
    llm.script(say('Hi from Unlimited 🎈'), say('Hi from Buzz 🎈'));
    const phone = `9198711${String(Date.now()).slice(-5)}`;
    await postWebhook(inboundTo(PNID2, `wamid.SN-A${Date.now()}`, 'hi unlimited', phone, 'Priya'));
    await drain();
    await postWebhook(inboundTo(PNID, `wamid.SN-B${Date.now()}`, 'hi buzz', phone, 'Priya'));
    await drain();

    const convs = (await pool.query(
      `SELECT cv.id, cv.whatsapp_account_id FROM conversations cv JOIN contacts ct ON ct.id = cv.contact_id WHERE ct.phone = $1 ORDER BY cv.created_at`, [phone])).rows;
    expect(convs.map((c) => c.whatsapp_account_id)).toEqual([second.id, first.id]);   // one contact, two chats
    expect((await pool.query(`SELECT count(*)::int AS n FROM contacts WHERE phone = $1`, [phone])).rows[0].n).toBe(1);
    // Both chats can have their own open lead (one open lead per customer would refuse the second).
    const { id: tenantId } = await one(`SELECT tenant_id AS id FROM conversations WHERE id = $1`, [convs[0].id]);
    for (const c of convs) await leadsSvc.getOrCreate(tenantId, c.id);
    const leads = (await pool.query(`SELECT conversation_id FROM leads WHERE conversation_id = ANY($1) AND status NOT IN ('won','lost')`, [convs.map((c) => c.id)])).rows;
    expect(leads).toHaveLength(2);

    expect(sentFrom(PNID2).map((r) => r.body.text?.body)).toEqual(['Hi from Unlimited 🎈']);
    expect(sentFrom(PNID).map((r) => r.body.text?.body)).toEqual(['Hi from Buzz 🎈']);
    expect(sentFrom(PNID2)[0].auth).toBe(`Bearer ${TOKEN2}`);              // each number uses its own token
  });

  test('the AI speaks as the brand of the number, with that number\'s own instructions', async () => {
    const r = await owner.patch(`/api/settings/whatsapp/accounts/${second.id}`, {
      brand_name: 'Balloons Unlimited', short_code: 'bu', color: '#1d4ed8', agent_instructions: 'Our studio for this brand is in Kukatpally.',
    });
    expect(r.status).toBe(200);
    expect(r.body.account).toMatchObject({ short_code: 'BU', color: '#1d4ed8' });

    llm.script(say('Hello! 🎈'));
    await postWebhook(inboundTo(PNID2, `wamid.SN-C${Date.now()}`, 'price?', `9198712${String(Date.now()).slice(-5)}`, 'Ravi'));
    await drain();
    const prompt = llm.requests[0].body.messages[0].content;
    expect(prompt).toMatch(/assistant of \*\*Balloons Unlimited\*\*/);
    expect(prompt).not.toMatch(/BalloonsBuzz/);
    expect(prompt).toMatch(/Instructions for the Balloons Unlimited number[\s\S]*Kukatpally/);

    llm.reset();
    llm.script(say('Hello! 🎈'));
    await postWebhook(inboundTo(PNID, `wamid.SN-D${Date.now()}`, 'price?', `9198713${String(Date.now()).slice(-5)}`, 'Ravi'));
    await drain();
    expect(llm.requests[0].body.messages[0].content).toMatch(/assistant of \*\*BalloonsBuzz\*\*/);
    expect(llm.requests[0].body.messages[0].content).not.toMatch(/Kukatpally/);
  });

  test('the bot can be off for one number only', async () => {
    await owner.patch(`/api/settings/whatsapp/accounts/${second.id}`, { bot_enabled: false });
    llm.script(say('Buzz reply'));
    const phone = `9198714${String(Date.now()).slice(-5)}`;
    await postWebhook(inboundTo(PNID2, `wamid.SN-E${Date.now()}`, 'hello?', phone, 'Anu'));
    await postWebhook(inboundTo(PNID, `wamid.SN-F${Date.now()}`, 'hello?', phone, 'Anu'));
    await drain();
    expect(sentFrom(PNID2)).toHaveLength(0);                               // the team answers this number
    expect(sentFrom(PNID).map((r) => r.body.text?.body)).toEqual(['Buzz reply']);
    await owner.patch(`/api/settings/whatsapp/accounts/${second.id}`, { bot_enabled: true });
  });

  test('brand settings: unique short codes, default number, owners only', async () => {
    expect((await owner.patch(`/api/settings/whatsapp/accounts/${first.id}`, { short_code: 'BU' })).status).toBe(409);
    expect((await owner.patch(`/api/settings/whatsapp/accounts/${first.id}`, { color: 'pink' })).status).toBe(400);
    expect((await agent.patch(`/api/settings/whatsapp/accounts/${first.id}`, { brand_name: 'x' })).status).toBe(403);

    const made = await owner.patch(`/api/settings/whatsapp/accounts/${second.id}`, { is_default: true });
    expect(made.body.account.is_primary).toBe(true);
    expect((await one(`SELECT is_primary FROM whatsapp_accounts WHERE id = $1`, [first.id])).is_primary).toBe(false);
    await owner.patch(`/api/settings/whatsapp/accounts/${first.id}`, { is_default: true });
  });

  test('templates: each number submits its own copy, with its brand name and short code', async () => {
    const list = await owner.get('/api/templates');
    const bu = list.body.numbers.find((n) => n.id === second.id);
    expect(bu.recommended.map((r) => r.name)).toContain('bu_booking_confirmed');
    expect(bu.recommended.find((r) => r.name === 'bu_review_request').body).toMatch(/celebrating with Balloons Unlimited/);

    const res = await owner.post('/api/templates/recommended/bu_review_request', { account_id: second.id });
    expect(res.status).toBe(201);
    expect(res.body.template).toMatchObject({ name: 'bu_review_request', whatsapp_account_id: second.id });
    const sent = graph.requests.find((r) => r.path.endsWith(`/${WABA2}/message_templates`));
    expect(sent.body.components[0].text).toMatch(/Balloons Unlimited/);
    expect(sent.auth).toBe(`Bearer ${TOKEN2}`);
  });

  test('a test message goes out from the chosen number', async () => {
    const res = await owner.post('/api/settings/whatsapp/test-message', { phone: '+91 98765 00123', type: 'template', account_id: second.id });
    expect(res.status).toBe(202);
    await drain();
    expect(sentFrom(PNID2).map((r) => r.body.template?.name)).toEqual(['hello_world']);
    expect(sentFrom(PNID)).toHaveLength(0);
  });

  test('the test chat can play a customer of either brand', async () => {
    const start = await owner.post('/api/agent/sandbox/reset', {});
    expect(start.body.conversation.whatsapp_account_id).toBe(first.id);   // the default number
    const res = await owner.post('/api/agent/sandbox/reset', { whatsapp_account_id: second.id });
    expect(res.body.conversation).toMatchObject({ whatsapp_account_id: second.id, brand_name: 'Balloons Unlimited' });
    llm.script(say('Hi! 🎈'));
    await owner.post('/api/agent/sandbox/messages', { text: 'hi' });
    expect(llm.requests[0].body.messages[0].content).toMatch(/Balloons Unlimited/);
    expect(graph.requests.filter((r) => r.path.endsWith('/messages'))).toHaveLength(0);   // still never sent
    await owner.post('/api/agent/sandbox/reset', {});
  });

  test('disconnecting the default number makes another connected number the default', async () => {
    const res = await owner.del(`/api/settings/whatsapp/connection?account_id=${first.id}`);
    expect(res.status).toBe(200);
    expect(res.body.account).toMatchObject({ id: first.id, status: 'disconnected', is_primary: false });
    expect((await owner.get('/api/settings/whatsapp')).body.account.id).toBe(second.id);
    // put the first number back for the other suites
    const back = await owner.put('/api/settings/whatsapp', {
      account_id: first.id, display_phone: '+91 93925 34625', phone_number_id: PNID, waba_id: '2233445566', access_token: 'EAAui-saved-token-0123456789',
    });
    expect(back.status).toBe(200);
    accountsSvc.clearRouteCache();
    await owner.patch(`/api/settings/whatsapp/accounts/${first.id}`, { is_default: true });
    expect((await one(`SELECT status, is_primary FROM whatsapp_accounts WHERE id = $1`, [first.id]))).toMatchObject({ is_primary: true });
  });
});
