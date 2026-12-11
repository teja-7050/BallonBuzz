// Flows: the canvas checks, triggers, button taps, questions, retries, waits, tags, conditions,
// handing over to the AI or the team, starting from the inbox and the test chat.
const { pool, signedIn } = require('./helpers');
const { startMockGraph } = require('./mock-graph');
const { postWebhook, inboundText, envelope, ensureAccount, ts } = require('./wa-helpers');
const { createWorker } = require('../src/queue/worker-loop');
const handlers = require('../src/queue/handlers');
const bus = require('../src/realtime/bus');
const graph = require('../src/flows/graph');
const engine = require('../src/flows/engine');

let mock; let owner; let agent; let worker; let tenantId;
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const drain = () => worker.drain({ timeoutMs: 30_000 });
let seq = 0;

async function customer(name, first = 'Hello there') {
  seq += 1;
  const phone = `9196${String(Date.now()).slice(-6)}${String(seq).padStart(2, '0')}`.slice(0, 12);
  await postWebhook(inboundText(`wamid.FL${Date.now()}${seq}`, first, phone, name));
  await drain();
  const r = await one(`SELECT ct.id AS contact_id, cv.id AS conversation_id, ct.phone FROM contacts ct JOIN conversations cv ON cv.contact_id = ct.id WHERE ct.phone = $1`, [phone]);
  return { ...r, name };
}
const say = async (c, text) => { await postWebhook(inboundText(`wamid.FLS${Date.now()}${++seq}`, text, c.phone, c.name)); await drain(); };
const tap = async (c, id, title) => {
  await postWebhook(envelope({ contacts: [{ profile: { name: c.name }, wa_id: c.phone }],
    messages: [{ from: c.phone, id: `wamid.FLT${Date.now()}${++seq}`, timestamp: ts(), type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title } } }] }));
  await drain();
};
const sent = (c) => all(
  `SELECT payload->'send'->>'type' AS type, payload->'send'->'content' AS content, body, sender_type FROM messages
    WHERE conversation_id = $1 AND direction = 'outbound' ORDER BY created_at, id`, [c.conversation_id]);
const run = (c) => one(`SELECT * FROM flow_runs WHERE conversation_id = $1 ORDER BY started_at DESC LIMIT 1`, [c.conversation_id]);
const aiJobs = (c) => one(`SELECT count(*)::int AS n FROM jobs WHERE name = 'ai_reply' AND payload->>'conversation_id' = $1`, [c.conversation_id]).then((r) => r.n);

async function makeFlow(body, { activate = true } = {}) {
  const created = await owner.post('/api/flows', {});
  expect(created.status).toBe(201);
  const saved = await owner.put(`/api/flows/${created.body.flow.id}`, body);
  if (saved.status !== 200) throw new Error(`save failed: ${JSON.stringify(saved.body)}`);
  if (activate) {
    const on = await owner.post(`/api/flows/${created.body.flow.id}/status`, { status: 'active' });
    if (on.status !== 200) throw new Error(`activate failed: ${JSON.stringify(on.body)}`);
  }
  return saved.body.flow;
}
const nodes = (...list) => ({ nodes: list.map((n, i) => ({ x: i * 300, y: 0, config: {}, ...n })) });

beforeAll(async () => {
  mock = await startMockGraph(Number(process.env.GRAPH_MOCK_PORT));
  owner = await signedIn('owner');
  agent = await signedIn('agent');
  ({ id: tenantId } = await one(`SELECT id FROM tenants WHERE slug = 'balloonsbuzz'`));
  await ensureAccount(owner);
  worker = createWorker({ handlers, concurrency: 4, pollMs: 50 });
});
afterAll(async () => {
  await pool.query(`DELETE FROM flows WHERE tenant_id = $1`, [tenantId]);
  await bus.stop(); await mock.close(); await pool.end();
});
beforeEach(() => mock.reset());

