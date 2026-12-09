// Enquiry follow-ups: a plan of up to 5 messages ("after 1 day: template A, after 3 days: template B…").
// The team starts it on chosen enquiries from Contacts & Leads, or it starts by itself when an enquiry
// goes quiet. Each message is a pending follow-up; a reply from the customer cancels the rest, and a
// booked or lost enquiry gets nothing more.
const { query } = require('../db/pool');
const { badRequest } = require('../lib/errors');

const OPEN = ['new', 'qualifying', 'quoted', 'negotiating', 'stale'];
const DAY = 86_400_000;
const IST = 330 * 60_000;
const DEFAULT_PLAN = { steps: [{ days: 1, template: null }, { days: 3, template: null }, { days: 7, template: null }], auto_start: false };

async function getPlan(tenantId) {
  const { rows: [r] } = await query(`SELECT extra->'followup_plan' AS plan FROM business_settings WHERE tenant_id = $1`, [tenantId]);
  return { ...DEFAULT_PLAN, ...(r?.plan || {}) };
}

function checkSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 5) throw badRequest('Add 1 to 5 follow-up messages');
  let last = 0;
  return steps.map((s) => {
    const days = Number(s?.days);
    if (!Number.isInteger(days) || days < 1 || days > 60) throw badRequest('Days must be a whole number from 1 to 60');
    if (days <= last) throw badRequest('Each follow-up must come on a later day than the one before it');
    last = days;
    return { days, template: s.template ? String(s.template).slice(0, 512) : null };
  });
}

async function checkTemplates(tenantId, steps) {
  const names = [...new Set(steps.map((s) => s.template).filter(Boolean))];
  if (!names.length) return;
  const { rows } = await query(`SELECT DISTINCT name FROM templates WHERE tenant_id = $1 AND name = ANY($2::text[])`, [tenantId, names]);
  const known = new Set(rows.map((r) => r.name));
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length) throw badRequest(`Unknown template: ${unknown.join(', ')}`);
}

async function savePlan(tenantId, body) {
  const steps = checkSteps(body.steps);
  if (body.auto_start && steps.some((s) => !s.template)) throw badRequest('Choose a template for every message before starting follow-ups automatically');
  await checkTemplates(tenantId, steps);
  const plan = { steps, auto_start: !!body.auto_start, paused: (await getPlan(tenantId)).paused === true };
  const { rowCount } = await query(
    `UPDATE business_settings SET extra = coalesce(extra, '{}'::jsonb) || jsonb_build_object('followup_plan', $2::jsonb) WHERE tenant_id = $1`,
    [tenantId, JSON.stringify(plan)]);
  if (!rowCount) throw badRequest('Save Settings → Business first');
  return plan;
}

/** Messages go out between 10 am and 8 pm (IST): a time outside that moves to 10 am. */
function sendTime(at) {
  const ist = new Date(at.getTime() + IST);
  const h = ist.getUTCHours();
  if (h >= 10 && h < 20) return at;
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + (h >= 20 ? 1 : 0), 10, 0) - IST);
}

/** Pending follow-ups of these enquiries are cancelled. Returns how many. */
async function stop(tenantId, leadIds, reason = 'Stopped by the team') {
  const { rowCount } = await query(
    `UPDATE followups SET status = 'cancelled', cancelled_at = now(), cancel_reason = $3
      WHERE tenant_id = $1 AND lead_id = ANY($2::uuid[]) AND kind = 'enquiry_followup' AND status = 'pending'`, [tenantId, leadIds, reason]);
  return rowCount;
}

/**
 * Starts the follow-ups on these enquiries (any running ones are replaced).
 * @param {object} [o]
 * @param {number} [o.offsetDays] shifts every message (the automatic start counts from the last message, not from now)
 */
