// Birthdays: every birthday enquiry is saved (customer, phone, whose birthday, date). In the following
// years a drip of WhatsApp templates goes out before the birthday (e.g. 10 and 5 days before) and a
// birthday wish on the day; then it stops. "Not interested" stops it for good.
const { query } = require('../db/pool');
const { badRequest, notFound } = require('../lib/errors');
const { sendTime } = require('../followups/plan.service');

const DAY = 86_400_000;
const IST = 330 * 60_000;
const DEFAULT_PLAN = {
  enabled: false,
  steps: [{ days_before: 10, template: null }, { days_before: 5, template: null }, { days_before: 0, template: null }],
};

const todayIST = (now = new Date()) => new Date(now.getTime() + IST).toISOString().slice(0, 10);
const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** The next birthday on or after today: {date, year, days}. 29 Feb falls on 28 Feb in other years. */
function nextBirthday(month, day, now = new Date()) {
  const today = todayIST(now);
  const y0 = Number(today.slice(0, 4));
  for (const y of [y0, y0 + 1]) {
    const d = month === 2 && day === 29 && !leap(y) ? 28 : day;
    const date = iso(y, month, d);
    if (date >= today) return { date, year: y, days: Math.round((Date.parse(date) - Date.parse(today)) / DAY) };
  }
  return null;
}

// ── the drip plan ────────────────────────────────────────────────
async function getPlan(tenantId) {
  const { rows: [r] } = await query(`SELECT extra->'birthday_plan' AS plan FROM business_settings WHERE tenant_id = $1`, [tenantId]);
  return { ...DEFAULT_PLAN, ...(r?.plan || {}) };
}

function checkSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 5) throw badRequest('Add 1 to 5 birthday messages');
  let prev = Infinity;
  return steps.map((s) => {
    const d = Number(s?.days_before);
    if (!Number.isInteger(d) || d < 0 || d > 30) throw badRequest('Days before the birthday must be a whole number from 0 to 30');
    if (d >= prev) throw badRequest('Each message must come closer to the birthday than the one before it');
    prev = d;
    return { days_before: d, template: s.template ? String(s.template).slice(0, 512) : null };
  });
}

async function savePlan(tenantId, body) {
  const steps = checkSteps(body.steps);
  if (body.enabled && steps.some((s) => !s.template)) throw badRequest('Choose a template for every message before switching the birthday messages on');
  const names = [...new Set(steps.map((s) => s.template).filter(Boolean))];
  if (names.length) {
    const { rows } = await query(`SELECT DISTINCT name FROM templates WHERE tenant_id = $1 AND name = ANY($2::text[])`, [tenantId, names]);
    const unknown = names.filter((n) => !rows.some((r) => r.name === n));
    if (unknown.length) throw badRequest(`Unknown template: ${unknown.join(', ')}`);
  }
  const plan = { enabled: !!body.enabled, steps, paused: (await getPlan(tenantId)).paused === true };
  const { rowCount } = await query(
    `UPDATE business_settings SET extra = coalesce(extra, '{}'::jsonb) || jsonb_build_object('birthday_plan', $2::jsonb) WHERE tenant_id = $1`,
    [tenantId, JSON.stringify(plan)]);
  if (!rowCount) throw badRequest('Save Settings → Business first');
  return plan;
}

// ── saving birthdays from enquiries ──────────────────────────────
const BIRTHDAY_LEADS = `
  FROM leads l JOIN occasions o ON o.id = l.occasion_id JOIN contacts ct ON ct.id = l.contact_id LEFT JOIN themes t ON t.id = l.theme_id
 WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND l.event_date IS NOT NULL AND o.name ~* 'birthday' AND ct.source <> 'sandbox' AND ct.deleted_at IS NULL`;

