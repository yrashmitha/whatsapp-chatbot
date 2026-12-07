/**
 * @module controllers/remedyPlan.controller
 * @description Remedy plan for a horoscope order: draft it with AI, save the
 * operator's edits, and download it as a PDF. See services/remedyPlan.
 */

'use strict';

const db = require('../db');
const resolveClientId = require('../middleware/resolveClientId');
const { customerNameFrom } = require('../utils/customerName');
const { getBrand } = require('../services/branding');
const { renderReportPdf } = require('../services/reportPdf');
const { suggestRemedyPlan, cleanPlan, remedyPlanModel, parseCatalogue } = require('../services/remedyPlan');
const { parseSinhalaDate } = require('../services/horoscope');

const parse = (v) => (typeof v === 'string' ? JSON.parse(v || '{}') : (v || {}));

async function loadOrder(orderId) {
  const r = await db.pgQuery('SELECT phone_number, custom_fields, horoscope_data FROM orders WHERE order_id=$1', [orderId]);
  if (!r.rows.length) { const e = new Error('Order not found'); e.status = 404; throw e; }
  return { phone: r.rows[0].phone_number || '', cf: parse(r.rows[0].custom_fields), hd: parse(r.rows[0].horoscope_data) };
}

async function savePlan(orderId, plan) {
  await db.pgQuery(
    `UPDATE orders SET horoscope_data = jsonb_set(COALESCE(horoscope_data,'{}'::jsonb), '{remedy_plan}', $1::jsonb, true) WHERE order_id=$2`,
    [JSON.stringify(plan), orderId]
  );
}

const fail = (res, e, tag) => {
  if (!e.status) console.error(`[REMEDY-PLAN] ${tag}:`, e.message);
  res.status(e.status || 500).json({ error: e.message });
};

/** GET /api/plugins/horoscope/remedy-plan/:orderId → { plan, catalogue } */
async function getRemedyPlan(req, res) {
  try {
    const clientId = resolveClientId(req);
    const { hd } = await loadOrder(req.params.orderId);
    const config = clientId ? await db.getPluginConfig(clientId, 'horoscope_reading') : {};
    res.json({ plan: hd.remedy_plan || null, catalogue: parseCatalogue(config.remedy_catalogue) });
  } catch (e) { fail(res, e, 'get'); }
}

/** POST /api/plugins/horoscope/remedy-plan/:orderId/suggest → drafts and saves a plan */
async function suggestRemedyPlanHandler(req, res) {
  const clientId = resolveClientId(req);
  if (!clientId) return res.status(400).json({ error: 'client_id required' });
  try {
    const { hd } = await loadOrder(req.params.orderId);
    if (!hd.sections || !Object.keys(hd.sections).length) return res.status(400).json({ error: 'Generate the horoscope report first.' });
    const config = await db.getPluginConfig(clientId, 'horoscope_reading');
    const plan = await suggestRemedyPlan(clientId, req.params.orderId, hd, config);
    await savePlan(req.params.orderId, plan);
    res.json({ plan });
  } catch (e) { fail(res, e, 'suggest'); }
}

/** PATCH /api/plugins/horoscope/remedy-plan/:orderId  body { plan } */
async function saveRemedyPlan(req, res) {
  try {
    await loadOrder(req.params.orderId);
    const plan = cleanPlan(req.body?.plan || {});
    await savePlan(req.params.orderId, plan);
    res.json({ plan });
  } catch (e) { fail(res, e, 'save'); }
}

/** GET /api/plugins/horoscope/remedy-plan-pdf/:orderId */
async function downloadRemedyPlanPdf(req, res) {
  try {
    const clientId = resolveClientId(req);
    const { orderId } = req.params;
    const order = await loadOrder(orderId);
    const plan = order.hd.remedy_plan;
    if (!plan || !Array.isArray(plan.issues) || !plan.issues.length) {
      return res.status(404).json({ error: 'No remedy plan yet. Press Suggest first.' });
    }
    const config = clientId ? await db.getPluginConfig(clientId, 'horoscope_reading') : {};
    const brand = await getBrand(clientId);
    const pdf = await renderReportPdf(remedyPlanModel(plan, order.cf, config, customerNameFrom(order.cf)), brand);

    const phone = (order.phone || orderId).replace(/\D/g, '');
    const d = parseSinhalaDate(order.cf.birth_date || '');
    const birthday = d ? `${d.year}${String(d.month).padStart(2, '0')}${String(d.day).padStart(2, '0')}` : 'birthday';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${phone}-${birthday}-remedy-plan.pdf"`);
    res.send(pdf);
  } catch (e) { fail(res, e, 'pdf'); }
}

module.exports = { getRemedyPlan, suggestRemedyPlanHandler, saveRemedyPlan, downloadRemedyPlanPdf };
