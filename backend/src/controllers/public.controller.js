/**
 * @module controllers/public.controller
 * @description Public (API-key guarded) endpoints for external frontends such
 * as the web frontend. These are NOT behind JWT — they are the channel
 * through which a website visitor previews their chart and places an order that
 * lands in the same CRM as WhatsApp orders.
 */

'use strict';

const db = require('../db');
const clientRouter = require('../services/clientRouter');
const { generateOrderId } = require('../services/gemini');
const { creditIfPaid } = require('../services/salesCredit');
const { trackView } = require('../services/orderTracking');
const { calculateVedicChart } = require('../services/vedicChart');
const { generateTeaserReading } = require('../services/teaserReading');
const { calculateMatch, matchHash, normalizePerson } = require('../services/matchmaking');
const { getFreeAstroKey } = require('../services/clientKeys');
const { generateDeepMatchAnalysis } = require('../services/deepMatchAnalysis');

// No default: an unset WEB_CLIENT_ID must fail loudly rather than route the
// public site's traffic and orders into whichever tenant happened to be first.
const WEB_CLIENT_ID = process.env.WEB_CLIENT_ID || null;
if (!WEB_CLIENT_ID) console.warn('[PUBLIC] WEB_CLIENT_ID is not set — public endpoints will return 503');

/**
 * Validate and coerce the shared birth payload used by both endpoints.
 * Accepts numeric or string values; returns a normalized object or throws.
 */
function parseBirth(body) {
  const { year, month, day, hour, minute, lat, lng } = body;
  const nums = { year, month, day, hour, minute, lat, lng };
  for (const [k, v] of Object.entries(nums)) {
    if (v == null || v === '' || Number.isNaN(Number(v))) {
      throw new Error(`Missing or invalid birth field: ${k}`);
    }
  }
  return {
    year: Number(year), month: Number(month), day: Number(day),
    hour: Number(hour), minute: Number(minute),
    lat: Number(lat), lng: Number(lng),
    tz_str:       body.tz_str,
    ayanamsha:    body.ayanamsha,
    house_system: body.house_system,
    node_type:    body.node_type,
    vargas:       body.vargas,
    dasha_levels: body.dasha_levels,
  };
}

/**
 * POST /public/chart — return the vedic chart for a birth (cached).
 * Body: { year, month, day, hour, minute, lat, lng, [tz_str, ...] }
 * Response: { ok, cached, data, teaser } where `data` is the full freeastroapi
 * response and `teaser` is an array of up to 3 { topic, teaser } sections (or
 * null) — only the topics Gemini chose are ever generated/sent; the rest are
 * rendered client-side as static locked cards with no server-sent content.
 */
async function publicChart(req, res) {
  let birth;
  try { birth = parseBirth(req.body); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  try {
    // Use the same freeastroapi key as the working horoscope flow: prefer the
    // plugin config key stored in the DB, fall back to the env var.
    const apiKey = await getFreeAstroKey(WEB_CLIENT_ID);

    const { data, cached, hash } = await calculateVedicChart(birth, apiKey);

    // Best-effort teaser: one Gemini call per unique chart (cached by the same
    // birth_hash), never blocks or fails the chart response.
    let teaser = null;
    try { teaser = await generateTeaserReading(data, hash, WEB_CLIENT_ID); } catch { /* non-fatal */ }

    res.json({ ok: true, cached, data, teaser });
  } catch (e) {
    const status = e.response?.status;
    const detail = e.response?.data ? JSON.stringify(e.response.data) : e.message;
    console.error('[PUBLIC-CHART]', status || '', detail);
    res.status(502).json({ error: 'Chart calculation failed' });
  }
}

// Statuses that mean money has already been received for an order. Kept in
// sync with PAID_STATUSES in orders.controller.js / metaConversions.js.
const PAID_STATUSES = ['payment_received', 'paid', 'delivered', 'done', 'complete'];

/**
 * POST /public/orders — create (or upgrade) a web order from the web FE.
 * Body: { phone_number, custom_fields: { customer_name, birth_date, birth_time,
 *         birth_place, lat, lng, selected_service, service_price, ... },
 *         notes?, existing_order_id? }
 *
 * - With a selected service the order lands in the CRM as `pending-payment`
 *   (customer pays by bank transfer + WhatsApp receipt, or by card via Stripe).
 * - Without one, the visitor only generated their free chart: it is stored as a
 *   `chart_generated` lead so it never counts as an order awaiting action.
 * - `existing_order_id` upgrades that earlier lead in place instead of creating
 *   a second row for the same person. Guarded on phone AND birth date so one
 *   person's order is never merged into another person's lead.
 */
/**
 * A phone number as WhatsApp reports it: digits only, country code first
 * ("0776891125", "+94 77 689 1125" and "776891125" all become "94776891125").
 * Website forms get the local format; stored that way, a web order belongs to
 * a different customer than the same person's WhatsApp chat. Numbers already
 * carrying another country code are kept as digits. Returns '' if too short.
 */
function toWhatsAppPhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 && d.startsWith('0')) d = '94' + d.slice(1);
  else if (d.length === 9 && d.startsWith('7')) d = '94' + d;
  return d.length >= 9 && d.length <= 15 ? d : '';
}

