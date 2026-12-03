/**
 * Display helpers for an order's custom_fields.
 *
 * Most fields are plain strings, but a few are records written by the system
 * (a card payment, a detected bank slip). Rendering those with String() shows
 * "[object Object]", and putting them in a text box lets an edit replace the
 * whole record with that string, since saving overwrites custom_fields.
 */

/** A value the edit form must leave alone: anything that isn't a plain scalar. */
export const isStructuredField = (v) => v !== null && typeof v === 'object';

const money = (cur, amt) => (amt == null || amt === '' ? '' : `${cur || 'LKR'} ${Number(amt).toLocaleString()}`);
const day = (s) => (s ? String(s).slice(0, 10) : '');
const join = (parts) => parts.filter(Boolean).join(' · ');

/** Card payment state as a short label + tone, or null. */
export function cardPaymentLook(card) {
  if (!card || typeof card !== 'object') return null;
  if (card.expected_amount != null) return { tone: 'red', label: 'Card: amount mismatch' };
  const st = card.status || 'captured';
  if (st === 'captured')   return { tone: 'green', label: 'Paid by card' };
  if (st === 'authorized') return { tone: 'amber', label: 'Card held, not charged yet' };
  return { tone: 'slate', label: 'Card hold released (not charged)' };
}

export const TONE_CLASSES = {
  green: 'bg-emerald-50 border-emerald-200 text-emerald-700',
  amber: 'bg-amber-50 border-amber-300 text-amber-700',
  red:   'bg-red-50 border-red-300 text-red-700',
  slate: 'bg-slate-50 border-slate-200 text-slate-600',
};

/** Human-readable text for one custom field. */
export function formatFieldValue(key, v) {
  if (v === null || v === undefined || v === '') return '-';
  if (!isStructuredField(v)) return String(v);

  if (key === 'online_payment') {
    const look = cardPaymentLook(v);
    return join([
      look?.label,
      money(v.currency, v.amount),
      v.provider,
      day(v.captured_at || v.paid_at || v.authorized_at || v.released_at),
      v.expected_amount != null && `order price was ${v.expected_amount}`,
      v.release_reason,
      v.reference && `ref ${v.reference}`,
    ]);
  }
  if (key === 'payment_identified') {
    return join([money(v.currency, v.amount), v.bank, v.method, day(v.date), v.ref && `ref ${v.ref}`]) || 'Payment detected';
  }
  if (Array.isArray(v)) {
    return v.map(x => (isStructuredField(x) ? (x.name || x.title || JSON.stringify(x)) : String(x))).join(', ');
  }
  // Unknown record: flat "key: value" pairs rather than raw JSON.
  return join(Object.entries(v)
    .filter(([, x]) => x !== null && x !== undefined && x !== '')
    .map(([k, x]) => `${k.replace(/_/g, ' ')}: ${isStructuredField(x) ? JSON.stringify(x) : x}`));
}
