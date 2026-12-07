// Tool implementations. Each handler gets (args, ctx) and returns a JSON-able result
// for the model. Handlers that decide a person must take over set ctx.handover;
// the runtime then switches the chat (the model can't talk its way past it).
const { query, withTx } = require('../../db/pool');
const { env } = require('../../config/env');
const gallery = require('../../gallery/gallery.service');
const pricing = require('../../pricing/pricing.service');
const engine = require('../../pricing/engine');
const { distanceFromBase } = require('../../pricing/distance');
const { enqueueMessage } = require('../../whatsapp/outbound.service');
const { enqueue } = require('../../queue/jobs');
const { checkPrices } = require('../guard');
const leads = require('../leads');
const bookings = require('../../bookings/bookings.service');
const costbook = require('../../costbook/costbook.service');
const vision = require('../../costbook/vision');
const graph = require('../../whatsapp/graph');
const { getForSending } = require('../../whatsapp/account.service');

const inr = (v) => `₹${Math.round(Number(v)).toLocaleString('en-IN')}`;

/** Bot message from inside a tool (photos, location request). */
async function sendFromTool(ctx, type, content, extra = {}) {
  ctx.sentByTools = (ctx.sentByTools || 0) + 1;
  return enqueueMessage({
    tenantId: ctx.tenantId, conversationId: ctx.conversationId, type, content, senderType: 'bot',
    aiRunId: ctx.runId, delayMs: ctx.nextDelay(), ...extra,
  });
}

async function resolvePkg(tenantId, key) {
  if (!key) return null;
  return gallery.resolvePackage(tenantId, key);
}

// ── get_pricing ─────────────────────────────────────────────────
async function getPricing(a, ctx) {
  const lead = await leads.getOrCreate(ctx.tenantId, ctx.conversationId);
  let item = null;
  if (a.photo_id) {
    const { rows: [r] } = await query(`SELECT id, title, package_id, theme_id FROM gallery_items WHERE id = $1 AND tenant_id = $2`, [a.photo_id, ctx.tenantId]);
    if (!r) return { error: 'Unknown photo_id. Use an id from the photos already sent (see context).' };
    item = r;
  }
  const pkg = item ? null : await resolvePkg(ctx.tenantId, a.package_key);
  if (!item && !pkg) return { error: `Unknown package_key "${a.package_key}". Use a key from the design categories in the context.` };

  const theme = a.theme ? await gallery.resolveTheme(ctx.tenantId, a.theme) : null;
  const occasion = a.occasion ? await gallery.resolveOccasion(ctx.tenantId, a.occasion) : null;
  const addons = [];
  for (const ad of a.addons || []) {
    const p = await resolvePkg(ctx.tenantId, ad.package_key);
    if (!p || p.kind === 'package') return { error: `Unknown add-on "${ad.package_key}"` };
    addons.push({ package_id: p.id, quantity: ad.quantity });
  }

  const q = await pricing.quote({
    tenantId: ctx.tenantId, packageId: pkg?.id, galleryItemId: item?.id,
    themeId: theme?.id || lead.theme_id || null, occasionId: occasion?.id || lead.occasion_id || null,
    addons, km: lead.distance_km != null ? Number(lead.distance_km) : null, eventDate: lead.event_date || null,
  });
  if (!q.ok) {
    return {
      available: false, reason: q.reason,
      instruction: q.reason === 'below_min_quantity' ? `Minimum quantity is ${q.min_quantity}.`
        : 'There is no price set for this. Do not guess: tell the customer the team will share the price, and call handover_to_human.',
    };
  }

  const quote = await withTx(async (c) => {
    await c.query(
      `UPDATE quotes SET status = 'superseded' WHERE conversation_id = $1 AND package_id = $2
          AND gallery_item_id IS NOT DISTINCT FROM $3 AND status IN ('issued','negotiating')`, [ctx.conversationId, q.package_id, item?.id || null]);
    const { rows: [row] } = await c.query(
      `INSERT INTO quotes (tenant_id, lead_id, conversation_id, package_id, theme_id, gallery_item_id, pricing_rule_id, negotiation_rule_id,
                           list_price, addons_total, distance_charge, discount_amount, final_price, floor_price, line_items, valid_until, created_by_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$12,$13,$14, now() + interval '7 days','bot') RETURNING id`,
      [ctx.tenantId, lead.id, ctx.conversationId, q.package_id, theme?.id || lead.theme_id || item?.theme_id || null, item?.id || null,
        q.pricing_rule_id, q.negotiation_rule_id, q.list_price, q.addons_total, q.distance_charge, q.full_price, q.floor_price, JSON.stringify(q.line_items)]);
    await c.query(
      `INSERT INTO quote_events (tenant_id, quote_id, conversation_id, event_type, offered_price, actor_type, metadata)
       VALUES ($1,$2,$3,'issued',$4,'bot',$5)`, [ctx.tenantId, row.id, ctx.conversationId, q.full_price, JSON.stringify({ run_id: ctx.runId })]);
    await c.query(`UPDATE leads SET package_id = $2, status = CASE WHEN status IN ('new','qualifying') THEN 'quoted' ELSE status END, last_activity_at = now() WHERE id = $1`,
      [lead.id, q.package_id]);
    return row;
  });

  return {
    quote_id: quote.id,
    design: item?.title ? `${q.package.name} – ${item.title}` : q.package.name,
    design_price_range: q.design_range,
    price_items: q.line_items.map((l) => ({ item: l.label, amount: l.amount })),
    travel: q.distance ? (q.distance.serviceable ? { km: q.distance.km, charge: q.distance_charge } : 'outside the service area') : 'not known yet: ask for the venue location',
    total_price: q.full_price,
    can_discount: q.floor_price < q.full_price,
    note: q.unconfirmed.length ? 'Some prices are estimates; say "approx." and that the team confirms the final amount.' : undefined,
  };
}