/**
 * POST /public/wa-ref — the website saves a WhatsApp tap's ad source under a
 * short code (see services/webReferrals.js). Body: { code, fields }.
 */
async function publicWaRef(req, res) {
  try {
    const ok = await require('../services/webReferrals').saveCode(WEB_CLIENT_ID, req.body?.code, req.body?.fields);
    res.status(ok ? 200 : 400).json({ ok });
  } catch (e) {
    console.error('[PUBLIC-WA-REF]', e.message);
    res.status(500).json({ ok: false });
  }
}

async function publicCreateOrder(req, res) {
  const { custom_fields, notes, existing_order_id } = req.body || {};
  if (!req.body?.phone_number) return res.status(400).json({ error: 'phone_number required' });
  const phone_number = toWhatsAppPhone(req.body.phone_number);
  if (!phone_number) return res.status(400).json({ error: 'Invalid phone number' });
  if (!custom_fields || typeof custom_fields !== 'object') {
    return res.status(400).json({ error: 'custom_fields object required' });
  }

  try {
    const client = await clientRouter.getClientById(WEB_CLIENT_ID);
    if (!client) {
      // Name the id we looked up (not secret) so a wrong/missing WEB_CLIENT_ID
      // is obvious from the website's error message and the server log.
      console.error(`[PUBLIC-ORDER] client '${WEB_CLIENT_ID}' not found (WEB_CLIENT_ID ${process.env.WEB_CLIENT_ID ? 'set' : 'unset, using default'})`);
      return res.status(500).json({ error: `Web client not configured (looked up '${WEB_CLIENT_ID}')` });
    }

    const fields = { ...custom_fields, source: 'web' };
    // salesCredit values a sale from custom_fields.price; the site sends the
    // catalog price as service_price, so record it where income reads it.
    if (fields.service_price != null && fields.price == null) fields.price = String(fields.service_price);
    const hasService = !!(fields.selected_service || fields.service_price);
    const status = hasService ? 'pending-payment' : 'chart_generated';

    // Ensure customer row exists (FK constraint on orders.phone_number)
    await db.pgQuery(
      `INSERT INTO customers (phone_number, client_id) VALUES ($1, $2) ON CONFLICT (phone_number) DO NOTHING`,
      [phone_number, WEB_CLIENT_ID]
    );
    if (fields.customer_name) {
      // Only fill a blank name: this number may already be a WhatsApp contact,
      // and a web order is often for someone else (a child, a partner).
      await db.pgQuery(`UPDATE customers SET name=$1 WHERE phone_number=$2 AND (name IS NULL OR name='' OR name='N/A')`, [fields.customer_name, phone_number]);
    }

    let orderId = null;
    if (existing_order_id) {
      const { rows } = await db.pgQuery(
        `SELECT order_id, phone_number, status, custom_fields FROM orders WHERE order_id=$1 AND client_id=$2`,
        [String(existing_order_id), WEB_CLIENT_ID]
      );
      const existing = rows[0];
      if (existing
          && toWhatsAppPhone(existing.phone_number) === phone_number
          && existing.status === 'chart_generated'
          && (existing.custom_fields?.birth_date || null) === (fields.birth_date || null)) {
        orderId = existing.order_id;
        await db.updateOrderCustomFields(orderId, { ...(existing.custom_fields || {}), ...fields });
        if (existing.phone_number !== phone_number) {
          await db.pgQuery(`UPDATE orders SET phone_number=$1 WHERE order_id=$2`, [phone_number, orderId]);
        }
      }
    }

    if (!orderId) {
      orderId = await generateOrderId(client);
      await db.insertOrder(orderId, phone_number, WEB_CLIENT_ID, fields);
    }
    await db.pgQuery(`UPDATE orders SET status=$1 WHERE order_id=$2`, [status, orderId]);
    if (notes) {
      await db.pgQuery(`UPDATE orders SET notes=$1 WHERE order_id=$2`, [notes, orderId]);
    }

    // The customer's private order page (/r/<token>): status, receipt, report.
    let token = null;
    try { token = await require('../services/reportDelivery').ensureToken(orderId, WEB_CLIENT_ID); } catch { /* link is optional */ }
    res.json({ ok: true, order_id: orderId, track_token: token });
  } catch (e) {
    console.error('[PUBLIC-ORDER]', e.message);
    res.status(500).json({ error: 'Could not create order' });
  }
}