describe('flow checks (before a flow can be switched on)', () => {
  test('missing pieces, long button labels, broken arrows, unreachable steps and endless loops', () => {
    const issues = graph.validate({
      trigger_type: 'keyword', trigger_config: { keywords: [] },
      graph: nodes(
        { key: 'start', type: 'start', config: { next: 'm' } },
        { key: 'm', type: 'buttons', config: { text: 'Pick', buttons: [{ id: 'a', title: 'This label is far too long', next: 'gone' }, { id: 'b', title: 'Ok' }] } },
        { key: 'x', type: 'message', config: { text: 'Loop', next: 'y' } },
        { key: 'y', type: 'tag', config: { tag: 'vip', next: 'x' } },
        { key: 'q', type: 'question', config: { text: 'Name?', save_as: 'Bad Name' } },
      ),
    });
    const msgs = issues.map((i) => `${i.severity}: ${i.message}`);
    expect(msgs).toEqual(expect.arrayContaining([
      'error: Add at least one keyword that starts this flow',
      'error: Buttons: "This label is far too long" is longer than 20 characters',
      'error: Buttons: an arrow points to a step that was deleted',
      'warning: Buttons: "Ok" not connected; choosing it ends the flow',
      'error: Ask a question: name the answer (small letters, numbers and _ , e.g. event_date)',
      'warning: Send message: not connected to the flow, so it never runs',
    ]));
    expect(msgs.some((m) => /loop forever/.test(m))).toBe(true);
    // A menu that leads back to itself is fine: it waits for the customer each time.
    expect(graph.validate({ trigger_type: 'manual', graph: nodes(
      { key: 'start', type: 'start', config: { next: 'm' } },
      { key: 'm', type: 'buttons', config: { text: 'Pick', buttons: [{ id: 'a', title: 'Again', next: 'm2' }] } },
      { key: 'm2', type: 'message', config: { text: 'Once more', next: 'm' } },
    ) }).filter((i) => i.severity === 'error')).toEqual([]);
  });

  test('arrows are moved by connect(); text fills in names and saved answers', () => {
    const n = { key: 'm', type: 'buttons', config: { buttons: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] } };
    const c = graph.connect(n, 'button:b', 'next1');
    expect(graph.outputs({ ...n, config: c }).map((o) => [o.id, o.target])).toEqual([['button:a', null], ['button:b', 'next1']]);
    expect(graph.connect({ type: 'condition', config: {} }, 'no', 'z')).toEqual({ no: 'z' });
    expect(graph.fill('Hi {{first_name}}, event on {{event_date}}{{unknown}}!', { first_name: 'Kavya', event_date: '25 Dec' })).toBe('Hi Kavya, event on 25 Dec!');
  });

  test('the API: starters, checks on save, switching on, keyword clashes, edit conflicts, permissions', async () => {
    const opts = await owner.get('/api/flows/options');
    expect(opts.body.starters.map((s) => s.key)).toEqual(['blank', 'welcome_menu']);
    const menu = await owner.post('/api/flows', { starter: 'welcome_menu' });
    expect(menu.status).toBe(201);
    expect(menu.body.flow.issues.filter((i) => i.severity === 'error')).toEqual([]);

    const blank = (await owner.post('/api/flows', { name: 'Draft' })).body.flow;
    expect(blank.issues.map((i) => i.message)).toContain('Connect the Start step to the first step');
    const refused = await owner.post(`/api/flows/${blank.id}/status`, { status: 'active' });
    expect(refused.status).toBe(400);

    expect((await owner.post(`/api/flows/${menu.body.flow.id}/status`, { status: 'active' })).status).toBe(200);
    // A live flow can't be saved broken.
    const broken = await owner.put(`/api/flows/${menu.body.flow.id}`, { graph: nodes({ key: 'start', type: 'start' }) });
    expect(broken.status).toBe(400);
    // Two people editing: the older copy is refused.
    const fresh = (await owner.get(`/api/flows/${menu.body.flow.id}`)).body.flow;
    expect((await owner.put(`/api/flows/${fresh.id}`, { name: 'Welcome menu 2', version: fresh.version })).status).toBe(200);
    expect((await owner.put(`/api/flows/${fresh.id}`, { name: 'Stale edit', version: fresh.version })).status).toBe(409);
    // The same keyword in another live flow.
    const copy = (await owner.post(`/api/flows/${fresh.id}/duplicate`, {})).body.flow;
    expect(copy.status).toBe('draft');
    const clash = await owner.post(`/api/flows/${copy.id}/status`, { status: 'active' });
    expect(clash.status).toBe(409);
    expect(clash.body.error).toMatch(/same keyword/);
    // A live flow can't be deleted; agents can't edit flows.
    expect((await owner.del(`/api/flows/${fresh.id}`)).status).toBe(409);
    expect((await agent.put(`/api/flows/${copy.id}`, { name: 'x' })).status).toBe(403);
    expect((await owner.del(`/api/flows/${copy.id}`)).status).toBe(204);
    await owner.post(`/api/flows/${fresh.id}/status`, { status: 'paused' });
    await owner.del(`/api/flows/${fresh.id}`);
    await owner.del(`/api/flows/${blank.id}`);
  });
});

