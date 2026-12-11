// Worker jobs for the agent: AI replies (debounced per conversation) and bot follow-ups.
const { env } = require('../config/env');
const { query } = require('../db/pool');
const logger = require('../lib/logger');
const { enqueue, RetryableError } = require('../queue/jobs');
const { enqueueMessage } = require('../whatsapp/outbound.service');
const { runTurn, markStuck } = require('./runtime');
const { LlmError } = require('./provider');

/**
 * Customers often send 2-3 short messages in a row: wait a moment and answer them together.
 * Only one ai_reply job per conversation can be queued or running (unique key).
 */
async function scheduleAiReply({ tenantId, conversationId, messageId }, db) {
  return enqueue({
    tenantId, name: 'ai_reply', payload: { conversation_id: conversationId, message_id: messageId },
    delayMs: env.AI_DEBOUNCE_MS, uniqueKey: `ai_reply:${conversationId}`, maxAttempts: 2, priority: 5,
  }, db);
}

async function aiReplyJob({ conversation_id: conversationId, message_id: messageId }, job) {
  // A flow is waiting for this customer's answer: the flow replies, not the AI.
  if (await require('../flows/engine').isAnswering(conversationId)) return;
  for (let turn = 0; turn < 3; turn += 1) {
    const { rows: [{ t: turnStart }] } = await query('SELECT now() AS t');
    try {
      await runTurn({ tenantId: job.tenant_id, conversationId, triggerMessageId: messageId });
    } catch (err) {
      if (err instanceof LlmError && err.retryable && job.attempts < job.max_attempts) throw new RetryableError(err.message, { delayMs: 5000 });
      logger.error('AI reply failed; handing over', { conversationId, error: err.message });
      await markStuck(job.tenant_id, conversationId, `The AI could not reply (${String(err.message).slice(0, 120)})`);
      return;
    }
    // Messages that arrived while we were answering (this job's unique key blocked a new one): answer them too.
    const { rows: [{ n }] } = await query(
      `SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND direction = 'inbound' AND created_at > $2`, [conversationId, turnStart]);
    if (!n) return;
  }
}

/**
 * Sends a follow-up when it's due.
 *   text    (bot-scheduled, quote nudge): skipped if the customer replied, a person has the
 *           chat (when only_when_bot), or WhatsApp's 24h window closed
 *   booking (advance/event reminder, review request): approved template for its purpose,
 *           else a text inside the 24h window; skipped if the booking was cancelled
 */
