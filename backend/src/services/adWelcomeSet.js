/**
 * @module services/adWelcomeSet
 * @description A set of welcome messages (text and images) for selected ads,
 * sent to a brand-new customer in place of the ad's single welcome message.
 *
 * Only for ads that have steps saved (ad_welcome_steps), only for customers
 * with no earlier messages for this client, and only once per customer
 * (ad_welcome_log has one row per customer). Everything else keeps today's
 * behaviour: the ad's single welcome message, or the normal bot.
 *
 * Steps go out in order, each one after WhatsApp accepted the previous, with
 * the same 0.8 second gap the bot already leaves between the parts of a
 * multi-part reply (sent back to back they arrive out of order).
 *
 * The text is stored and sent exactly as saved. Nothing here rewrites it.
 */

'use strict';

const axios = require('axios');
const db = require('../db');
const { sendWhatsAppMessage, freshAgent, waPhoneId, waToken } = require('./whatsapp');

const PART_GAP_MS = 800;

/** The saved steps for one ad, in order. Empty when the ad has none. */
async function getSteps(clientId, adId) {
  if (!clientId || !adId) return [];
  try {
    const { rows } = await db.pgQuery(
      `SELECT s.step_no, s.kind, s.message, s.media_id, s.caption, m.image_url
         FROM ad_welcome_steps s
         LEFT JOIN client_media m ON m.id = s.media_id AND m.client_id = s.client_id
        WHERE s.client_id = $1 AND s.ad_id = $2
        ORDER BY s.step_no`, [clientId, String(adId)]);
    return rows;
  } catch (e) {
    if (e.code === '42P01') return []; // table not created yet: behave as today
    throw e;
  }
}

/** No earlier message from or to this number for this client. */
async function isNewCustomer(clientId, phone) {
  const { rows } = await db.pgQuery(
    'SELECT 1 FROM messages WHERE client_id=$1 AND phone_number=$2 LIMIT 1', [clientId, phone]);
  return rows.length === 0;
}

/** A media library URL WhatsApp can fetch: absolute, as the media page stores it or made so. */
function absoluteUrl(url) {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  const base = process.env.PUBLIC_URL || 'https://whatsapp-chatbot-production-038d.up.railway.app';
  return `${base}${url.startsWith('/') ? '' : '/'}${url}`;
}

async function sendImage(to, link, caption, client) {
  const resp = await axios.post(
    `https://graph.facebook.com/v18.0/${waPhoneId(client)}/messages`,
    { messaging_product: 'whatsapp', to, type: 'image', image: { link, ...(caption ? { caption } : {}) } },
    { headers: { Authorization: `Bearer ${waToken(client)}`, 'Content-Type': 'application/json' }, timeout: 60000, ...(freshAgent ? { httpsAgent: freshAgent } : {}) });
  return resp.data?.messages?.[0]?.id || null;
}

/**
 * Send the set to a new customer, once.
 *
 * Resolves to null when the set does not apply (no steps, not a new customer,
 * already sent), so the caller falls back to today's single welcome. Otherwise
 * resolves to the texts that went out, joined, for the bot's context. A step
 * that fails stops the set there: later messages pay off earlier ones, so
 * sending them out of sequence would make no sense.
 *
 * @param {Object} client
 * @param {string} phone
 * @param {string} adId
 * @param {{ sleep?: (ms:number)=>Promise<void>, log?: Object }} [opts]
 * @returns {Promise<{ text: string, firstWamid: string|null, sent: number, total: number }|null>}
 */
