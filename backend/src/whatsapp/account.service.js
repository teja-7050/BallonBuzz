// The WhatsApp numbers of a tenant: one per brand. The default (is_primary) number is used when
// nothing says which one, e.g. a test message without a chosen number.
const { z } = require('zod');
const { env } = require('../config/env');
const { query, withTx } = require('../db/pool');
const { encrypt, decrypt } = require('../lib/crypto');
const { normalizePhone } = require('../lib/phone');
const { parse, notFound, badRequest, conflict } = require('../lib/errors');
const audit = require('../services/audit.service');
const graph = require('./graph');

const PUBLIC_COLS = `id, display_phone, display_name, phone_number_id, waba_id, status, is_primary,
  read_receipts_enabled, last_health_check_at, last_health_status, created_at, updated_at,
  connection_type, is_coexistence, setup_steps, connected_at, contacts_sync_status, history_sync_status, history_sync_progress,
  brand_name, short_code, color, sort_order, bot_enabled, agent_instructions,
  (access_token_enc IS NOT NULL) AS has_saved_token`;
const ORDER = `is_primary DESC, sort_order, created_at`;

function present(row) {
  if (!row) return null;
  return { ...row, token_source: row.has_saved_token ? 'ui' : (env.WHATSAPP_ACCESS_TOKEN ? 'env' : 'none') };
}

async function getPrimary(tenantId) {
  const { rows } = await query(`SELECT ${PUBLIC_COLS} FROM whatsapp_accounts WHERE tenant_id = $1 AND is_primary`, [tenantId]);
  return present(rows[0]);
}

/** Every number of the tenant, the default first. */
async function list(tenantId) {
  const { rows } = await query(`SELECT ${PUBLIC_COLS} FROM whatsapp_accounts WHERE tenant_id = $1 ORDER BY ${ORDER}`, [tenantId]);
  return rows.map(present);
}

/** One number of this tenant (never another tenant's); without an id, the default number. */
async function getPublic(tenantId, accountId = null) {
  if (!accountId) return getPrimary(tenantId);
  const { rows } = await query(`SELECT ${PUBLIC_COLS} FROM whatsapp_accounts WHERE tenant_id = $1 AND id = $2`, [tenantId, accountId]);
  if (!rows[0]) throw notFound('WhatsApp number not found');
  return present(rows[0]);
}

/** What the brand is called in messages and prompts. */
const brandOf = (acc) => acc?.brand_name || acc?.display_name || null;

/** Full row incl. decrypted token, for sending. Never return this to a client. */
async function getForSending(accountId) {
  const { rows } = await query(`SELECT * FROM whatsapp_accounts WHERE id = $1`, [accountId]);
  const a = rows[0];
  if (!a) throw notFound('WhatsApp account not found');
  const token = a.status === 'disconnected' ? null : a.access_token_enc ? decrypt(a.access_token_enc) : env.WHATSAPP_ACCESS_TOKEN;
  return { ...a, token };
}

// phone_number_id -> {tenantId, accountId}; tiny cache, webhooks are hot.
const routeCache = new Map();
async function routeByPhoneNumberId(phoneNumberId) {
  const hit = routeCache.get(phoneNumberId);
  if (hit && hit.exp > Date.now()) return hit.value;
  const { rows } = await query(`SELECT id, tenant_id FROM whatsapp_accounts WHERE phone_number_id = $1 AND status <> 'disconnected'`, [phoneNumberId]);
  // Unknown numbers are not cached: this process may not hear that the number was just connected.
  if (!rows[0]) return null;
  const value = { tenantId: rows[0].tenant_id, accountId: rows[0].id };
  routeCache.set(phoneNumberId, { value, exp: Date.now() + 60_000 });
  return value;
}
const clearRouteCache = () => routeCache.clear();

