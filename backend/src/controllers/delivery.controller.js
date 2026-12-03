/**
 * @module controllers/delivery.controller
 * @description Self-service report delivery.
 *
 *  Admin (JWT, /api/plugins/delivery/*) — the editor drawers use these:
 *    GET    /:orderId            → link + release/gate state for the drawer
 *    POST   /:orderId/ensure     → mint the token if absent, return the URL
 *    POST   /:orderId/release    → "Report is ready" button ({ kind })
 *    POST   /:orderId/unrelease  → undo
 *    PATCH  /:orderId            → { phoneGate: boolean }
 *
 *  Internal (X-Delivery-Key, /internal/delivery/*) — the www.puranajothirwedaya.com site
 *  calls these; it never touches this database directly:
 *    GET    /:token          → { status, kind, phoneGate, nameHint }
 *    POST   /:token/verify   → { ok } for a supplied last-4 of phone
 *    GET    /:token/file     → streams the freshly rendered PDF
 *    GET    /:token/summary  → order progress + receipt (same phone gate as the file)
 */

'use strict';

const db              = require('../db');
const resolveClientId = require('../middleware/resolveClientId');
const delivery        = require('../services/reportDelivery');
const { renderReportPdf } = require('../services/renderReportPdf');
const { customerNameFrom } = require('../utils/customerName');
const { trackView } = require('../services/orderTracking');

function parseJson(v) {
  if (!v) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return {}; }
}

// ── Admin ───────────────────────────────────────────────────────────────────

/** Shape the drawer needs to render the delivery panel. */
function adminView(row) {
  const st = delivery.projectStatus(row);
  return {
    order_id:     row.order_id,
    token:        row.delivery_token || null,
    url:          delivery.deliveryUrl(row.delivery_token),
    kind:         st.kind,
    reports:      st.reports,          // [{ kind, label, released, ready }] — every report on the order
    released:     st.released,
    released_at:  row.delivery_released_at || null,
    has_content:  st.hasContent,
    status:       st.status,
    phone_gate:   st.phoneGate,
    phone_last4:  delivery.phoneLast4(row) || null,
    opened_at:    row.delivery_opened_at || null,
    downloads:    row.delivery_downloads || 0,
  };
}

async function getDeliveryInfo(req, res) {
  const clientId = resolveClientId(req);
  const row = await delivery.getDeliveryRow(req.params.orderId, clientId);
  if (!row) return res.status(404).json({ error: 'Order not found' });
  res.json(adminView(row));
}

async function ensureDeliveryLink(req, res) {
  const clientId = resolveClientId(req);
  const token = await delivery.ensureToken(req.params.orderId, clientId);
  if (!token) return res.status(404).json({ error: 'Order not found' });
  const row = await delivery.getDeliveryRow(req.params.orderId, clientId);
  res.json(adminView(row));
}

async function releaseDelivery(req, res) {
  const clientId = resolveClientId(req);
  const { orderId } = req.params;
  const kind = (req.body && req.body.kind) || null;

  const row = await delivery.getDeliveryRow(orderId, clientId);
  if (!row) return res.status(404).json({ error: 'Order not found' });

  const effectiveKind = delivery.VALID_KINDS.includes(kind) ? kind : delivery.detectKind(row);
  if (!effectiveKind) {
    return res.status(400).json({ error: 'Cannot tell which report to release — pass { kind }.' });
  }
  if (!delivery.hasContentForKind(row, effectiveKind)) {
    return res.status(400).json({ error: `No generated ${effectiveKind} report on this order yet.` });
  }

  await delivery.ensureToken(orderId, clientId);
  await delivery.addReleasedKind(orderId, clientId, effectiveKind);
  const fresh = await delivery.getDeliveryRow(orderId, clientId);
  res.json(adminView(fresh));
}

async function unreleaseDelivery(req, res) {
  const clientId = resolveClientId(req);
  const row = await delivery.getDeliveryRow(req.params.orderId, clientId);
  if (!row) return res.status(404).json({ error: 'Order not found' });
  // { kind } → pull just that report from the link; omitted → clear all.
  const kind = (req.body && req.body.kind) || null;
  await delivery.removeReleasedKind(req.params.orderId, clientId, kind);
  const fresh = await delivery.getDeliveryRow(req.params.orderId, clientId);
  res.json(adminView(fresh));
}