// ── send_photos ─────────────────────────────────────────────────
// Designs that don't suit who the event is for (PostgreSQL regexes over the title and theme).
const GIRL_DESIGNS = 'barbie|princess|fairy|frozen|elsa|unicorn|mermaid|hello kitty|tangled|rapunzel|powerpuff|butterfly|moana|minnie|k-?pop|\\ygirl|\\ypink\\y|lady|ladies';
const BOY_DESIGNS = 'spider|batman|avengers|superhero|hulk|iron ?man|captain america|\\ycars\\y|racing|transformers|football|cricket|roblox|boss baby|vehicles|construction|\\yboy';
const GROWN_UP_DESIGNS = '\\y(1[3-9]|[2-9][0-9]|1[0-9]{2})(st|nd|rd|th)\\y|anniversary|wedding|retirement|bachelor|bride|groom|engagement|sweet ?(16|sixteen)|happy ?married|forever';
const KID_DESIGNS = 'cocomelon|peppa|paw patrol|baby shark|masha|teddy|mickey|minnie|boss baby|cradle|welcome baby|\\ybaby\\y|\\y1st\\y|first birthday';

/** Gallery photos to leave out for this person: the other gender's themes, grown-up milestones for kids. */
async function unsuitable(ctx, a, lead) {
  const notes = String(lead?.notes || '');
  const forWhom = a.for_whom || (/\bfor:?\s*(a\s+)?(baby\s+)?boy\b/i.test(notes) ? 'boy' : /\bfor:?\s*(a\s+)?(baby\s+)?girl\b/i.test(notes) ? 'girl' : null);
  const kid = forWhom === 'boy' || forWhom === 'girl' || forWhom === 'kid' || (a.age != null && a.age < 13);
  const adult = forWhom === 'adult' || (a.age != null && a.age >= 18);
  const pats = [];
  if (forWhom === 'boy') pats.push(GIRL_DESIGNS);
  if (forWhom === 'girl') pats.push(BOY_DESIGNS);
  if (kid) pats.push(GROWN_UP_DESIGNS);
  if (adult) pats.push(KID_DESIGNS);
  if (!pats.length) return [];
  const { rows } = await query(
    `SELECT i.id FROM gallery_items i LEFT JOIN themes t ON t.id = i.theme_id
      WHERE i.tenant_id = $1 AND (coalesce(i.title, '') || ' ' || coalesce(i.source_path, '') || ' ' || coalesce(t.name, '')) ~* $2`,
    [ctx.tenantId, pats.map((p) => `(${p})`).join('|')]);
  return rows.map((r) => r.id);
}