async function start(tenantId, leadIds, rawSteps, { offsetDays = 0, now = new Date() } = {}) {
  const steps = checkSteps(rawSteps);
  if (steps.some((s) => !s.template)) throw badRequest('Choose a template for every follow-up message');
  await checkTemplates(tenantId, steps);
  // eslint-disable-next-line global-require
  const { createFollowup } = require('../automations/automations.service');
  const { rows: leads } = await query(
    `SELECT l.id, l.status, l.contact_id, l.conversation_id, ct.opted_in, ct.name, ct.phone
       FROM leads l JOIN contacts ct ON ct.id = l.contact_id
      WHERE l.tenant_id = $1 AND l.id = ANY($2::uuid[]) AND l.deleted_at IS NULL AND ct.source <> 'sandbox'`, [tenantId, leadIds]);
  const result = { started: 0, skipped: [] };
  const run = now.getTime().toString(36);
  for (const l of leads) {
    const who = l.name || `+${l.phone}`;
    if (!OPEN.includes(l.status)) { result.skipped.push({ lead_id: l.id, name: who, reason: l.status === 'won' ? 'already booked' : 'enquiry is lost' }); continue; }
    if (l.opted_in === false) { result.skipped.push({ lead_id: l.id, name: who, reason: 'asked not to be messaged' }); continue; }
    if (!l.conversation_id) { result.skipped.push({ lead_id: l.id, name: who, reason: 'no WhatsApp chat' }); continue; }
    await stop(tenantId, [l.id], 'Replaced by a new follow-up plan');
    for (const [i, s] of steps.entries()) {
      const at = sendTime(new Date(now.getTime() + Math.max(0, s.days + offsetDays) * DAY));
      await createFollowup({
        tenantId, contactId: l.contact_id, conversationId: l.conversation_id, leadId: l.id, automationId: null, kind: 'enquiry_followup',
        key: `enquiry_followup:${l.id}:${run}:${i + 1}`, scheduledAt: at, cancelOnReply: true,
        content: { type: 'template', template: s.template, step: i + 1, of: steps.length, days: s.days },
      });
    }
    result.started += 1;
  }
  return result;
}

/**
 * Automatic start: enquiries where nobody has written for the first step's number of days, and
 * that haven't had follow-ups since the customer last wrote. The first message goes out now.
 */
async function autoStart(tenantId, plan) {
  if (!plan?.auto_start || plan.paused || !plan.steps?.length || plan.steps.some((s) => !s.template)) return 0;
  const first = Number(plan.steps[0].days);
  const { rows } = await query(
    `SELECT l.id FROM leads l JOIN conversations cv ON cv.id = l.conversation_id JOIN contacts ct ON ct.id = l.contact_id
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND l.status = ANY($2::text[]) AND NOT cv.is_sandbox AND ct.opted_in IS NOT FALSE
        AND cv.last_inbound_at IS NOT NULL
        AND cv.last_message_at <= now() - make_interval(days => $3) AND cv.last_message_at > now() - make_interval(days => $3) - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM followups f WHERE f.lead_id = l.id AND f.kind = 'enquiry_followup' AND f.created_at > cv.last_inbound_at)`,
    [tenantId, OPEN, first]);
  if (!rows.length) return 0;
  const r = await start(tenantId, rows.map((x) => x.id), plan.steps, { offsetDays: -first });
  return r.started;
}

/** Runs the automatic start for every tenant that switched it on. */
async function autoStartAll({ tenantId = null } = {}) {
  const { rows } = await query(
    `SELECT tenant_id, extra->'followup_plan' AS plan FROM business_settings
      WHERE ($1::uuid IS NULL OR tenant_id = $1) AND (extra->'followup_plan'->>'auto_start')::boolean IS TRUE`, [tenantId]);
  let n = 0;
  for (const r of rows) n += await autoStart(r.tenant_id, r.plan);
  return n;
}

module.exports = { getPlan, savePlan, start, stop, autoStart, autoStartAll, sendTime, OPEN, DEFAULT_PLAN };