/** Every enquiry for a birthday with a date becomes a birthday (once per customer and date). */
async function syncFromLeads(tenantId) {
  // The date of an enquiry was corrected: move its birthday along (unless that date is already saved).
  await query(
    `UPDATE birthdays b SET birth_month = extract(month FROM l.event_date), birth_day = extract(day FROM l.event_date),
            first_year = extract(year FROM l.event_date)
       FROM leads l
      WHERE b.tenant_id = $1 AND b.lead_id = l.id AND b.source = 'enquiry' AND l.event_date IS NOT NULL
        AND (b.birth_month, b.birth_day) <> (extract(month FROM l.event_date)::smallint, extract(day FROM l.event_date)::smallint)
        AND NOT EXISTS (SELECT 1 FROM birthdays x WHERE x.tenant_id = b.tenant_id AND x.contact_id = b.contact_id
                          AND x.birth_month = extract(month FROM l.event_date) AND x.birth_day = extract(day FROM l.event_date))`, [tenantId]);
  const { rowCount } = await query(
    `INSERT INTO birthdays (tenant_id, contact_id, lead_id, birth_month, birth_day, first_year, age_then, event)
     SELECT l.tenant_id, l.contact_id, l.id, extract(month FROM l.event_date), extract(day FROM l.event_date), extract(year FROM l.event_date),
            nullif(substring(coalesce(l.notes, '') from '[Aa]ge:?\\s*(\\d{1,3})'), '')::smallint,
            concat_ws(' · ', o.name, coalesce(t.name, l.theme_text))
     ${BIRTHDAY_LEADS}
       AND NOT EXISTS (SELECT 1 FROM birthdays b WHERE b.lead_id = l.id)
     ON CONFLICT (tenant_id, contact_id, birth_month, birth_day) DO UPDATE SET lead_id = EXCLUDED.lead_id,
       event = coalesce(EXCLUDED.event, birthdays.event), age_then = coalesce(birthdays.age_then, EXCLUDED.age_then)
     WHERE birthdays.source = 'enquiry' AND EXCLUDED.first_year >= birthdays.first_year`, [tenantId]);
  return rowCount;
}

// ── the page ─────────────────────────────────────────────────────
async function list(tenantId, { filter = 'upcoming', q } = {}) {
  const params = [tenantId];
  let where = 'b.tenant_id = $1';
  if (filter === 'stopped') where += ` AND b.status = 'stopped'`;
  else if (filter !== 'all') where += ` AND b.status = 'active'`;
  if (q) {
    params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
    where += ` AND (ct.name ILIKE $${params.length} OR ct.phone ILIKE $${params.length} OR b.person_name ILIKE $${params.length} OR b.event ILIKE $${params.length})`;
  }
  const { rows } = await query(
    `SELECT b.*, ct.name AS contact_name, ct.phone AS contact_phone, ct.opted_in AS contact_opted_in,
            (SELECT cv.id FROM conversations cv WHERE cv.contact_id = b.contact_id AND NOT cv.is_sandbox ORDER BY cv.last_message_at DESC NULLS LAST LIMIT 1) AS conversation_id,
            (SELECT max(f.sent_at) FROM followups f WHERE f.kind = 'birthday_drip' AND f.content->>'birthday_id' = b.id::text AND f.status = 'sent') AS last_sent_at
       FROM birthdays b JOIN contacts ct ON ct.id = b.contact_id
      WHERE ${where} LIMIT 1000`, params);
  const out = rows.map((b) => {
    const next = nextBirthday(b.birth_month, b.birth_day);
    return { ...b, next_date: next.date, days_until: next.days, drip_this_time: next.year > b.first_year,
      turning: b.age_then != null ? b.age_then + (next.year - b.first_year) : null };
  });
  if (filter === 'upcoming') out.sort((a, b) => a.days_until - b.days_until);
  else out.sort((a, b) => a.birth_month - b.birth_month || a.birth_day - b.birth_day);
  return out;
}

async function update(tenantId, id, patch, userName = 'the team') {
  const { rows: [b] } = await query(`SELECT * FROM birthdays WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
  if (!b) throw notFound('Birthday not found');
  const set = {};
  for (const k of ['person_name', 'birth_month', 'birth_day', 'age_then', 'notes']) if (k in patch) set[k] = patch[k];
  if (patch.status && patch.status !== b.status) {
    set.status = patch.status;
    set.stopped_reason = patch.status === 'stopped' ? `Stopped by ${userName}` : null;
    set.stopped_at = patch.status === 'stopped' ? new Date() : null;
  }
  const m = set.birth_month ?? b.birth_month; const d = set.birth_day ?? b.birth_day;
  if (d > [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]) throw badRequest('That date does not exist');
  const keys = Object.keys(set);
  if (!keys.length) throw badRequest('Nothing to change');
  try {
    const { rows: [r] } = await query(`UPDATE birthdays SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      [id, tenantId, ...keys.map((k) => set[k])]);
    if (set.status === 'stopped') await cancelPending(tenantId, { birthdayId: id }, 'birthday messages stopped');
    return { before: b, after: r };
  } catch (err) {
    if (err.code === '23505') throw badRequest('This customer already has a birthday on that date');
    throw err;
  }
}

