// The open lead of a conversation: what the agent has learned about the event.
const { query, withTx } = require('../db/pool');
const gallery = require('../gallery/gallery.service');

// What the agent qualifies before quoting a final price, in the order it asks: the date and the
// venue come first (asked together), so travel and availability are clear early. The guest count
// is not asked.
const QUALIFY_FIELDS = ['event_date', 'venue', 'occasion', 'theme', 'budget'];
const OPEN_STATUSES = ['new', 'qualifying', 'quoted', 'negotiating', 'stale'];

/** Today's date in India (YYYY-MM-DD). */
function todayIST(now = Date.now()) {
  return new Date(now + 330 * 60_000).toISOString().slice(0, 10);
}

async function getOrCreate(tenantId, conversationId, db = { query }) {
  const { rows: [open] } = await db.query(
    `SELECT * FROM leads WHERE conversation_id = $1 AND deleted_at IS NULL AND status NOT IN ('won','lost')`, [conversationId]);
  if (open) return open;
  const { rows: [created] } = await db.query(
    `INSERT INTO leads (tenant_id, contact_id, conversation_id, status)
     SELECT tenant_id, contact_id, id, 'qualifying' FROM conversations WHERE id = $1 AND tenant_id = $2
     ON CONFLICT (conversation_id) WHERE deleted_at IS NULL AND status NOT IN ('won','lost') AND conversation_id IS NOT NULL
     DO UPDATE SET last_activity_at = now()
     RETURNING *`, [conversationId, tenantId]);
  return created;
}

async function get(conversationId) {
  const { rows: [l] } = await query(
    `SELECT l.*, o.name AS occasion_name, t.name AS theme_name, p.name AS package_name
       FROM leads l LEFT JOIN occasions o ON o.id = l.occasion_id LEFT JOIN themes t ON t.id = l.theme_id
       LEFT JOIN packages p ON p.id = l.package_id
      WHERE l.conversation_id = $1 AND l.deleted_at IS NULL AND l.status NOT IN ('won','lost')`, [conversationId]);
  return l || null;
}

function missingFields(l) {
  if (!l) return QUALIFY_FIELDS;
  const has = {
    occasion: !!l.occasion_id,
    theme: !!(l.theme_id || l.theme_text || l.package_id),   // a character theme or a design category
    event_date: !!l.event_date,
    venue: !!(l.venue_address || l.venue_lat != null),
    budget: l.budget_min != null || l.budget_max != null,
  };
  return QUALIFY_FIELDS.filter((f) => !has[f]);
}

/** Applies what the customer said. Unknown theme words are kept as free text. */
async function update(tenantId, conversationId, f) {
  const lead = await getOrCreate(tenantId, conversationId);
  const set = {};
  if (f.occasion) {
    const o = await gallery.resolveOccasion(tenantId, f.occasion);
    if (o) set.occasion_id = o.id;
  }
  if (f.theme) {
    const t = await gallery.resolveTheme(tenantId, f.theme);
    // "ring frame decoration" is a design category, not a theme
    const p = t ? null : await gallery.resolvePackage(tenantId, f.theme);
    if (t) { set.theme_id = t.id; set.theme_text = null; } else if (p && p.kind === 'package') set.package_id = p.id;
    else { set.theme_id = null; set.theme_text = String(f.theme).slice(0, 100); }
  }
  if (f.event_date) set.event_date = f.event_date;
  if (f.event_time) set.event_time = f.event_time;
  if (f.venue_address) set.venue_address = String(f.venue_address).slice(0, 300);
  if (f.budget_min != null || f.budget_max != null) {
    let lo = f.budget_min ?? f.budget_max; let hi = f.budget_max ?? f.budget_min;
    if (lo > hi) [lo, hi] = [hi, lo];
    set.budget_min = lo; set.budget_max = hi;
  }
  if (f.notes) set.notes = [lead.notes, String(f.notes).slice(0, 500)].filter(Boolean).join('\n').slice(-2000);
  const fields = Object.keys(set);
  if (fields.length) {
    await query(
      `UPDATE leads SET ${fields.map((k, i) => `${k} = $${i + 2}`).join(', ')}, last_activity_at = now() WHERE id = $1`,
      [lead.id, ...fields.map((k) => set[k])]);
  }
  const after = await get(conversationId);
  if (after && !after.qualified_at && missingFields(after).length === 0) {
    await query(`UPDATE leads SET qualified_at = now() WHERE id = $1`, [after.id]);
  }
  return after;
}

/**
 * Closes the open lead of a conversation as lost (created first if the customer says no
 * before anything was saved, so the reason still counts) and cancels its pending follow-ups.
 */
async function markLost(tenantId, conversationId, reason) {
  const lead = await getOrCreate(tenantId, conversationId);
  await withTx(async (c) => {
    await c.query(`UPDATE leads SET status = 'lost', lost_reason = $2, last_activity_at = now() WHERE id = $1`, [lead.id, String(reason).slice(0, 300)]);
    await c.query(
      `UPDATE followups SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'lead lost'
        WHERE conversation_id = $1 AND status = 'pending' AND booking_id IS NULL`, [conversationId]);
  });
  return lead.id;
}

/**
 * Open enquiries whose event date has passed without a booking are lost (runs every minute;
 * the event day itself still counts as open). Booked ones are already 'won'.
 */
