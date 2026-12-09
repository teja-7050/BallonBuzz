// Drip campaigns (enquiry follow-ups and birthday messages): progress per campaign and per customer,
// and Pause / Resume / Stop. Paused: nothing new starts and waiting messages are held (not lost);
// Resume sends what fell due meanwhile. Stop: everything waiting is cancelled and the campaign is off.
const { query } = require('../db/pool');
const { badRequest } = require('../lib/errors');
const { enqueue } = require('../queue/jobs');

const CAMPAIGNS = {
  enquiry_followup: { name: 'Enquiry follow-ups', setting: 'followup_plan', onFlag: 'auto_start' },
  birthday_drip: { name: 'Birthday messages', setting: 'birthday_plan', onFlag: 'enabled' },
};
const NOT_INTERESTED = 'customer said not interested';

function campaign(kind) {
  const c = CAMPAIGNS[kind];
  if (!c) throw badRequest('Unknown campaign');
  return c;
}

async function planOf(tenantId, kind) {
  const { rows: [r] } = await query(`SELECT extra->$2 AS plan FROM business_settings WHERE tenant_id = $1`, [tenantId, campaign(kind).setting]);
  return r?.plan || {};
}

async function setPlan(tenantId, kind, patch) {
  await query(
    `UPDATE business_settings SET extra = coalesce(extra, '{}'::jsonb)
       || jsonb_build_object($2::text, coalesce(extra->$2, '{}'::jsonb) || $3::jsonb) WHERE tenant_id = $1`,
    [tenantId, campaign(kind).setting, JSON.stringify(patch)]);
}

async function isPaused(tenantId, kind) {
  if (!CAMPAIGNS[kind]) return false;
  return (await planOf(tenantId, kind)).paused === true;
}

async function overview(tenantId) {
  const out = [];
  for (const [kind, c] of Object.entries(CAMPAIGNS)) {
    const plan = await planOf(tenantId, kind);
    const { rows: [s] } = await query(
      `WITH f AS (SELECT f.*, m.status AS msg_status FROM followups f LEFT JOIN messages m ON m.id = f.message_id
                   JOIN contacts ct ON ct.id = f.contact_id WHERE f.tenant_id = $1 AND f.kind = $2 AND ct.source <> 'sandbox')
       SELECT count(DISTINCT contact_id)::int AS people,
              count(DISTINCT contact_id) FILTER (WHERE status = 'pending')::int AS in_progress,
              count(*) FILTER (WHERE status = 'pending')::int AS waiting,
              min(scheduled_at) FILTER (WHERE status = 'pending') AS next_at,
              count(*) FILTER (WHERE status = 'sent')::int AS sent,
              count(*) FILTER (WHERE status = 'sent' AND msg_status = 'read')::int AS read,
              count(*) FILTER (WHERE status = 'sent' AND msg_status = 'failed')::int AS failed,
              count(DISTINCT contact_id) FILTER (WHERE status = 'sent' AND EXISTS (
                SELECT 1 FROM messages x WHERE x.contact_id = f.contact_id AND x.direction = 'inbound' AND x.created_at > f.sent_at))::int AS replied,
              count(DISTINCT contact_id) FILTER (WHERE cancel_reason = $3)::int AS not_interested,
              count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
              count(DISTINCT lead_id) FILTER (WHERE status = 'sent' AND EXISTS (SELECT 1 FROM leads l WHERE l.id = f.lead_id AND l.status = 'won'))::int AS booked
         FROM f`, [tenantId, kind, NOT_INTERESTED]);
    out.push({ kind, name: c.name, on: plan[c.onFlag] === true, paused: plan.paused === true, ...s });
  }
  return out;
}

