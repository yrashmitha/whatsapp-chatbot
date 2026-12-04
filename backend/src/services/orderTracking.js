/**
 * @module services/orderTracking
 * @description Where an order is, in the customer's terms. Shared by the
 * public tracking lookup and the private order page (/r/<token>).
 */

'use strict';

const TRACK_DONE = new Set(['delivered', 'done', 'complete']);
const TRACK_DEAD = new Set(['cancelled', 'refunded']);
const TRACK_PAID = new Set(['payment_received', 'paid']);

/** The figure inside a typed price such as "රු. 3,490", or null. */
function priceOf(cf) {
  for (const raw of [cf.price, cf.service_price]) {
    const m = String(raw ?? '').match(/[0-9][0-9, ]*(?:\.[0-9]+)?/);
    const n = m ? parseFloat(m[0].replace(/[, ]/g, '')) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/** Where an order is, in the customer's terms. */
function trackView(o) {
  const cf = (typeof o.custom_fields === 'string' ? JSON.parse(o.custom_fields || '{}') : o.custom_fields) || {};
  const card = cf.online_payment && typeof cf.online_payment === 'object' ? cf.online_payment : null;
  const slip = cf.payment_identified && typeof cf.payment_identified === 'object' ? cf.payment_identified : null;
  const cardPaid = card && card.status === 'captured';
  const released = !!o.delivery_released_at || TRACK_DONE.has(o.status);
  const paid = cardPaid || TRACK_PAID.has(o.status) || released;

  let stage = 'awaiting_payment';
  if (TRACK_DEAD.has(o.status)) stage = 'cancelled';
  else if (released) stage = 'ready';
  else if (paid) stage = 'preparing';
  else if (o.status === 'payment_identified') stage = 'payment_checking';

  const first = String(cf.customer_name || '').trim().split(/\s+/)[0] || null;
  return {
    order_id: o.order_id,
    created_at: o.created_at,
    name: first,
    service: cf.service_name || cf.selected_service || cf.product || null,
    amount: priceOf(cf),
    stage,
    paid_via: !paid ? null : cardPaid ? 'card' : 'bank',
    paid_at: !paid ? null : (card?.captured_at || o.credited_at || slip?.date || null),
    ready_at: released ? (o.delivery_released_at || null) : null,
    // The report page has its own phone check; safe to hand out once the
    // caller has proved the phone number.
    report_path: o.delivery_token ? `/r/${o.delivery_token}` : null,
    // What a receipt needs, once paid: the payment's own reference and amount.
    receipt: !paid ? null : {
      reference: (cardPaid ? card.reference : slip?.ref) || null,
      amount: Number(cardPaid ? card.amount : slip?.amount) || priceOf(cf),
      currency: (cardPaid && card.currency) || 'LKR',
    },
  };
}

module.exports = { trackView };