// Order statuses a website order can still be paid from.
const PAYABLE_STATUSES = ['pending-payment', 'pending', 'payment_identified'];

/** Load a web-client order, or null. */
async function loadWebOrder(orderId) {
  const { rows } = await db.pgQuery(
    `SELECT order_id, phone_number, client_id, status, custom_fields FROM orders WHERE order_id=$1 AND client_id=$2`,
    [orderId, WEB_CLIENT_ID]
  );
  return rows[0] || null;
}

/**
 * The price recorded when the order was taken, or null when unknown.
 *
 * The figure is found inside whatever was typed around it, as services/
 * salesCredit.js orderValue does. Dropping every character but digits and dots
 * kept the dot of "රු." and read "රු. 3,490" as .3490: a card payment for 0.349.
 */
function expectedPrice(cf) {
  for (const raw of [cf?.service_price, cf?.price]) {
    const m = String(raw ?? '').match(/[0-9][0-9, ]*(?:\.[0-9]+)?/);
    const n = m ? parseFloat(m[0].replace(/[, ]/g, '')) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * POST /public/orders/:id/payable — can this order take a card payment now?
 * Asked by the website BEFORE it opens Stripe Checkout, so a customer is never
 * sent to pay for an order the CRM can't record (missing, already paid, CRM
 * down — the website treats any non-2xx as "don't take the payment").
 * Response: { ok, payable, reason?, price, service }
 *
 * Also what lets a bare /order/<id> link take a card payment: an order made in
 * WhatsApp has no service or price in its link, so the website asks here.
 */
async function publicPayable(req, res) {
  const orderId = String(req.params.id || '');
  try {
    const order = await loadWebOrder(orderId);
    if (!order) return res.status(404).json({ error: 'Order not found', payable: false });
    const cf = order.custom_fields || {};
    const price = expectedPrice(cf);
    const service = cf.service_name || cf.selected_service || cf.product || null;
    // First name only, so the customer sees the order is theirs. Order ids run
    // in sequence and this page needs no login: never more than a first name.
    const name = String(cf.customer_name || '').trim().split(/\s+/)[0].slice(0, 30) || null;
    // Where the order is, so a paid customer who opens the link again sees its
    // progress, not a pay button. Stage and dates only: no report link.
    const t = trackView(order);
    const progress = { created_at: t.created_at, stage: t.stage, paid_via: t.paid_via, paid_at: t.paid_at, ready_at: t.ready_at };
    if (PAID_STATUSES.includes(order.status) || cf.online_payment?.status === 'captured') {
      return res.json({ ok: true, payable: false, reason: 'already_paid', price, service, name, ...progress });
    }
    if (!PAYABLE_STATUSES.includes(order.status)) {
      return res.json({ ok: true, payable: false, reason: `status_${order.status}`, price, service, name, ...progress });
    }
    res.json({ ok: true, payable: true, price, service, name, ...progress });
  } catch (e) {
    console.error('[PUBLIC-PAYABLE]', e.message);
    res.status(500).json({ error: 'Could not check order' });
  }
}

/**
 * POST /public/orders/:id/payment — record an online (Stripe) card payment, in
 * stages that keep the customer from being charged for anything the CRM did
 * not record. Called only by the website's server after it has verified the
 * Stripe webhook signature; guarded by x-api-key like every /public route.
 *
 * Body: { stage, reference, amount, currency, provider, reason? }
 *   stage 'authorized' — the card is HELD, not charged. Validates the order
 *     (exists, still payable, amount equals the order price) and records the
 *     hold. The website charges the card only after this succeeds; 404/409
 *     tell it to release the hold instead.
 *   stage 'captured'   — the money was taken. Marks the order paid and runs
 *     the same side effects as an owner marking it paid.
 *   stage 'released'   — the hold was cancelled; nothing was charged.
 * Every stage is idempotent on `reference` (Stripe retries webhooks).
 * amount is in major units (e.g. 2990 for LKR 2,990).
 */
async function publicConfirmPayment(req, res) {
  const orderId = String(req.params.id || '');
  const { amount, currency, provider, reference, reason } = req.body || {};
  const stage = req.body?.stage || 'captured';
  const paidAmount = Number(amount);
  if (!orderId || !reference || !['authorized', 'captured', 'released'].includes(stage)) {
    return res.status(400).json({ error: 'order id, reference and a valid stage required' });
  }
  if (stage !== 'released' && (!Number.isFinite(paidAmount) || paidAmount <= 0)) {
    return res.status(400).json({ error: 'amount required' });
  }

  try {
    const order = await loadWebOrder(orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const cf = order.custom_fields || {};
    const current = cf.online_payment || null;
    const sameRef = current?.reference === reference;
    const now = new Date().toISOString();
    const save = (online_payment, extra = {}) =>
      db.updateOrderCustomFields(orderId, { ...cf, ...extra, online_payment });

    if (stage === 'released') {
      if (sameRef && current.status !== 'captured') {
        await save({ ...current, status: 'released', released_at: now, ...(reason && { release_reason: String(reason).slice(0, 200) }) });
      }
      return res.json({ ok: true, order_id: orderId });
    }

    if (stage === 'authorized') {
      if (sameRef) return res.json({ ok: true, order_id: orderId, already_recorded: true });
      if (PAID_STATUSES.includes(order.status) || current?.status === 'captured') {
        return res.status(409).json({ error: 'Already paid' });
      }
      if (!PAYABLE_STATUSES.includes(order.status)) {
        return res.status(409).json({ error: `Order is ${order.status}` });
      }
      const expected = expectedPrice(cf);
      if (expected != null && expected !== paidAmount) {
        console.warn(`[PUBLIC-PAYMENT] ${orderId}: card hold ${paidAmount} != order price ${expected}, refusing`);
        return res.status(409).json({ error: 'Amount mismatch', expected });
      }
      await save({
        provider: provider || 'stripe',
        reference,
        amount: paidAmount,
        currency: (currency || 'lkr').toUpperCase(),
        status: 'authorized',
        authorized_at: now,
      });
      return res.json({ ok: true, order_id: orderId });
    }

    // stage === 'captured'
    if (sameRef && current.status === 'captured') {
      return res.json({ ok: true, order_id: orderId, already_recorded: true });
    }
    if (current && !sameRef && current.status === 'captured') {
      // A second, different card payment for an already card-paid order. The
      // money is taken, so record it loudly rather than drop it.
      console.error(`[PUBLIC-PAYMENT] ${orderId}: second captured payment ${reference} (first ${current.reference})`);
    }
    const expected = expectedPrice(cf);
    const mismatch = expected != null && expected !== paidAmount;
    await save({
      ...(sameRef ? current : {}),
      provider: provider || 'stripe',
      reference,
      amount: paidAmount,
      currency: (currency || 'lkr').toUpperCase(),
      status: 'captured',
      captured_at: now,
      ...(mismatch && { expected_amount: expected }),
    }, {
      // Same shape the AI receipt reader writes, so income counts it.
      payment_identified: {
        amount: String(paidAmount),
        date: now.slice(0, 10),
        bank: provider === 'stripe' || !provider ? 'Stripe (card)' : provider,
        ref: reference,
      },
    });

    const alreadyPaid = PAID_STATUSES.includes(order.status);
    if (!alreadyPaid) {
      await db.pgQuery(`UPDATE orders SET status='payment_received' WHERE order_id=$1`, [orderId]);
    }
    res.json({ ok: true, order_id: orderId, amount_mismatch: mismatch });

    if (!alreadyPaid) {
      // Same side effects as an owner marking the order paid in the CRM
      // (orders.controller updateStatus): freeze the sale credit (income reads
      // credited_at), settle the lead as bought, stop follow-up nags.
      await creditIfPaid(order.client_id, orderId, 'payment_received');
      db.pgQuery(
        `INSERT INTO customer_settings (phone_number, client_id, lead_status, lead_status_at)
         VALUES ($1,$2,'bought',NOW())
         ON CONFLICT (phone_number, client_id)
         DO UPDATE SET lead_status='bought', lead_status_at=NOW(), next_call_at=NULL`,
        [order.phone_number, order.client_id]).catch(() => {});
      require('../services/followUpReminders').autoResolveForOrder(order.client_id, orderId).catch(() => {});
      const { fireCAPIEvent } = require('../services/metaConversions');
      fireCAPIEvent(order.client_id, 'Purchase', order.phone_number, { order_id: orderId }).catch(() => {});
    }
  } catch (e) {
    console.error('[PUBLIC-PAYMENT]', e.message);
    if (!res.headersSent) res.status(500).json({ error: 'Could not record payment' });
  }
}

/**
 * POST /public/match — Ashtakoota (8-koota) compatibility for two people,
 * cached. Body: { person1: {year,month,day,hour,minute,lat,lng,...},
 *                 person2: {...same shape} }
 * Response: { ok, cached, data } where `data` is the full freeastroapi
 * /vedic/match response (ashtakoota kootas, manglik/nadi/bhakoot doshas,
 * summary). Shown alongside — not instead of — our primary 20-Porondam table.
 */
async function publicMatch(req, res) {
  const { person1, person2 } = req.body || {};
  if (!person1 || !person2) {
    return res.status(400).json({ error: 'person1 and person2 required' });
  }

  try {
    const apiKey = await getFreeAstroKey(WEB_CLIENT_ID);

    const { data, cached } = await calculateMatch(person1, person2, apiKey);
    res.json({ ok: true, cached, data });
  } catch (e) {
    const status = e.response?.status;
    const detail = e.response?.data ? JSON.stringify(e.response.data) : e.message;
    console.error('[PUBLIC-MATCH]', status || '', detail);
    res.status(502).json({ error: 'Match calculation failed' });
  }
}

/**
 * POST /public/deep-match — AI-assisted narrative layer over deterministic
 * compatibility facts computed client-side. Body: { person1, person2,
 * porondam_factors, facts, final_recommendation }. Every number/boolean in
 * `facts`/`final_recommendation` is computed by the frontend in code (house
 * positions, aspect rules, dasha-lord friendships) — Gemini only classifies
 * the 20 Porondam and writes explanations for the given facts, never invents
 * them. Cached by the same match_hash as /public/match.
 */
async function publicDeepMatch(req, res) {
  const { person1, person2, porondam_factors, facts, final_recommendation } = req.body || {};
  if (!person1 || !person2 || !Array.isArray(porondam_factors) || !facts || !final_recommendation) {
    return res.status(400).json({ error: 'person1, person2, porondam_factors, facts, and final_recommendation are required' });
  }

  try {
    const hash = matchHash(normalizePerson(person1), normalizePerson(person2));

    const analysis = await generateDeepMatchAnalysis(
      porondam_factors, facts, final_recommendation, hash, WEB_CLIENT_ID,
    );
    if (!analysis) return res.status(502).json({ error: 'Deep match analysis unavailable' });

    res.json({ ok: true, data: analysis });
  } catch (e) {
    console.error('[PUBLIC-DEEP-MATCH]', e.message);
    res.status(502).json({ error: 'Deep match analysis failed' });
  }
}

// ── Order tracking (customer self-service) ──────────────────────────────────

/** Failed lookups per phone, so order ids / birth dates can't be guessed. */
const TRACK_WINDOW_MS = 60 * 60 * 1000;
const TRACK_MAX_FAILS = 8;
const trackFails = new Map(); // phone -> { n, until }

function trackBlocked(phone) {
  const f = trackFails.get(phone);
  if (!f) return false;
  if (Date.now() > f.until) { trackFails.delete(phone); return false; }
  return f.n >= TRACK_MAX_FAILS;
}
function trackFailed(phone) {
  const f = trackFails.get(phone);
  if (!f || Date.now() > f.until) trackFails.set(phone, { n: 1, until: Date.now() + TRACK_WINDOW_MS });
  else f.n += 1;
  if (trackFails.size > 5000) { // keep memory bounded
    for (const [k, v] of trackFails) if (Date.now() > v.until) trackFails.delete(k);
  }
}

const digitsOnly = (v) => String(v ?? '').replace(/\D/g, '');
/**
 * POST /public/orders/track — a customer finds their own orders.
 * Body: { phone, order_id? , birth_date? } — phone plus ONE of the other two.
 * Order ids are sequential, so the phone is always required; wrong guesses
 * are counted per phone and refused after TRACK_MAX_FAILS an hour.
 * Any mismatch answers the same 404, so it never says which part was wrong.
 */
async function publicTrack(req, res) {
  const phone = toWhatsAppPhone(req.body?.phone);
  const orderId = String(req.body?.order_id || '').trim().toUpperCase();
  const birth = digitsOnly(req.body?.birth_date);
  if (!phone) return res.status(400).json({ error: 'Invalid phone number' });
  if (!orderId && birth.length !== 8) return res.status(400).json({ error: 'Order id or birth date required' });
  if (trackBlocked(phone)) return res.status(429).json({ error: 'Too many attempts. Try again in an hour.' });

  // Older web orders were stored as typed (07...), WhatsApp ones as 94...
  const variants = [phone];
  if (phone.startsWith('94') && phone.length === 11) variants.push('0' + phone.slice(2));

  try {
    const params = [variants, WEB_CLIENT_ID];
    let match;
    if (orderId) { params.push(orderId); match = `UPPER(order_id) = $3`; }
    else { params.push(birth); match = `regexp_replace(COALESCE(custom_fields->>'birth_date',''), '\\D', '', 'g') = $3`; }
    const { rows } = await db.pgQuery(
      `SELECT order_id, status, custom_fields, created_at, credited_at, delivery_token, delivery_released_at
         FROM orders
        WHERE phone_number = ANY($1) AND client_id = $2 AND ${match}
        ORDER BY created_at DESC LIMIT 10`,
      params
    );
    if (!rows.length) {
      trackFailed(phone);
      return res.status(404).json({ error: 'No matching order' });
    }
    trackFails.delete(phone);
    res.json({ orders: rows.map(trackView) });
  } catch (e) {
    console.error('[PUBLIC-TRACK]', e.message);
    res.status(500).json({ error: 'Lookup failed' });
  }
}

module.exports = {
  publicWaRef,
  toWhatsAppPhone, publicTrack, publicChart, publicCreateOrder, publicPayable, publicConfirmPayment, publicMatch, publicDeepMatch };
