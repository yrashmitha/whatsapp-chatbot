/**
 * @module quiz/routes
 * @description Two routers for the Ritual quiz:
 *   publicRouter  /public/quiz  called by the website server with x-api-key
 *   adminRouter   /api/quiz     CRM screens (JWT)
 */

'use strict';

const express   = require('express');
const axios     = require('axios');
const rateLimit = require('express-rate-limit');

const db              = require('../db');
const clientRouter    = require('../services/clientRouter');
const { sendWhatsAppMessage } = require('../services/whatsapp');
const resolveClientId = require('../middleware/resolveClientId');
const apiKeyAuth      = require('../middleware/apiKeyAuth');
const jwtAuth         = require('../middleware/jwtAuth');
const requirePermission = require('../middleware/requirePermission');
const store           = require('./store');

// The quiz text belongs to Purana Jothirwedaya only, never another client.
const QUIZ_CLIENT = process.env.QUIZ_CLIENT_ID || 'pj';
const BASE = () => (process.env.QUIZ_BASE_URL || 'https://www.puranajothirwedaya.com/q').replace(/\/$/, '');
const linkFor = token => `${BASE()}/${token}`;

// ── Public (quiz page) ──────────────────────────────────────────────────────
const publicRouter = express.Router();

// Limit per quiz link: all visitors arrive from the website server's IP.
publicRouter.use(apiKeyAuth, rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: req => req.path,
  message: { error: 'Too many requests' },
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
}));

const publicView = (s, portal) => ({
  step: s.step, answers: s.answers, completed: !!s.completed_at,
  until: s.discount_expires_at,
  portal: portal.from && !portal.past ? { from: portal.from, to: portal.to } : null,
  expired: !!s.discount_expires_at && new Date(s.discount_expires_at) < new Date(),
});

// Read only: link previews and crawlers must not count as "opened".
publicRouter.get('/:token', async (req, res) => {
  try {
    const s = await store.byToken(req.params.token);
    if (!s) return res.status(404).json({ error: 'Not found' });
    res.json(publicView(s, await store.getPortal(s.client_id)));
  } catch (e) { console.error('[QUIZ]', e.message); res.status(500).json({ error: 'Failed' }); }
});

publicRouter.post('/:token', async (req, res) => {
  try {
    const s = await store.applyEvent(req.params.token, req.body);
    if (!s) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { console.error('[QUIZ]', e.message); res.status(500).json({ error: 'Failed' }); }
});

// ── CRM ─────────────────────────────────────────────────────────────────────
const adminRouter = express.Router();
adminRouter.use(jwtAuth);

/** Only the quiz's own client (or a superadmin) may use these screens. */
adminRouter.use((req, res, next) => {
  const own = resolveClientId(req);
  if (req.user?.role !== 'superadmin' && own !== QUIZ_CLIENT) {
    return res.status(403).json({ error: 'Quiz is not enabled for this account' });
  }
  next();
});

const fail = (res, e) => res.status(500).json({ error: e?.response?.data?.error?.message || e.message });

async function requireCustomer(phone, res) {
  const r = await db.pgQuery(
    'SELECT phone_number, last_customer_message_at FROM customers WHERE phone_number=$1 AND client_id=$2',
    [phone, QUIZ_CLIENT]
  );
  if (!r.rows[0]) { res.status(404).json({ error: 'Not a Purana Jothirwedaya customer' }); return null; }
  return r.rows[0];
}

/** A link is only useful if the website page is really there. */
async function pageIsLive(link) {
  try {
    await axios.get(link, { timeout: 8000, validateStatus: s => s === 200 });
    return true;
  } catch { return false; }
}

adminRouter.use(requirePermission('chat.read'));

adminRouter.get('/config', (_req, res) => res.json({ client_id: QUIZ_CLIENT }));

adminRouter.get('/sessions', async (_req, res) => {
  try { res.json({ sessions: await store.listForClient(QUIZ_CLIENT) }); }
  catch (e) { fail(res, e); }
});

adminRouter.get('/summary', async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    res.json(await store.summary(QUIZ_CLIENT, days));
  } catch (e) { fail(res, e); }
});

adminRouter.get('/customer/:phone', async (req, res) => {
  try {
    const d = await store.detail(QUIZ_CLIENT, req.params.phone);
    res.json({ quiz: d && { ...d, link: linkFor(d.token) } });
  } catch (e) { fail(res, e); }
});

// A real calendar day (31 February and month 13 are refused).
const isDate = d => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d);
};

adminRouter.get('/portal', async (_req, res) => {
  try { res.json(await store.getPortal(QUIZ_CLIENT)); }
  catch (e) { fail(res, e); }
});