async function sendPhotos(a, ctx) {
  const cfg = ctx.toolConfig.send_photos || {};
  const lead = await leads.get(ctx.conversationId);
  const { rows: sent } = await query(`SELECT DISTINCT gallery_item_id FROM messages WHERE conversation_id = $1 AND gallery_item_id IS NOT NULL`, [ctx.conversationId]);
  // Always a batch of 5 (the owner's rule), unless fewer are left.
  const limit = Math.min(5, cfg.max_count || 5);
  // Models often put a design category in `theme` ("ring frame"): use it as the category.
  let { theme } = a;
  let packageRef = a.package_key;
  if (theme && !(await gallery.resolveTheme(ctx.tenantId, theme))) {
    const p = await gallery.resolvePackage(ctx.tenantId, theme);
    if (p) { packageRef = packageRef || p.key; theme = undefined; }
  }
  const r = await gallery.searchPhotos({
    tenantId: ctx.tenantId,
    theme: theme || (a.theme ? undefined : lead?.theme_name) || undefined,
    occasion: a.occasion || lead?.occasion_name || undefined,
    packageRef: packageRef || (lead?.package_id && !theme ? lead.package_id : undefined),
    budgetMin: a.budget_min ?? (lead?.budget_min != null ? Number(lead.budget_min) : null),
    budgetMax: a.budget_max ?? (lead?.budget_max != null ? Number(lead.budget_max) : null),
    style: a.style, excludeItemIds: [...sent.map((s) => s.gallery_item_id), ...(await unsuitable(ctx, a, lead))], limit,
    upsellPct: cfg.budget_upsell_pct ?? 15, spread: cfg.spread_across_packages ?? true,
  });
  for (const it of r.items) {
    await sendFromTool(ctx, 'image', { link: it.url, caption: it.caption }, { galleryItemId: it.id });
  }
  const notes = {
    cheaper: 'Nothing in the budget for this theme; these are the closest cheaper designs. Say so.',
    above_budget: 'Everything in this theme costs more than the budget; these are the cheapest. Say so kindly.',
    no_match: 'No photos for this combination. Tell the customer honestly and suggest one of the suggested themes.',
    unknown_theme: 'This theme is not in our gallery. Offer the suggested themes, or say the team can do custom designs (handover).',
  };
  return {
    sent: r.items.map((it) => ({ photo_id: it.id, title: it.title, category: it.package, price_range: [it.price_min, it.price_max], fit: it.fit })),
    already_sent_before: sent.length,
    note: r.fallback ? notes[r.fallback] : (r.items.length ? 'Photos are sent with their captions; do not repeat prices one by one, just ask which they like.' : 'No new photos left for this request.'),
    suggested_themes: r.suggestions?.map((s) => s.name),
  };
}

// ── estimate_from_photo ─────────────────────────────────────────
/** Bytes of a customer photo: uploaded in the test chat, or fetched from Meta. */
async function photoBytes(m) {
  if (m.data) return { buffer: m.data, mime: m.mime_type || 'image/jpeg' };
  if (!m.wa_media_id || !m.whatsapp_account_id) throw new Error('photo not available');
  const account = await getForSending(m.whatsapp_account_id);
  const info = await graph.mediaInfo(m.wa_media_id, account.token);
  const res = await graph.downloadMedia(info.url, account.token);
  return { buffer: Buffer.from(await res.arrayBuffer()), mime: m.mime_type || res.headers.get('content-type') || 'image/jpeg' };
}