describe('running flows in chats', () => {
  let menu;
  beforeAll(async () => {
    const created = (await owner.post('/api/flows', { starter: 'welcome_menu' })).body.flow;
    await owner.post(`/api/flows/${created.id}/status`, { status: 'active' });
    menu = created;
  });

  test('keyword → buttons; a tap → questions; answers are saved; the AI takes over at the end (and stays quiet before)', async () => {
    const c = await customer('Kavya Rao');
    const aiBefore = await aiJobs(c);
    await say(c, 'Menu!');
    let out = await sent(c);
    expect(out.at(-1).type).toBe('buttons');
    expect(out.at(-1).content.text).toBe('Hello Kavya 🎈 Welcome to BalloonsBuzz! What are you celebrating?');
    expect(out.at(-1).content.buttons.map((b) => b.id)).toEqual(['f:menu:b1', 'f:menu:b2', 'f:menu:b3']);
    expect(mock.requests.find((r) => r.body?.type === 'interactive').body.interactive.action.buttons[0].reply).toEqual({ id: 'f:menu:b1', title: 'Birthday' });
    expect(await aiJobs(c)).toBe(aiBefore);   // the flow answered, not the AI
    // the inbox shows the buttons and that a flow sent it, but not what went to Meta
    const shown = (await owner.get(`/api/conversations/${c.conversation_id}/messages`)).body.messages.at(-1);
    expect(shown.payload).toEqual({ send_type: 'buttons', options: ['Birthday', 'Other occasion', 'Talk to the team'], flow: true });

    await tap(c, 'f:menu:b1', 'Birthday');
    out = await sent(c);
    expect(out.at(-1)).toMatchObject({ type: 'text', body: 'When is the event? Please share the date.', sender_type: 'bot' });
    await say(c, '25 December');
    await say(c, 'Kondapur');
    const r = await run(c);
    expect(r).toMatchObject({ status: 'handed_to_ai', end_reason: 'Handed to the AI' });
    expect(r.vars).toMatchObject({ event_date: '25 December', area: 'Kondapur' });
    expect(await aiJobs(c)).toBe(aiBefore + 1);   // the AI answers the last message right away
    const steps = (await all(`SELECT type, node FROM flow_run_events WHERE run_id = $1 AND type IN ('step','chose','saved') ORDER BY id`, [r.id])).map((e) => `${e.type}:${e.node}`);
    expect(steps).toEqual(['step:start', 'step:menu', 'chose:menu', 'step:date', 'saved:date', 'step:area', 'saved:area', 'step:ai']);

    const stats = (await owner.get(`/api/flows/${menu.id}`)).body.flow;
    expect(stats.reached).toMatchObject({ start: 1, menu: 1, date: 1, area: 1, ai: 1 });
    expect(stats.stats).toMatchObject({ runs: 1, handed_to_ai: 1 });
  });

  test('typed answers pick options (by text or number); a wrong answer is asked again once, then the AI replies', async () => {
    const c = await customer('Number Nikhil');
    await say(c, 'menu');
    await say(c, '2');                                   // "Other occasion"
    expect((await sent(c)).at(-1).body).toMatch(/^Lovely! Which occasion/);
    await say(c, 'Anniversary');
    await say(c, '12 Jan');
    expect((await sent(c)).at(-1).body).toBe('And which area is the venue in?');

    const d = await customer('Wrong Wanda');
    await say(d, 'menu');
    const before = await aiJobs(d);
    await say(d, 'how much does it cost?');
    const again = (await sent(d)).at(-1);
    expect(again.type).toBe('buttons');
    expect(again.content.text).toMatch(/^Please tap one of the options below 👇\n\nHello Wrong/);
    expect(await aiJobs(d)).toBe(before);
    await say(d, 'just tell me the price');
    expect(await run(d)).toMatchObject({ status: 'handed_to_ai', end_reason: 'The customer answered something else; the AI replies' });
    expect(await aiJobs(d)).toBe(before + 1);
  });

  test('"Talk to the team": the chat goes to a person (team alerted) and the flow ends', async () => {
    const c = await customer('Team Tara');
    await say(c, 'menu');
    await tap(c, 'f:menu:b3', 'Talk to the team');
    expect((await sent(c)).at(-1).body).toBe('Sure, our team will reply to you here shortly 🙏');
    expect(await one(`SELECT handling_mode, needs_human, handover_reason FROM conversations WHERE id = $1`, [c.conversation_id]))
      .toEqual({ handling_mode: 'human', needs_human: true, handover_reason: 'Customer chose "Talk to the team" in the welcome menu' });
    expect((await run(c)).status).toBe('handed_to_team');
    expect(await one(`SELECT count(*)::int AS n FROM jobs WHERE name = 'staff_alert' AND payload->>'conversation_id' = $1`, [c.conversation_id])).toEqual({ n: 1 });
  });

  test('a team member taking over stops the flow; a stale flow times out; the inbox shows and stops runs', async () => {
    const c = await customer('Takeover Tom');
    await say(c, 'menu');
    const live = await owner.get(`/api/flows/conversation/${c.conversation_id}`);
    expect(live.body.run).toMatchObject({ flow_name: 'Welcome menu', status: 'active', step: 'Buttons' });
    expect(live.body.flows.map((f) => f.name)).toContain('Welcome menu');
    await owner.post(`/api/conversations/${c.conversation_id}/takeover`, {});
    await say(c, 'Birthday');
    expect(await run(c)).toMatchObject({ status: 'stopped', end_reason: 'A team member has the chat' });

    const d = await customer('Slow Sam');
    await say(d, 'menu');
    await pool.query(`UPDATE flow_runs SET last_step_at = now() - interval '25 hours' WHERE conversation_id = $1`, [d.conversation_id]);
    const before = await aiJobs(d);
    await say(d, 'Birthday');
    expect((await run(d))).toMatchObject({ status: 'timed_out', end_reason: 'No answer within 24 hours' });
    expect(await aiJobs(d)).toBe(before + 1);

    const e = await customer('Stop Stella');
    await say(e, 'menu');
    const r = await run(e);
    expect((await owner.post(`/api/flows/runs/${r.id}/stop`, {})).body).toEqual({ stopped: true });
    expect((await run(e))).toMatchObject({ status: 'stopped', end_reason: expect.stringMatching(/^Stopped by /) });
    expect((await owner.get(`/api/flows/runs/${r.id}/events`)).body.events.map((x) => x.type)).toEqual(['started', 'step', 'step', 'sent', 'stopped']);
  });

  afterAll(async () => {
    await owner.post(`/api/flows/${menu.id}/status`, { status: 'paused' });
  });
});