async function recipients(tenantId, kind, { filter = 'all' } = {}) {
  campaign(kind);
  const { rows } = await query(
    `WITH g AS (
       SELECT f.contact_id, count(*)::int AS total, count(*) FILTER (WHERE f.status = 'sent')::int AS sent,
              count(*) FILTER (WHERE f.status = 'pending')::int AS waiting,
              min(f.scheduled_at) FILTER (WHERE f.status = 'pending') AS next_at,
              min(f.sent_at) AS first_sent_at, max(f.sent_at) AS last_sent_at, max(f.created_at) AS started_at,
              bool_or(f.cancel_reason = $3) AS not_interested,
              (array_agg(f.conversation_id ORDER BY f.created_at DESC))[1] AS conversation_id,
              (array_agg(coalesce(f.cancel_reason, '') ORDER BY f.updated_at DESC) FILTER (WHERE f.status IN ('cancelled','skipped')))[1] AS last_reason
         FROM followups f WHERE f.tenant_id = $1 AND f.kind = $2 GROUP BY f.contact_id)
     SELECT g.*, ct.name AS contact_name, ct.phone AS contact_phone,
            EXISTS (SELECT 1 FROM messages x WHERE x.contact_id = g.contact_id AND x.direction = 'inbound' AND x.created_at > g.first_sent_at) AS replied
       FROM g JOIN contacts ct ON ct.id = g.contact_id
      WHERE ct.source <> 'sandbox' AND ($4 = 'all' OR ($4 = 'active' AND g.waiting > 0))
      ORDER BY (g.waiting > 0) DESC, g.next_at ASC NULLS LAST, g.started_at DESC LIMIT 300`, [tenantId, kind, NOT_INTERESTED, filter]);
  return rows.map((r) => ({
    ...r,
    state: r.not_interested ? 'not_interested' : r.waiting > 0 ? 'in_progress' : r.replied ? 'replied' : r.sent === r.total ? 'completed' : 'stopped',
  }));
}

async function pause(tenantId, kind) {
  await setPlan(tenantId, kind, { paused: true });
}

/** Resume: messages that fell due while paused go out now (between 10 am and 8 pm). */
async function resume(tenantId, kind) {
  campaign(kind);
  await setPlan(tenantId, kind, { paused: false });
  // eslint-disable-next-line global-require
  const { sendTime } = require('./plan.service');
  const { rows } = await query(`SELECT id, scheduled_at FROM followups WHERE tenant_id = $1 AND kind = $2 AND status = 'pending'`, [tenantId, kind]);
  const now = new Date();
  for (const f of rows) {
    const at = new Date(f.scheduled_at) > now ? new Date(f.scheduled_at) : sendTime(now);
    await enqueue({ tenantId, name: 'send_followup', payload: { followup_id: f.id }, runAt: at, uniqueKey: `followup:${f.id}:resume:${now.getTime()}` });
  }
  return rows.length;
}

/** Stop: cancel everything waiting and switch the campaign off. */
async function stop(tenantId, kind, reason = 'campaign stopped by the team') {
  const c = campaign(kind);
  await setPlan(tenantId, kind, { paused: false, [c.onFlag]: false });
  const { rowCount } = await query(
    `UPDATE followups SET status = 'cancelled', cancelled_at = now(), cancel_reason = $3 WHERE tenant_id = $1 AND kind = $2 AND status = 'pending'`,
    [tenantId, kind, reason]);
  return rowCount;
}

async function stopFor(tenantId, kind, contactId) {
  campaign(kind);
  const { rowCount } = await query(
    `UPDATE followups SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'stopped by the team'
      WHERE tenant_id = $1 AND kind = $2 AND contact_id = $3 AND status = 'pending'`, [tenantId, kind, contactId]);
  if (kind === 'birthday_drip') {
    await query(`UPDATE birthdays SET status = 'stopped', stopped_reason = 'Stopped by the team', stopped_at = now()
                  WHERE tenant_id = $1 AND contact_id = $2 AND status = 'active'`, [tenantId, contactId]);
  }
  return rowCount;
}

module.exports = { CAMPAIGNS, overview, recipients, pause, resume, stop, stopFor, isPaused };