const upsertSchema = z.object({
  display_phone: z.string().trim().min(8).max(20),
  display_name: z.string().trim().max(100).optional().nullable(),
  phone_number_id: z.string().trim().regex(/^\d{6,25}$/, 'Phone number ID is the numeric ID from Meta (not the phone number)'),
  waba_id: z.string().trim().regex(/^\d{6,25}$/, 'WhatsApp Business Account ID is numeric'),
  access_token: z.string().trim().min(20).max(1000).optional(),
  read_receipts_enabled: z.boolean().optional(),
  account_id: z.string().uuid().optional(),
}).strict();

async function upsertPrimary(req, body) {
  const input = parse(upsertSchema, body);
  const phone = normalizePhone(input.display_phone);
  if (!phone) throw badRequest('Invalid input', [{ field: 'display_phone', message: 'Enter the WhatsApp number with country code, e.g. +91 93925 34625' }]);
  const tokenEnc = input.access_token ? encrypt(input.access_token) : undefined;

  await withTx(async (c) => {
    const { rows: existing } = input.account_id
      ? await c.query(`SELECT * FROM whatsapp_accounts WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [req.user.tenantId, input.account_id])
      : await c.query(`SELECT * FROM whatsapp_accounts WHERE tenant_id = $1 AND is_primary FOR UPDATE`, [req.user.tenantId]);
    const before = existing[0];
    if (input.account_id && !before) throw notFound('WhatsApp number not found');
    let saved;
    if (before) {
      const { rows } = await c.query(
        `UPDATE whatsapp_accounts SET display_phone = $2, display_name = $3, phone_number_id = $4, waba_id = $5,
                access_token_enc = COALESCE($6, access_token_enc),
                read_receipts_enabled = COALESCE($7, read_receipts_enabled),
                status = CASE WHEN phone_number_id <> $4 OR $6 IS NOT NULL OR status = 'disconnected' THEN 'pending' ELSE status END,
                connection_type = CASE WHEN phone_number_id <> $4 THEN 'manual' ELSE connection_type END,
                is_coexistence = is_coexistence AND phone_number_id = $4,
                setup_steps = CASE WHEN phone_number_id <> $4 THEN '[]' ELSE setup_steps END
          WHERE id = $1 RETURNING id`,
        [before.id, phone, input.display_name ?? null, input.phone_number_id, input.waba_id, tokenEnc ?? null, input.read_receipts_enabled ?? null]);
      saved = rows[0];
    } else {
      const { rows } = await c.query(
        `INSERT INTO whatsapp_accounts (tenant_id, display_phone, display_name, phone_number_id, waba_id, access_token_enc, read_receipts_enabled, is_primary)
         VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7, true), NOT EXISTS (SELECT 1 FROM whatsapp_accounts WHERE tenant_id = $1 AND is_primary)) RETURNING id`,
        [req.user.tenantId, phone, input.display_name ?? null, input.phone_number_id, input.waba_id, tokenEnc ?? null, input.read_receipts_enabled ?? null]);
      saved = rows[0];
    }
    const pick = (r) => r && { display_phone: r.display_phone, phone_number_id: r.phone_number_id, waba_id: r.waba_id, display_name: r.display_name };
    await audit.fromReq(req, {
      action: before ? 'whatsapp_account.update' : 'whatsapp_account.create', entityType: 'whatsapp_account', entityId: saved.id,
      before: pick(before), after: { ...pick({ ...input, display_phone: phone }), access_token: input.access_token ? 'updated' : undefined },
    }, c);
  });
  clearRouteCache();
  return input.account_id ? getPublic(req.user.tenantId, input.account_id) : getPrimary(req.user.tenantId);
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const brandSchema = z.object({
  brand_name: z.string().trim().min(1).max(60).nullable(),
  short_code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,6}$/, 'Use 1-6 letters or digits, e.g. BB').nullable(),
  color: z.string().regex(HEX, 'Use a colour like #e0457b').nullable(),
  sort_order: z.coerce.number().int().min(0).max(999),
  bot_enabled: z.boolean(),
  agent_instructions: z.string().trim().max(4000).nullable(),
  is_default: z.literal(true),
}).partial().strict();

/** PATCH /settings/whatsapp/accounts/:id: brand, colour, bot switch, extra AI instructions, default number. */
async function updateBrand(req, accountId, body) {
  const patch = parse(brandSchema, body);
  await withTx(async (c) => {
    const { rows: [before] } = await c.query(`SELECT * FROM whatsapp_accounts WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [req.user.tenantId, accountId]);
    if (!before) throw notFound('WhatsApp number not found');
    const { is_default: makeDefault, ...fields } = patch;
    if (fields.short_code) {
      const { rows: [clash] } = await c.query(
        `SELECT 1 FROM whatsapp_accounts WHERE tenant_id = $1 AND id <> $2 AND short_code = $3 AND status <> 'disconnected'`,
        [req.user.tenantId, accountId, fields.short_code]);
      if (clash) throw conflict(`Another number already uses the short code ${fields.short_code}`);
    }
    const keys = Object.keys(fields);
    if (keys.length) {
      await c.query(`UPDATE whatsapp_accounts SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
        [accountId, ...keys.map((k) => (fields[k] === '' ? null : fields[k]))]);
    }
    if (makeDefault && !before.is_primary) {
      if (before.status === 'disconnected') throw conflict('Connect this number before making it the default');
      await c.query(`UPDATE whatsapp_accounts SET is_primary = false WHERE tenant_id = $1 AND is_primary`, [req.user.tenantId]);
      await c.query(`UPDATE whatsapp_accounts SET is_primary = true WHERE id = $1`, [accountId]);
    }
    const pick = (r) => Object.fromEntries(Object.keys(patch).map((k) => [k, k === 'is_default' ? r.is_primary : r[k]]));
    await audit.fromReq(req, { action: 'whatsapp_account.brand', entityType: 'whatsapp_account', entityId: accountId, before: pick(before), after: patch }, c);
  });
  return getPublic(req.user.tenantId, accountId);
}

/** Calls Meta to confirm the number + token work; stores the result. */
async function healthCheck(req, accountId = null) {
  const acc = await getPublic(req.user.tenantId, accountId);
  if (!acc) throw notFound('Connect a WhatsApp number first');
  if (acc.status === 'disconnected') throw conflict('This number is disconnected. Connect it again first.');
  const full = await getForSending(acc.id);
  let status;
  let result;
  try {
    const info = await graph.phoneNumberInfo(full.phone_number_id, full.token);
    result = { ok: true, ...info, checked_at: new Date().toISOString() };
    status = 'connected';
  } catch (err) {
    result = { ok: false, error: err.message, code: err.code ?? null, checked_at: new Date().toISOString() };
    status = 'error';
  }
  await query(`UPDATE whatsapp_accounts SET status = $2, last_health_check_at = now(), last_health_status = $3 WHERE id = $1`,
    [acc.id, status, JSON.stringify(result)]);
  await audit.fromReq(req, { action: 'whatsapp_account.health_check', entityType: 'whatsapp_account', entityId: acc.id, after: { status } });
  return { account: await getPublic(req.user.tenantId, acc.id), result };
}

function webhookInfo() {
  return {
    callback_url: env.PUBLIC_BASE_URL ? `${env.PUBLIC_BASE_URL.replace(/\/$/, '')}/webhook/whatsapp` : null,
    verify_token_configured: !!env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
    app_secret_configured: !!env.META_APP_SECRET,
    env_token_configured: !!env.WHATSAPP_ACCESS_TOKEN,
    api_version: env.META_API_VERSION,
    fields_to_subscribe: ['messages', 'smb_message_echoes', 'smb_app_state_sync', 'history'],
  };
}

module.exports = { getPrimary, getPublic, list, brandOf, updateBrand, getForSending, routeByPhoneNumberId, clearRouteCache, upsertPrimary, healthCheck, webhookInfo };