async function cancelPending(tenantId, { birthdayId = null, contactId = null }, reason) {
  await query(
    `UPDATE followups SET status = 'cancelled', cancelled_at = now(), cancel_reason = $4
      WHERE tenant_id = $1 AND kind = 'birthday_drip' AND status = 'pending'
        AND (($2::text IS NOT NULL AND content->>'birthday_id' = $2) OR ($3::uuid IS NOT NULL AND contact_id = $3))`,
    [tenantId, birthdayId, contactId, reason]);
}

// ── the drip ─────────────────────────────────────────────────────
/**
 * Creates today's birthday messages (once each: the key holds birthday, year and step). Reminders are
 * left out when the customer has already answered an earlier one this year, or has a fresh enquiry;
 * the wish on the day always goes (unless stopped).
 */
async function runDrip(tenantId, plan, now = new Date()) {
  if (!plan?.enabled || plan.paused || !plan.steps?.length || plan.steps.some((s) => !s.template)) return 0;
  // eslint-disable-next-line global-require
  const { createFollowup } = require('../automations/automations.service');
  const today = todayIST(now);
  let n = 0;
  for (const [i, s] of plan.steps.entries()) {
    const target = new Date(Date.parse(today) + s.days_before * DAY);
    const y = target.getUTCFullYear(); const m = target.getUTCMonth() + 1; const d = target.getUTCDate();
    const alsoLeap = m === 2 && d === 28 && !leap(y);
    const final = i === plan.steps.length - 1;
    const { rows } = await query(
      `SELECT b.id, b.contact_id, cv.id AS conversation_id FROM birthdays b JOIN contacts ct ON ct.id = b.contact_id
         JOIN LATERAL (SELECT c.id FROM conversations c WHERE c.contact_id = b.contact_id AND NOT c.is_sandbox ORDER BY c.last_message_at DESC NULLS LAST LIMIT 1) cv ON true
        WHERE b.tenant_id = $1 AND b.status = 'active' AND b.first_year < $2 AND ct.opted_in IS NOT FALSE AND ct.deleted_at IS NULL
          AND b.birth_month = $3 AND (b.birth_day = $4 OR ($5 AND b.birth_day = 29))
          AND ($6 OR NOT (
            EXISTS (SELECT 1 FROM followups f JOIN messages msg ON msg.contact_id = b.contact_id AND msg.direction = 'inbound' AND msg.created_at > f.sent_at
                     WHERE f.kind = 'birthday_drip' AND f.status = 'sent' AND f.content->>'birthday_id' = b.id::text AND (f.content->>'year')::int = $2)
            OR EXISTS (SELECT 1 FROM leads l WHERE l.contact_id = b.contact_id AND l.deleted_at IS NULL AND l.created_at > now() - interval '30 days')))`,
      [tenantId, y, m, d, alsoLeap, final]);
    for (const b of rows) {
      if (await createFollowup({
        tenantId, contactId: b.contact_id, conversationId: b.conversation_id, automationId: null, kind: 'birthday_drip',
        key: `birthday:${b.id}:${y}:${i + 1}`, scheduledAt: sendTime(now), cancelOnReply: false,
        content: { type: 'template', template: s.template, step: i + 1, of: plan.steps.length, birthday_id: b.id, year: y, days_before: s.days_before },
      })) n += 1;
    }
  }
  return n;
}

/** Every minute: save new birthdays, then create today's messages. */
async function runAll({ tenantId = null } = {}) {
  const { rows } = await query(
    `SELECT tenant_id, extra->'birthday_plan' AS plan FROM business_settings WHERE ($1::uuid IS NULL OR tenant_id = $1)`, [tenantId]);
  let saved = 0; let queued = 0;
  for (const r of rows) {
    saved += await syncFromLeads(r.tenant_id);
    queued += await runDrip(r.tenant_id, r.plan);
  }
  return { saved, queued };
}

module.exports = { getPlan, savePlan, syncFromLeads, list, update, runDrip, runAll, cancelPending, nextBirthday, todayIST, DEFAULT_PLAN };