// body: { from, to }  empty from clears the date
adminRouter.put('/portal', requirePermission('chat.reply'), async (req, res) => {
  const from = req.body?.from || null;
  const to = (from && req.body?.to) || null;
  if ((from && !isDate(from)) || (to && (!isDate(to) || to < from))) {
    return res.status(400).json({ error: 'Check the dates' });
  }
  try { await store.setPortal(QUIZ_CLIENT, from, to); res.json(await store.getPortal(QUIZ_CLIENT)); }
  catch (e) { fail(res, e); }
});

// body: { text }  empty text goes back to the standard wording
adminRouter.put('/invite-text', requirePermission('chat.reply'), async (req, res) => {
  try { await store.setInviteText(QUIZ_CLIENT, String(req.body?.text || '').trim().slice(0, 900)); res.json(await store.getPortal(QUIZ_CLIENT)); }
  catch (e) { fail(res, e); }
});

adminRouter.put('/auto-nudge', requirePermission('chat.reply'), async (req, res) => {
  try { await store.setAutoNudge(QUIZ_CLIENT, !!req.body?.on); res.json(await store.getPortal(QUIZ_CLIENT)); }
  catch (e) { fail(res, e); }
});

// body: { phone, message, send }  send=false only creates the link to copy
adminRouter.post('/send', requirePermission('chat.reply'), async (req, res) => {
  const { phone, message, send = true } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'phone required' });
  try {
    const customer = await requireCustomer(phone, res);
    if (!customer) return;
    const session = await store.getOrCreate(QUIZ_CLIENT, phone);
    const link = linkFor(session.token);
    if (!(await pageIsLive(link))) {
      return res.status(409).json({ error: 'The quiz page is not live on the website yet, so nothing was sent.' });
    }
    if (!send) return res.json({ ok: true, link });

    const last = customer.last_customer_message_at;
    if (last && Date.now() - new Date(last).getTime() >= 24 * 36e5) {
      return res.status(409).json({ error: 'More than 24 hours since their last message, so WhatsApp will not deliver it.', link });
    }
    const intro = String(message || '').trim().slice(0, 900);
    const text = intro ? `${intro}\n\n${link}` : link;
    const client = await clientRouter.getClientById(QUIZ_CLIENT);
    const wamid = await sendWhatsAppMessage(phone, text, client);
    await db.insertMessage(phone, text, 'bot', null, QUIZ_CLIENT, null, null, wamid, null,
                           { sentBy: req.user?.uid ?? null, sentManual: true });
    await store.markSent(session.token);
    if (intro) await store.setInviteText(QUIZ_CLIENT, intro).catch(() => {});
    res.json({ ok: true, link });
  } catch (e) { fail(res, e); }
});

// The nudge wording for one customer, built from their answers, so it can be read and edited before sending.
adminRouter.get('/nudge/:phone', requirePermission('chat.reply'), async (req, res) => {
  try {
    const session = await store.getOrCreate(QUIZ_CLIENT, req.params.phone);
    const text = require('./nudge').buildText(session.answers || {});
    res.json({ text, nudged_at: session.nudged_at || null });
  } catch (e) { fail(res, e); }
});

// body: { phone, text }  sends the nudge now, whatever the time of day, as long as WhatsApp will deliver it
adminRouter.post('/nudge', requirePermission('chat.reply'), async (req, res) => {
  const { phone } = req.body || {};
  const text = String(req.body?.text || '').trim().slice(0, 1500);
  if (!phone || !text) return res.status(400).json({ error: 'phone and text required' });
  try {
    const customer = await requireCustomer(phone, res);
    if (!customer) return;
    const last = customer.last_customer_message_at;
    if (!last || Date.now() - new Date(last).getTime() >= 24 * 36e5) {
      return res.status(409).json({ error: 'More than 24 hours since their last message, so WhatsApp will not deliver it.' });
    }
    const session = await store.getOrCreate(QUIZ_CLIENT, phone);
    const client = await clientRouter.getClientById(QUIZ_CLIENT);
    const wamid = await sendWhatsAppMessage(phone, text, client);
    if (!wamid) return res.status(502).json({ error: 'WhatsApp did not accept the message' });
    await db.insertMessage(phone, text, 'bot', null, QUIZ_CLIENT, null, null, wamid, null,
                           { sentBy: req.user?.uid ?? null, sentManual: true });
    await store.claimNudge(session.token).catch(() => {}); // so the automatic nudge does not send a second one
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

module.exports = { publicRouter, adminRouter, linkFor, QUIZ_CLIENT };
