// "Not interested" (the quick-reply button on every follow-up and birthday template, or typed):
// stop all follow-up and birthday messages to this customer, close an open enquiry as lost, and say so
// politely. The AI does not answer it.
const { query } = require('../db/pool');

const NOT_INTERESTED_RE = /^\s*(not interested|i'?m not interested|i am not interested|not intrested)\s*[.!🙏]*\s*$/i;

/** @returns {Promise<boolean>} true when handled (no AI reply) */
async function handleNotInterested(tenantId, stored, text) {
  if (!NOT_INTERESTED_RE.test(text || '')) return false;
  // eslint-disable-next-line global-require
  const { enqueueMessage } = require('../whatsapp/outbound.service');
  const { markLost } = require('../agent/leads');
  await query(
    `UPDATE followups SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'customer said not interested'
      WHERE tenant_id = $1 AND contact_id = $2 AND status = 'pending' AND kind IN ('enquiry_followup', 'birthday_drip', 'quote_no_reply')`,
    [tenantId, stored.contactId]);
  await query(
    `UPDATE birthdays SET status = 'stopped', stopped_reason = 'Customer replied "Not interested"', stopped_at = now()
      WHERE tenant_id = $1 AND contact_id = $2 AND status = 'active'`, [tenantId, stored.contactId]);
  const { rows: [open] } = await query(
    `SELECT id FROM leads WHERE conversation_id = $1 AND deleted_at IS NULL AND status IN ('new','qualifying','quoted','negotiating','stale') LIMIT 1`,
    [stored.conversationId]);
  if (open) await markLost(tenantId, stored.conversationId, 'Customer said "Not interested"');
  await enqueueMessage({
    tenantId, conversationId: stored.conversationId, type: 'text', senderType: 'system',
    content: { text: 'Noted, thank you for letting us know. We will not send you any further reminders. If you need anything in future, please message us here.' },
  });
  return true;
}

module.exports = { handleNotInterested, NOT_INTERESTED_RE };