async function closeDueLeads({ tenantId = null, today = todayIST() } = {}) {
  // Bargained but never agreed on a price: lost because of the price, not only the date.
  const { rows } = await query(
    `UPDATE leads l SET status = 'lost', lost_reason = CASE WHEN EXISTS (
         SELECT 1 FROM quote_events e WHERE e.conversation_id = l.conversation_id AND e.event_type = 'counter_request')
       AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.conversation_id = l.conversation_id AND q.status = 'accepted')
       THEN 'Price too high (event date passed)' ELSE 'Event date passed' END
      WHERE status = ANY($3::text[]) AND deleted_at IS NULL AND event_date < $2::date AND ($1::uuid IS NULL OR tenant_id = $1)
      RETURNING id, conversation_id`, [tenantId, today, OPEN_STATUSES]);
  const convs = rows.map((r) => r.conversation_id).filter(Boolean);
  if (convs.length) {
    await query(
      `UPDATE followups SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'lead lost'
        WHERE conversation_id = ANY($1::uuid[]) AND status = 'pending' AND booking_id IS NULL`, [convs]);
  }
  return rows.length;
}

// How many times the customer may ask for a lower price in one chat. After that the price stays
// and the bot no longer discusses discounts (it still answers everything else).
const NEGOTIATION_LIMIT = 3;

/** Bargaining in this chat: how many asks so far, and whether it is over. */
async function negotiationState(conversationId) {
  const { rows: [r] } = await query(
    `SELECT (SELECT count(*) FROM quote_events WHERE conversation_id = $1 AND event_type = 'counter_request')::int AS asks,
            EXISTS (SELECT 1 FROM quotes WHERE conversation_id = $1 AND status IN ('negotiating','escalated')
                       AND final_price <= floor_price) AS at_lowest`, [conversationId]);
  return { asks: r.asks, atLowest: r.at_lowest, over: r.asks >= NEGOTIATION_LIMIT || r.at_lowest };
}

// After the bargaining is over, these mean the customer is leaving because of the price
// (before that, "too expensive" is a discount request).
const DEFAULT_PRICE_LOST_KEYWORDS = [
  'too expensive', 'too costly', 'very costly', 'very expensive', 'out of budget', 'out of my budget', 'not in budget',
  'not in my budget', 'over budget', 'beyond budget', 'beyond my budget', 'cant afford', 'cannot afford', 'can not afford',
];

// Phrases that close an enquiry (AI Agent → Behaviour; these are the defaults). "Do not message"
// phrases also take the customer off broadcasts, and the bot stays quiet.
const DEFAULT_LOST_KEYWORDS = [
  'not interested anymore', 'not interested any more', 'no longer interested', 'i am not interested', 'im not interested',
  'we are not interested', 'already booked', 'booked somewhere else', 'booked elsewhere', 'got it done',
];
const DEFAULT_DO_NOT_MESSAGE_KEYWORDS = [
  'dont message', 'do not message', 'dont text', 'do not text', 'stop messaging', 'dont contact', 'do not contact',
  'dont disturb', 'do not disturb',
];

/** Effective enquiry rules from ai_agent_config.settings. */
function rules(settings = {}) {
  return {
    requireEventDate: settings.require_event_date !== false,
    lostKeywords: Array.isArray(settings.lost_keywords) ? settings.lost_keywords : DEFAULT_LOST_KEYWORDS,
    doNotMessageKeywords: Array.isArray(settings.do_not_message_keywords) ? settings.do_not_message_keywords : DEFAULT_DO_NOT_MESSAGE_KEYWORDS,
    priceLostKeywords: Array.isArray(settings.price_lost_keywords) ? settings.price_lost_keywords : DEFAULT_PRICE_LOST_KEYWORDS,
  };
}

/**
 * The customer's message closes the enquiry as lost ("I am not interested anymore", "please don't
 * message", or "too costly" after the bargaining is over).
 * @returns {Promise<null|{kind:'not_interested'|'do_not_message'|'price_too_high', keyword:string}>}
 */
async function maybeKeywordLost(tenantId, conversationId, text) {
  if (!text) return null;
  const { matchesHandoverKeyword: match } = require('../conversations/handover.service');
  const { rows: [cfg] } = await query(`SELECT settings FROM ai_agent_config WHERE tenant_id = $1`, [tenantId]);
  const r = rules(cfg?.settings || {});
  const dnm = match(text, r.doNotMessageKeywords);
  const keyword = dnm || match(text, r.lostKeywords);
  if (!keyword) {
    const price = match(text, r.priceLostKeywords);
    if (!price || !(await negotiationState(conversationId)).over) return null;
    await markLost(tenantId, conversationId, `Price too high (customer said "${price}")`);
    return { kind: 'price_too_high', keyword: price };
  }
  await markLost(tenantId, conversationId, `Customer said "${keyword}"`);
  if (dnm) {
    await query(
      `UPDATE contacts SET opted_in = false, opted_out_at = COALESCE(opted_out_at, now())
        WHERE id = (SELECT contact_id FROM conversations WHERE id = $1)`, [conversationId]);
  }
  return { kind: dnm ? 'do_not_message' : 'not_interested', keyword };
}

module.exports = {
  getOrCreate, get, update, missingFields, markLost, closeDueLeads, maybeKeywordLost, rules, todayIST, negotiationState,
  QUALIFY_FIELDS, NEGOTIATION_LIMIT, DEFAULT_LOST_KEYWORDS, DEFAULT_DO_NOT_MESSAGE_KEYWORDS, DEFAULT_PRICE_LOST_KEYWORDS,
};