// Only the customer price range goes back to the model: the cost and the lowest price stay in the
// quote (every amount in a tool result may be said to the customer).
async function estimateFromPhoto(a, ctx) {
  const { rows: [m] } = await query(
    `SELECT m.id, md.data, md.mime_type, md.wa_media_id, cv.whatsapp_account_id
       FROM messages m JOIN media md ON md.id = m.media_id JOIN conversations cv ON cv.id = m.conversation_id
      WHERE m.conversation_id = $1 AND m.direction = 'inbound' AND m.message_type = 'image'
      ORDER BY m.created_at DESC LIMIT 1`, [ctx.conversationId]);
  if (!m) return { error: 'The customer has not sent a photo in this chat. Ask them to send the photo of the design they like.' };

  const { rows: [prev] } = await query(
    `SELECT q.id, e.metadata FROM quotes q JOIN quote_events e ON e.quote_id = q.id AND e.event_type = 'issued'
      WHERE q.conversation_id = $1 AND q.status IN ('issued','negotiating') AND e.metadata->>'photo_message_id' = $2
      ORDER BY q.created_at DESC LIMIT 1`, [ctx.conversationId, m.id]);
  if (prev) return prev.metadata.reply;                      // same photo: same answer

  const records = await costbook.usableRecords(ctx.tenantId);
  const rateRows = await costbook.rates(ctx.tenantId);
  if (!rateRows.some((r) => r.customer_unit != null)) {
    return { error: 'No cost book yet, so a photo cannot be priced. Say the team will check the design and share the price, and call handover_to_human.' };
  }
  const img = await photoBytes(m);
  const seen = await vision.readPhoto(ctx.cfg, img.buffer, img.mime);
  ctx.addUsage?.(seen.usage);
  if (!seen.features.is_decoration || !Object.keys(seen.features.counts).length) {
    return { not_a_decoration: true, instruction: 'This photo does not look like a balloon decoration. Ask what they would like, or offer to show our designs.' };
  }
  const margin = Number(ctx.cfg.settings?.estimate_min_margin_pct ?? 25);
  const e = costbook.estimate(seen.features, rateRows, records, margin);
  if (!e.high) return { error: 'Could not price this photo. Say the team will check it and share the price, and call handover_to_human.' };

  const lead = await leads.getOrCreate(ctx.tenantId, ctx.conversationId);
  const travel = lead.distance_charge != null ? Number(lead.distance_charge) : 0;
  const reply = {
    approx_range: [e.low, e.high],
    ...(travel ? { travel_charge: travel, total_price_upto: e.high + travel } : {}),
    seen: e.lines.filter((l) => l.qty > 0 && !['transport', 'labour', 'consumables', 'food'].includes(l.kind)).map((l) => `${l.qty} × ${l.label}`),
    theme: seen.features.theme || null,
    travel: travel ? 'included in total_price_upto' : 'not included: ask for the venue location when they want the total',
    instruction: 'Say it is approx. this range for a setup like the photo, and that the team confirms the exact items and final amount. '
      + 'Do not list item prices. For a discount request use check_negotiation_limit as usual.',
  };
  const { rows: [pkg] } = await query(`SELECT id FROM packages WHERE tenant_id = $1 AND key = 'photo_estimate' AND deleted_at IS NULL`, [ctx.tenantId]);
  if (!pkg) return { error: 'Photo pricing is not set up. Say the team will share the price, and call handover_to_human.' };
  const { rows: [rule] } = await query(`SELECT id FROM negotiation_rules WHERE tenant_id = $1 AND scope = 'global' LIMIT 1`, [ctx.tenantId]);
  const quote = await withTx(async (c) => {
    await c.query(`UPDATE quotes SET status = 'superseded' WHERE conversation_id = $1 AND package_id = $2 AND status IN ('issued','negotiating')`, [ctx.conversationId, pkg.id]);
    const { rows: [row] } = await c.query(
      `INSERT INTO quotes (tenant_id, lead_id, conversation_id, package_id, negotiation_rule_id, list_price, addons_total, distance_charge,
                           discount_amount, final_price, floor_price, line_items, valid_until, created_by_type)
       VALUES ($1,$2,$3,$4,$5,$6,0,$7,0,$8,$9,$10, now() + interval '7 days','bot') RETURNING id`,
      [ctx.tenantId, lead.id, ctx.conversationId, pkg.id, rule?.id || null, e.high, travel, e.high + travel, Math.min(e.floor, e.high) + travel,
        JSON.stringify(e.lines.map((l) => ({ label: `${l.label} × ${l.qty}`, amount: l.customer })))]);
    await c.query(
      `INSERT INTO quote_events (tenant_id, quote_id, conversation_id, event_type, offered_price, actor_type, metadata)
       VALUES ($1,$2,$3,'issued',$4,'bot',$5)`,
      [ctx.tenantId, row.id, ctx.conversationId, e.high + travel, JSON.stringify({
        run_id: ctx.runId, photo_message_id: m.id, features: seen.features, store_cost: e.store, floor: e.floor, similar: e.similar,
        missing_rates: e.missing, vision_usage: seen.usage, reply: { ...reply, quote_id: row.id } })]);
    await c.query(`UPDATE leads SET package_id = $2, status = CASE WHEN status IN ('new','qualifying') THEN 'quoted' ELSE status END, last_activity_at = now() WHERE id = $1`, [lead.id, pkg.id]);
    return row;
  });
  return { quote_id: quote.id, ...reply };
}