async function sendIfApplicable(client, phone, adId, opts = {}) {
  const log = opts.log || console;
  const sleep = opts.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
  const steps = await getSteps(client.id, adId);
  if (!steps.length) return null;
  if (!(await isNewCustomer(client.id, phone))) return null;

  // Once per customer, even if two messages arrive at the same moment.
  const claim = await db.pgQuery(
    `INSERT INTO ad_welcome_log (client_id, ad_id, phone_number, steps_total, steps_sent, status)
     VALUES ($1,$2,$3,$4,0,'sending') ON CONFLICT (client_id, phone_number) DO NOTHING RETURNING id`,
    [client.id, String(adId), phone, steps.length]);
  if (!claim.rows.length) return null;
  const logId = claim.rows[0].id;

  const texts = [];
  let sent = 0, firstWamid = null, error = null;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (i > 0) await sleep(PART_GAP_MS);
    try {
      let wamid;
      if (s.kind === 'image') {
        const link = absoluteUrl(s.image_url);
        if (!link) throw new Error(`step ${s.step_no}: image not found in the media library`);
        wamid = await sendImage(phone, link, s.caption || '', client);
        if (!wamid) throw new Error(`step ${s.step_no}: WhatsApp did not accept the image`);
        await db.insertMessage(phone, s.caption ? `[Image] ${s.caption}` : '[Image]', 'bot', null, client.id, 'image', link, wamid);
      } else if (s.kind === 'quiz') {
        // The quiz invite: the saved text, then this customer's own quiz link (the same link a later send reuses).
        const quizStore = require('../quiz/store');
        const { linkFor, QUIZ_CLIENT } = require('../quiz/routes');
        if (client.id !== QUIZ_CLIENT) throw new Error(`step ${s.step_no}: the quiz is not set up for this brand`);
        const session = await quizStore.getOrCreate(client.id, phone);
        const intro = String(s.message || '').trim();
        const text = intro ? `${intro}\n\n${linkFor(session.token)}` : linkFor(session.token);
        wamid = await sendWhatsAppMessage(phone, text, client);
        if (!wamid) throw new Error(`step ${s.step_no}: WhatsApp did not accept the quiz message`);
        await db.insertMessage(phone, text, 'bot', null, client.id, null, null, wamid);
        await quizStore.markSent(session.token).catch(() => {});
        texts.push(intro || 'quiz link');
      } else {
        const text = s.message || '';
        if (!text.trim()) continue;
        wamid = await sendWhatsAppMessage(phone, text, client);
        if (!wamid) throw new Error(`step ${s.step_no}: WhatsApp did not accept the message`);
        await db.insertMessage(phone, text, 'bot', null, client.id, null, null, wamid);
        texts.push(text);
      }
      if (!firstWamid) firstWamid = wamid;
      sent++;
    } catch (e) {
      error = String(e?.response?.data?.error?.message || e.message || e).slice(0, 300);
      log.warn?.(`[AD-SET] stopped at step ${s.step_no}: ${error}`);
      break;
    }
  }
  await db.pgQuery(
    `UPDATE ad_welcome_log SET steps_sent=$2, status=$3, error=$4 WHERE id=$1`,
    [logId, sent, error ? (sent ? 'partial' : 'failed') : 'sent', error]).catch(() => {});
  log.info?.(`[AD-SET] ad ${adId}: ${sent} of ${steps.length} steps sent`);
  // Nothing went out at all: let the caller send the single welcome instead.
  if (!sent) return null;
  return { text: texts.join('\n\n'), firstWamid, sent, total: steps.length };
}

/**
 * Counts per ad for the set: customers it went to, how many replied, how many
 * got an order (the Lead event fires on order creation), and how many paid.
 * Counts only.
 */
async function stats(clientId) {
  const { PAID_STATUSES } = require('./salesCredit');
  const { rows } = await db.pgQuery(`
    SELECT l.ad_id,
           COUNT(*) FILTER (WHERE l.steps_sent > 0)::int      AS customers,
           COUNT(*) FILTER (WHERE l.status = 'partial')::int  AS incomplete,
           COUNT(*) FILTER (WHERE l.status = 'failed')::int   AS failed,
           COUNT(*) FILTER (WHERE l.steps_sent > 0 AND EXISTS (
             SELECT 1 FROM messages m WHERE m.client_id=l.client_id AND m.phone_number=l.phone_number
               AND m.sender_type='user' AND m.created_at > l.created_at + INTERVAL '5 seconds'))::int AS replied,
           COUNT(*) FILTER (WHERE l.steps_sent > 0 AND EXISTS (
             SELECT 1 FROM orders o WHERE o.client_id=l.client_id AND o.phone_number=l.phone_number
               AND o.created_at >= l.created_at))::int     AS ordered,
           COUNT(*) FILTER (WHERE l.steps_sent > 0 AND EXISTS (
             SELECT 1 FROM orders o WHERE o.client_id=l.client_id AND o.phone_number=l.phone_number
               AND o.created_at >= l.created_at AND o.status = ANY($2)))::int AS paid
      FROM ad_welcome_log l
     WHERE l.client_id = $1
     GROUP BY l.ad_id`, [clientId, PAID_STATUSES]);
  return Object.fromEntries(rows.map(r => [r.ad_id, r]));
}

module.exports = { getSteps, isNewCustomer, sendIfApplicable, stats, absoluteUrl, PART_GAP_MS };