async function sendFollowupJob({ followup_id: id }) {
  const { rows: [f] } = await query(
    `SELECT f.*, cv.handling_mode, cv.is_sandbox, (cv.last_inbound_at > now() - interval '24 hours') AS window_open,
            EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = f.conversation_id AND m.direction = 'inbound' AND m.created_at > f.created_at) AS replied,
            b.status AS booking_status
       FROM followups f LEFT JOIN conversations cv ON cv.id = f.conversation_id LEFT JOIN bookings b ON b.id = f.booking_id
      WHERE f.id = $1`, [id]);
  if (!f || f.status !== 'pending') return;
  const skip = async (status, reason) => query(
    `UPDATE followups SET status = $2, cancel_reason = $3, cancelled_at = CASE WHEN $2 = 'cancelled' THEN now() END WHERE id = $1`, [id, status, reason]);
  const done = async (messageId) => query(`UPDATE followups SET status = 'sent', sent_at = now(), message_id = $2, attempts = attempts + 1 WHERE id = $1`, [id, messageId]);

  if (f.content.type === 'booking') {
    if (!f.booking_id || f.booking_status === 'cancelled') return skip('skipped', 'booking cancelled');
    if (f.content.purpose === 'event_reminder' && f.booking_status !== 'confirmed') return skip('skipped', 'booking not confirmed');
    if (f.content.purpose === 'advance_reminder' && f.booking_status !== 'advance_pending') return skip('skipped', 'advance already received');
    // eslint-disable-next-line global-require
    const { sendBookingMessage } = require('../automations/notify');
    const { FALLBACK } = require('../automations/automations.service');
    const r = await sendBookingMessage({ bookingId: f.booking_id, purpose: f.content.purpose, text: FALLBACK[f.content.purpose] || (() => '') });
    return r.sent ? done(r.message_id) : skip('skipped', r.reason);
  }

  if (f.cancel_on_reply && f.replied) return skip('cancelled', 'customer replied');

  // An enquiry follow-up: an approved WhatsApp template, so it can go out after the 24-hour window.
  if (f.content.type === 'template') {
    // eslint-disable-next-line global-require
    const render = require('../templates/render');
    const { OPEN } = require('../followups/plan.service');
    const { rows: [x] } = await query(
      `SELECT l.status, l.event_date, o.name AS occasion, ct.opted_in, ct.name, ct.phone, cv.whatsapp_account_id
         FROM followups f JOIN contacts ct ON ct.id = f.contact_id LEFT JOIN leads l ON l.id = f.lead_id
         LEFT JOIN occasions o ON o.id = l.occasion_id LEFT JOIN conversations cv ON cv.id = f.conversation_id
        WHERE f.id = $1`, [id]);
    if (f.is_sandbox) return skip('skipped', 'test chat');
    // Campaign paused: hold the message (it stays waiting; Resume sends it).
    if (await require('../followups/drips.service').isPaused(f.tenant_id, f.kind)) return;
    if (f.content.birthday_id) {
      const { rows: [bd] } = await query(`SELECT status FROM birthdays WHERE id = $1`, [f.content.birthday_id]);
      if (bd?.status !== 'active') return skip('skipped', 'birthday messages stopped');
    }
    if (x.status && !OPEN.includes(x.status)) return skip('skipped', x.status === 'won' ? 'enquiry booked' : 'enquiry lost');
    if (x.opted_in === false) return skip('skipped', 'customer asked not to be messaged');
    const { rows: [tpl] } = await query(
      `SELECT * FROM templates WHERE tenant_id = $1 AND name = $2 AND status = 'approved' AND ($3::uuid IS NULL OR whatsapp_account_id = $3)
        ORDER BY updated_at DESC LIMIT 1`, [f.tenant_id, f.content.template, x.whatsapp_account_id]);
    if (!tpl) return skip('skipped', `template "${f.content.template}" is not approved for this number yet`);
    const { rows: [biz] } = await query(`SELECT business_name, upi_vpa, upi_payee_name FROM business_settings WHERE tenant_id = $1`, [f.tenant_id]);
    const vals = render.values({ contact: { name: x.name, phone: x.phone }, business: biz || {}, lead: { occasion: x.occasion, event_date: x.event_date } });
    const { content, missing } = render.buildContent(tpl, vals);
    if (missing.length) return skip('skipped', `template ${tpl.name} has unmapped or empty fields: ${missing.join(', ')}`);
    const msg = await enqueueMessage({ tenantId: f.tenant_id, conversationId: f.conversation_id, type: 'template', senderType: 'system',
      content: { ...content, preview_text: render.preview(tpl, vals) } });
    return done(msg.id);
  }
  if ((f.kind === 'bot_scheduled' || f.content.only_when_bot) && f.handling_mode !== 'bot') return skip('skipped', 'a team member has the chat');
  if (!f.window_open) return skip('skipped', '24-hour window closed (needs a template)');
  const msg = await enqueueMessage({ tenantId: f.tenant_id, conversationId: f.conversation_id, type: 'text', content: { text: f.content.text }, senderType: 'bot' });
  return done(msg.id);
}

/** A reply from the customer cancels pending follow-ups that should only go out on silence. */
async function cancelFollowupsOnReply(conversationId, db = { query }) {
  await db.query(
    `UPDATE followups SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'customer replied'
      WHERE conversation_id = $1 AND status = 'pending' AND cancel_on_reply`, [conversationId]);
}

module.exports = { scheduleAiReply, aiReplyJob, sendFollowupJob, cancelFollowupsOnReply };