// ── distance ────────────────────────────────────────────────────
async function geocode(address) {
  if (!env.GOOGLE_MAPS_API_KEY) return null;
  const qs = new URLSearchParams({ address: `${address}, Hyderabad`, region: 'in', key: env.GOOGLE_MAPS_API_KEY });
  const res = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?${qs}`, { signal: AbortSignal.timeout(8000) });
  const j = await res.json();
  const loc = j?.results?.[0]?.geometry?.location;
  return loc ? { lat: loc.lat, lng: loc.lng } : null;
}

async function calculateDistance(a, ctx) {
  const lead = await leads.getOrCreate(ctx.tenantId, ctx.conversationId);
  let loc = a.latitude != null && a.longitude != null ? { lat: a.latitude, lng: a.longitude } : null;
  if (!loc && a.address) loc = await geocode(a.address);
  if (!loc && lead.venue_lat != null) loc = { lat: Number(lead.venue_lat), lng: Number(lead.venue_lng) };
  if (!loc) return { need_location: true, instruction: 'Ask for the venue location pin: call request_location.' };

  let r;
  try {
    r = await pricing.distanceQuote({ tenantId: ctx.tenantId, location: loc });
  } catch (err) {
    if (err.status === 409) {
      ctx.handover = { trigger: 'system', reason: 'Travel charge needed but the base location is not set in Pricing & Rules' };
      return { error: 'Travel charge cannot be calculated right now. The team will confirm it.' };
    }
    throw err;
  }
  await query(
    `UPDATE leads SET venue_lat = $2, venue_lng = $3, venue_address = COALESCE($4, venue_address), distance_km = $5,
            distance_charge = $6, distance_method = $7, last_activity_at = now() WHERE id = $1`,
    [lead.id, loc.lat, loc.lng, a.address || null, r.km, r.serviceable ? r.charge : null, r.lookup?.method === 'google' ? 'google' : 'haversine']);
  if (!r.serviceable) {
    ctx.handover = { trigger: 'out_of_area', reason: `Venue is ${r.km} km away: outside the service area`, metadata: { km: r.km } };
    return { km: r.km, serviceable: false, instruction: 'Outside our usual area: the team will check and reply. Do not quote a travel charge.' };
  }
  return { km: r.km, serviceable: true, travel_charge: r.charge, band: r.label, note: 'Call get_pricing again so the quote includes travel.' };
}

// ── negotiation ─────────────────────────────────────────────────
async function checkNegotiation(a, ctx) {
  const { rows: [q] } = a.quote_id
    ? await query(`SELECT * FROM quotes WHERE id = $1 AND conversation_id = $2`, [a.quote_id, ctx.conversationId])
    : await query(`SELECT * FROM quotes WHERE conversation_id = $1 AND status IN ('issued','negotiating','accepted')
                    ORDER BY created_at DESC LIMIT 1`, [ctx.conversationId]);
  if (!q) return { error: 'No quote yet: call get_pricing first.' };
  if (['superseded', 'expired', 'escalated'].includes(q.status)) return { error: `That quote is ${q.status}; use the latest quote_id.` };

  const full = Number(q.list_price) + Number(q.addons_total) + Number(q.distance_charge);
  const floor = Number(q.floor_price);
  const currentAsk = Number(q.final_price);
  const { rows: [rule] } = q.negotiation_rule_id
    ? await query(`SELECT * FROM negotiation_rules WHERE id = $1`, [q.negotiation_rule_id]) : { rows: [null] };
  const before = await leads.negotiationState(ctx.conversationId);
  const r = engine.negotiate({ full, floor, offer: a.requested_price, currentAsk, roundsUsed: q.rounds_used, rule });

  // Bargaining is over (3 asks, or already at our lowest): the price stays, no more discount talk.
  // The bot keeps helping with everything else; nobody is pulled in.
  if (r.decision !== 'accept' && before.over) {
    await query(
      `INSERT INTO quote_events (tenant_id, quote_id, conversation_id, event_type, requested_price, offered_price, actor_type, metadata)
       VALUES ($1,$2,$3,'counter_request',$4,NULL,'customer',$5)`,
      [ctx.tenantId, q.id, ctx.conversationId, a.requested_price, JSON.stringify({ after_limit: true, run_id: ctx.runId })]);
    return {
      quote_id: q.id, decision: 'no_more_discount', price: currentAsk, is_lowest: true,
      instruction: `Bargaining is over: ${inr(currentAsk)} is the final price. Say so kindly in one short line, without apologising at length, `
        + 'and do not discuss discounts again in this chat. Keep helping with anything else (design, date, venue, booking).',
    };
  }
  const status = r.decision === 'accept' ? 'accepted' : 'negotiating';
  const last = r.decision !== 'accept' && before.asks + 1 >= leads.NEGOTIATION_LIMIT;
  await withTx(async (c) => {
    await c.query(
      `UPDATE quotes SET final_price = $2, discount_amount = $3, rounds_used = $4, status = $5 WHERE id = $1`,
      [q.id, r.price, full - r.price, r.rounds_used, status]);
    await c.query(
      `INSERT INTO quote_events (tenant_id, quote_id, conversation_id, event_type, requested_price, offered_price, actor_type, metadata)
       VALUES ($1,$2,$3,'counter_request',$4,NULL,'customer','{}'), ($1,$2,$3,$5,$4,$6,'bot',$7)`,
      [ctx.tenantId, q.id, ctx.conversationId, a.requested_price,
        r.decision === 'accept' ? 'accepted' : 'counter_offer', r.price,
        JSON.stringify({ decision: r.decision, rounds_used: r.rounds_used, run_id: ctx.runId })]);
    await c.query(`UPDATE leads SET status = 'negotiating', last_activity_at = now() WHERE id = $1 AND status IN ('quoted','qualifying','new')`, [q.lead_id]);
  });

  const final = r.decision === 'final_offer' || last;
  return {
    quote_id: q.id,
    decision: r.decision === 'accept' ? 'accept' : final ? 'final_offer' : 'counter',
    price: r.price,
    is_lowest: r.at_floor || final,
    instruction: r.decision === 'accept' ? `Agree to ${inr(r.price)}.`
      : !final ? `Offer ${inr(r.price)} warmly. Do not call it your best or final price, and do not go lower in this message.`
        : `${inr(r.price)} is the final price. Say so kindly and mention the value (setup, quality, on time); do not offer anything lower, now or later.`,
  };
}

// ── booking ─────────────────────────────────────────────────────
async function createBooking(a, ctx) {
  const lead = await leads.get(ctx.conversationId);
  const { rows: [q] } = a.quote_id
    ? await query(`SELECT id, status FROM quotes WHERE id = $1 AND conversation_id = $2`, [a.quote_id, ctx.conversationId])
    : await query(`SELECT id, status FROM quotes WHERE conversation_id = $1 AND status IN ('accepted','negotiating','issued')
                    ORDER BY (status = 'accepted') DESC, created_at DESC LIMIT 1`, [ctx.conversationId]);
  if (!q) return { error: 'No price agreed yet: call get_pricing first.' };
  const eventDate = a.event_date || lead?.event_date;
  const venue = a.venue_address || lead?.venue_address || (lead?.venue_lat != null ? `Location pin (${Number(lead.venue_lat).toFixed(5)}, ${Number(lead.venue_lng).toFixed(5)})` : null);
  const missing = [!eventDate && 'event date', !venue && 'venue address'].filter(Boolean);
  if (missing.length) return { error: `Ask for the ${missing.join(' and ')} first.` };

  const lt = await bookings.leadTimeOk(ctx.tenantId, eventDate, a.event_time || lead?.event_time);
  if (!lt.ok) {
    ctx.handover = { trigger: 'date_unavailable', reason: `Event on ${eventDate} is less than ${lt.hours} hours away`, metadata: { event_date: eventDate } };
    return { error: 'Too soon to book automatically: the team will check if it is possible.' };
  }
  try {
    const r = await bookings.createFromQuote({
      tenantId: ctx.tenantId, quoteId: q.id, eventDate, eventTime: a.event_time || lead?.event_time || null, venueAddress: venue,
      guestCount: lead?.guest_count || null, specialRequests: a.special_requests || null, createdBy: { type: 'bot' },
    });
    const b = r.booking;
    const travelPending = Number(b.distance_charge) === 0 && lead?.distance_km == null;
    // tell the team in the chat
    await query(
      `INSERT INTO messages (tenant_id, conversation_id, contact_id, direction, sender_type, message_type, body, status, is_internal_note, ai_run_id)
       SELECT $1, id, contact_id, 'outbound', 'system', 'text', $3, 'sent', true, $4 FROM conversations WHERE id = $2`,
      [ctx.tenantId, ctx.conversationId, `📅 Booking ${b.booking_code} created by the bot: ${b.event_date}, ${inr(b.agreed_price)}, advance ${inr(b.advance_amount)} pending${travelPending ? '\n⚠️ Travel charge not included (no venue pin): confirm it with the customer.' : ''}`, ctx.runId]);
    return {
      booking_code: b.booking_code,
      event_date: b.event_date,
      agreed_price: Number(b.agreed_price),
      advance_amount: Number(b.advance_amount),
      balance_amount: Number(b.agreed_price) - Number(b.advance_amount),
      pay_to: r.upi ? { upi_id: r.upi.vpa, name: r.upi.name } : null,
      travel_charge: travelPending ? 'not included yet: the team confirms it' : Number(b.distance_charge),
      instruction: Number(b.advance_amount) > 0
        ? `Share the booking code, the advance (${inr(b.advance_amount)})${r.upi ? ` and the UPI ID ${r.upi.vpa}` : ''}. Ask them to send a payment screenshot; the team confirms once it arrives.${r.upi ? '' : ' The team will share payment details.'}`
        : 'Share the booking code and say the team will share the payment details here shortly. The team is already notified: do not hand over.',
    };
  } catch (err) {
    if (err.details?.code === 'capacity') {
      ctx.handover = { trigger: 'date_unavailable', reason: `${eventDate} is fully booked (${err.details.count}/${err.details.max})`, metadata: { event_date: eventDate } };
      return { error: 'That date is fully booked. The team will check other options.' };
    }
    if (err.details?.code === 'already_booked') return { already_booked: err.details.booking_code };
    if (err.status && err.status < 500) return { error: err.message };
    throw err;
  }
}

// ── handover ────────────────────────────────────────────────────
function triggerFor(reason) {
  const r = reason.toLowerCase();
  if (/discount|price|cheaper|negotiat/.test(r)) return 'discount_limit';
  if (/area|distance|far|location/.test(r)) return 'out_of_area';
  if (/date|slot|available|booked/.test(r)) return 'date_unavailable';
  if (/person|human|team|call|speak|talk|agent|manager/.test(r)) return 'customer_request';
  return 'system';
}

async function handover(a, ctx) {
  ctx.handover = { trigger: triggerFor(a.reason), reason: a.reason, summary: a.summary };
  return { status: 'handed_over', instruction: 'Stop here; the team takes over this chat.' };
}

async function requestLocation(a, ctx) {
  const text = a.prompt_text || ctx.toolConfig.request_location?.default_prompt_text || 'Please share the venue location 📍';
  await sendFromTool(ctx, 'location_request', { text });
  return { sent: true, note: 'The location button is sent; wait for the pin.' };
}

async function updateLead(a, ctx) {
  const today = leads.todayIST();
  let pastDate = null;
  if (a.event_date && a.event_date < today) { pastDate = a.event_date; a = { ...a }; delete a.event_date; }
  const l = await leads.update(ctx.tenantId, ctx.conversationId, a);
  return {
    saved: Object.keys(a),
    ...(pastDate ? { error: `${pastDate} is in the past (today is ${today}). Check the year, or ask the customer for the date again.` } : {}),
    still_missing: leads.missingFields(l),
  };
}

// The event date is asked first: no photos or prices before it (AI Agent → Behaviour can turn this
// off), unless the customer said the date is not fixed yet. Direct calls without an agent config
// (scripts, tests) are not gated.
const ASK_DATE = 'The event date is not known yet: ask for it in this reply (the date comes first).';
const NEED_DATE = 'Ask for the event date first: photos and prices come after it. Save it with update_lead. '
  + 'Only if the customer says the date is not fixed yet, call this again with date_not_fixed: true.';
const ASK_VENUE = 'Where the event is is not known yet: in this reply also ask for the area or the location pin.';
const hasVenue = (l) => !!(l?.venue_address || l?.venue_lat != null);

function dateFirst(fn) {
  return async ({ date_not_fixed: notFixed, ...a }, ctx) => {
    const lead = await leads.get(ctx.conversationId);
    const required = ctx.cfg ? leads.rules(ctx.cfg.settings || {}).requireEventDate : false;
    if (required && !lead?.event_date && !notFixed) return { error: NEED_DATE };
    const result = await fn(a, ctx);
    if (!result || result.error) return result;
    const after = (lead?.event_date || notFixed) && hasVenue(lead) ? lead : await leads.get(ctx.conversationId);
    const hints = {};
    if (!after?.event_date && !notFixed) hints.ask_date = ASK_DATE;
    // The venue is asked early too (with the date), not after many messages.
    if (!hasVenue(after)) hints.ask_venue = ASK_VENUE;
    return Object.keys(hints).length ? { ...result, ...hints } : result;
  };
}

// ── follow-ups ──────────────────────────────────────────────────
function inQuietHours(date, [from, to]) {
  const ist = new Date(date.getTime() + 330 * 60_000);
  const hm = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const m = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  return m(from) > m(to) ? hm >= m(from) || hm < m(to) : hm >= m(from) && hm < m(to);
}

async function scheduleFollowup(a, ctx) {
  const cfg = ctx.toolConfig.schedule_followup || { max_days_ahead: 30, quiet_hours: ['21:30', '08:30'] };
  let at = new Date(a.send_at);
  if (Number.isNaN(at.getTime())) return { error: 'send_at must be an ISO date-time' };
  const now = Date.now();
  if (at.getTime() < now + 10 * 60_000) return { error: 'Pick a time at least 10 minutes from now' };
  if (at.getTime() > now + cfg.max_days_ahead * 86_400_000) return { error: `At most ${cfg.max_days_ahead} days ahead` };
  // never at night: move to the end of quiet hours (IST)
  for (let i = 0; i < 48 && inQuietHours(at, cfg.quiet_hours); i += 1) at = new Date(at.getTime() + 30 * 60_000);
  const guard = checkPrices(a.message, ctx.allowed);
  if (!guard.ok) return { error: `The follow-up mentions prices no tool issued (${guard.unknown.join(', ')}). Remove them.` };

  const { rows: [conv] } = await query(`SELECT contact_id FROM conversations WHERE id = $1`, [ctx.conversationId]);
  const lead = await leads.get(ctx.conversationId);
  const { rows: [f] } = await query(
    `INSERT INTO followups (tenant_id, contact_id, conversation_id, lead_id, kind, idempotency_key, scheduled_at, content)
     VALUES ($1,$2,$3,$4,'bot_scheduled',$5,$6,$7) RETURNING id, scheduled_at`,
    [ctx.tenantId, conv.contact_id, ctx.conversationId, lead?.id || null, `bot:${ctx.conversationId}:${at.toISOString()}`, at, JSON.stringify({ type: 'text', text: a.message })]);
  await enqueue({ tenantId: ctx.tenantId, name: 'send_followup', payload: { followup_id: f.id }, runAt: at, uniqueKey: `followup:${f.id}` });
  return { scheduled_for: f.scheduled_at, note: 'It is cancelled automatically if the customer replies first.' };
}

const HANDLERS = {
  get_pricing: dateFirst(getPricing),
  estimate_from_photo: dateFirst(estimateFromPhoto),
  send_photos: dateFirst(sendPhotos),
  calculate_distance_charge: calculateDistance,
  check_negotiation_limit: checkNegotiation,
  create_booking: createBooking,
  handover_to_human: handover,
  request_location: requestLocation,
  update_lead: updateLead,
  schedule_followup: scheduleFollowup,
};

module.exports = { HANDLERS, triggerFor, inQuietHours };