async function patchDeliverySettings(req, res) {
  const clientId = resolveClientId(req);
  const row = await delivery.getDeliveryRow(req.params.orderId, clientId);
  if (!row) return res.status(404).json({ error: 'Order not found' });
  if (typeof req.body?.phoneGate === 'boolean') {
    await delivery.setPhoneGate(req.params.orderId, clientId, req.body.phoneGate);
  }
  const fresh = await delivery.getDeliveryRow(req.params.orderId, clientId);
  res.json(adminView(fresh));
}

// ── Internal (called by pahantharu_web) ─────────────────────────────────────

async function internalStatus(req, res) {
  const row = await delivery.getOrderByToken(req.params.token);
  if (!row) return res.status(404).json({ error: 'not_found' });

  const st = delivery.projectStatus(row);
  const cf = parseJson(row.custom_fields);
  const name = customerNameFrom(cf, null) || '';
  const nameHint = name ? name.trim().split(/\s+/)[0] : '';

  if (st.status === 'ready') {
    delivery.markOpened(row.order_id).catch(() => {});
  }

  res.json({
    status:     st.status,          // 'pending' | 'ready'
    kind:       st.kind,            // legacy: the primary released report
    // Every released report on the order. The site renders one download per
    // entry, each fetched as /:token/file?kind=<kind>.
    reports:    st.reports.filter(r => r.released).map(r => ({ kind: r.kind, label: r.label })),
    phone_gate: st.phoneGate,
    name_hint:  nameHint,
  });
}

async function internalVerify(req, res) {
  const row = await delivery.getOrderByToken(req.params.token);
  if (!row) return res.status(404).json({ error: 'not_found' });
  const last4 = (req.body && req.body.last4) || req.query.last4 || '';
  res.json({ ok: delivery.verifyLast4(row, last4) });
}

async function internalFile(req, res) {
  const row = await delivery.getOrderByToken(req.params.token);
  if (!row) return res.status(404).json({ error: 'not_found' });

  const st = delivery.projectStatus(row);
  if (st.status !== 'ready') return res.status(409).json({ error: 'not_ready' });

  if (st.phoneGate) {
    const last4 = req.get('X-Delivery-Last4') || req.query.last4 || '';
    if (!delivery.verifyLast4(row, last4)) {
      return res.status(403).json({ error: 'verification_required' });
    }
  }

  // ?kind=<kind> picks one of several released reports; without it the primary
  // one is served, which is what the pre-multi-report site expects.
  const released = st.reports.filter(r => r.released).map(r => r.kind);
  const wanted = String(req.query.kind || '').toLowerCase();
  const kind = released.includes(wanted) ? wanted : st.kind;
  if (!kind || !released.includes(kind)) return res.status(409).json({ error: 'not_ready' });

  let rendered;
  try {
    rendered = await renderReportPdf(row.order_id, kind, row.client_id);
  } catch (e) {
    console.error('[DELIVERY] render failed', { order: row.order_id, kind, err: e.message });
    return res.status(502).json({ error: 'render_failed' });
  }

  delivery.markOpened(row.order_id).catch(() => {});
  delivery.bumpDownloads(row.order_id).catch(() => {});

  res.setHeader('Content-Type', rendered.contentType || 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${rendered.filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.send(rendered.buffer);
}

/**
 * The private order page's timeline and receipt. Behind the same last-4
 * check as the PDF when the order's phone gate is on.
 */
async function internalSummary(req, res) {
  const row = await delivery.getOrderByToken(req.params.token);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (delivery.projectStatus(row).phoneGate) {
    const last4 = req.get('X-Delivery-Last4') || '';
    if (!delivery.verifyLast4(row, last4)) return res.status(403).json({ error: 'verification_required' });
  }
  const { rows } = await db.pgQuery(
    `SELECT order_id, status, custom_fields, created_at, credited_at, delivery_token, delivery_released_at
       FROM orders WHERE order_id = $1`, [row.order_id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'not_found' });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(trackView(rows[0]));
}

module.exports = {
  internalSummary,
  getDeliveryInfo,
  ensureDeliveryLink,
  releaseDelivery,
  unreleaseDelivery,
  patchDeliverySettings,
  internalStatus,
  internalVerify,
  internalFile,
};