describe('more steps and triggers', () => {
  test('team start from the inbox: tag, condition, list, wait (resumes later) and a closing message', async () => {
    const flow = await makeFlow({
      name: 'VIP check', trigger_type: 'manual',
      graph: nodes(
        { key: 'start', type: 'start', config: { next: 'tag' } },
        { key: 'tag', type: 'tag', config: { action: 'add', tag: 'VIP', next: 'cond' } },
        { key: 'cond', type: 'condition', config: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }], yes: 'pick', no: 'bye' } },
        { key: 'pick', type: 'list', config: { text: 'Pick a package', button: 'See packages', save_as: 'package',
          rows: [{ id: 'r1', title: 'Single frame', description: 'From ₹4,000', next: 'wait' }, { id: 'r2', title: 'Two frames', next: 'wait' }] } },
        { key: 'wait', type: 'wait', config: { amount: 2, unit: 'hours', next: 'bye' } },
        { key: 'bye', type: 'end', config: { text: 'Thanks {{first_name}}, noted: {{package}} ✅' } },
      ),
    });
    const c = await customer('Vip Vani');
    const r = await agent.post(`/api/flows/${flow.id}/start`, { conversation_id: c.conversation_id });
    expect(r.status).toBe(200);
    const list = (await sent(c)).at(-1);
    expect(list.type).toBe('list');
    expect(list.content.sections[0].rows).toEqual([
      { id: 'f:pick:r1', title: 'Single frame', description: 'From ₹4,000' }, { id: 'f:pick:r2', title: 'Two frames' }]);
    expect(await one(`SELECT count(*)::int AS n FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = $1 AND lower(t.name) = 'vip'`, [c.contact_id])).toEqual({ n: 1 });

    await postWebhook(envelope({ contacts: [{ profile: { name: c.name }, wa_id: c.phone }],
      messages: [{ from: c.phone, id: `wamid.FLL${Date.now()}`, timestamp: ts(), type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'f:pick:r2', title: 'Two frames' } } }] }));
    await drain();
    const waiting = await run(c);
    expect(waiting).toMatchObject({ status: 'waiting', current_node: 'wait' });
    expect(new Date(waiting.wake_at).getTime()).toBeGreaterThan(Date.now() + 110 * 60_000);
    // The customer writes during the wait: the AI answers as usual.
    const before = await aiJobs(c);
    await say(c, 'ok thanks');
    expect(await aiJobs(c)).toBe(before + 1);
    // Two hours later
    await pool.query(`UPDATE jobs SET run_at = now() WHERE name = 'flow_resume' AND payload->>'run_id' = $1`, [waiting.id]);
    await drain();
    expect((await sent(c)).at(-1).body).toBe('Thanks Vip, noted: Two frames ✅');
    expect(await run(c)).toMatchObject({ status: 'completed', end_reason: 'Reached an End step', started_by: 'team' });
    await owner.post(`/api/flows/${flow.id}/status`, { status: 'paused' });
  });

  test('a flow can\'t be started when the 24-hour window is closed unless it opens with a template', async () => {
    const flow = await makeFlow({
      name: 'Window', trigger_type: 'manual',
      graph: nodes({ key: 'start', type: 'start', config: { next: 'hi' } }, { key: 'hi', type: 'message', config: { text: 'Hi again' } }),
    });
    const c = await customer('Old Olga');
    await pool.query(`UPDATE conversations SET last_inbound_at = now() - interval '2 days' WHERE id = $1`, [c.conversation_id]);
    const before = (await sent(c)).length;
    const r = await owner.post(`/api/flows/${flow.id}/start`, { conversation_id: c.conversation_id });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/24-hour reply window is closed/);
    expect((await sent(c)).length).toBe(before);
    expect(await one(`SELECT count(*)::int AS n FROM flow_runs WHERE conversation_id = $1`, [c.conversation_id])).toEqual({ n: 0 });
    await owner.post(`/api/flows/${flow.id}/status`, { status: 'paused' });
  });

  test('template button and first-message triggers; once per customer; a number answer and saving the name', async () => {
    const tb = await makeFlow({
      name: 'Show designs', trigger_type: 'template_button', trigger_config: { buttons: ['Yes, show designs'] },
      graph: nodes(
        { key: 'start', type: 'start', config: { next: 'budget' } },
        { key: 'budget', type: 'question', config: { text: 'What budget do you have in mind (₹)?', save_as: 'budget', expect: 'number', next: 'cond' } },
        { key: 'cond', type: 'condition', config: { rules: [{ field: 'var', var: 'budget', op: 'gt', value: '10000' }], yes: 'big', no: 'small' } },
        { key: 'big', type: 'end', config: { text: 'Great, premium designs coming up' } },
        { key: 'small', type: 'end', config: { text: 'Great, budget designs coming up' } },
      ),
    });
    const c = await customer('Button Bina');
    await postWebhook(envelope({ contacts: [{ profile: { name: c.name }, wa_id: c.phone }],
      messages: [{ from: c.phone, id: `wamid.FLB${Date.now()}`, timestamp: ts(), type: 'button', button: { text: 'Yes, show designs', payload: 'Yes, show designs' } }] }));
    await drain();
    expect((await sent(c)).at(-1).body).toBe('What budget do you have in mind (₹)?');
    await say(c, 'not sure');
    expect((await sent(c)).at(-1).body).toBe('Please reply with a number.\n\nWhat budget do you have in mind (₹)?');
    await say(c, 'around 12,000');
    expect((await sent(c)).at(-1).body).toBe('Great, premium designs coming up');
    expect((await run(c)).vars.budget).toBe('12000');
    await owner.post(`/api/flows/${tb.id}/status`, { status: 'paused' });

    const fm = await makeFlow({
      name: 'Greeting', trigger_type: 'first_message', trigger_config: { once_per_contact: true },
      graph: nodes(
        { key: 'start', type: 'start', config: { next: 'name' } },
        { key: 'name', type: 'question', config: { text: 'Welcome! May I know your name?', save_as: 'given_name', save_to_name: true, next: 'ai' } },
        { key: 'ai', type: 'ai', config: { reply_now: false } },
      ),
    });
    const d = await customer('wa profile', 'hi');
    expect((await sent(d)).at(-1).body).toBe('Welcome! May I know your name?');
    expect(await aiJobs(d)).toBe(0);
    await say(d, 'Deepa Reddy');
    expect(await one(`SELECT name FROM contacts WHERE id = $1`, [d.contact_id])).toEqual({ name: 'Deepa Reddy' });
    expect(await run(d)).toMatchObject({ status: 'handed_to_ai' });
    expect(await aiJobs(d)).toBe(0);   // reply_now off: the AI waits for the next message
    await say(d, 'I need a decoration');
    expect(await aiJobs(d)).toBe(1);
    expect(await one(`SELECT count(*)::int AS n FROM flow_runs WHERE conversation_id = $1`, [d.conversation_id])).toEqual({ n: 1 });
    await owner.post(`/api/flows/${fm.id}/status`, { status: 'paused' });
  });

  test('the test chat runs a draft flow; tapping an option is typed as its title', async () => {
    const flow = await makeFlow({
      name: 'Test me', trigger_type: 'manual',
      graph: nodes(
        { key: 'start', type: 'start', config: { next: 'm' } },
        { key: 'm', type: 'buttons', config: { text: 'Choose', buttons: [{ id: 'a', title: 'Photos', next: 'w' }] } },
        { key: 'w', type: 'wait', config: { amount: 3, unit: 'days', next: 'e' } },
        { key: 'e', type: 'end', config: { text: 'Done (waits are skipped in the test chat)' } },
      ),
    }, { activate: false });
    await owner.post('/api/agent/sandbox/reset', {});
    const r = await owner.post(`/api/flows/${flow.id}/test`, {});
    expect(r.status).toBe(200);
    const res = await owner.post('/api/agent/sandbox/messages', { text: 'Photos' });
    expect(res.body.result).toMatchObject({ outcome: 'flow' });
    const state = (await owner.get('/api/agent/sandbox')).body;
    expect(state.messages.filter((m) => m.direction === 'outbound').map((m) => m.body)).toEqual(['Choose', 'Done (waits are skipped in the test chat)']);
    // Test runs don't count in the flow's numbers.
    expect((await owner.get(`/api/flows/${flow.id}`)).body.flow.stats).toBeNull();
  });
});

describe('engine helpers', () => {
  test('matching replies and parsing answers', () => {
    const flow = { graph: { nodes: [
      { key: 'm', type: 'buttons', config: { buttons: [{ id: 'a', title: 'Birthday', next: 'x' }, { id: 'b', title: 'Other' }] } },
      { key: 'old', type: 'list', config: { rows: [{ id: 'r', title: 'Back to menu', next: 'm' }] } },
    ] } };
    const m = flow.graph.nodes[0];
    expect(engine.matchChoice(flow, m, { text: ' birthday!! ' }).option.id).toBe('a');
    expect(engine.matchChoice(flow, m, { text: '2' }).option.id).toBe('b');
    expect(engine.matchChoice(flow, m, { text: '3' })).toBeNull();
    expect(engine.matchChoice(flow, m, { text: 'Back to menu', payload: { id: 'f:old:r' } }).node.key).toBe('old');
    expect(engine.parseAnswer('number', { text: '₹1,50,000 approx' })).toBe('150000');
    expect(engine.parseAnswer('photo', { type: 'text', text: 'here' })).toBeNull();
    expect(engine.parseAnswer('location', { type: 'location', text: null, payload: { latitude: 17.4, longitude: 78.3 } })).toBe('17.4,78.3');
  });
});
