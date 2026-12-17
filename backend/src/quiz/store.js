/**
 * @module quiz/store
 * @description Storage for Ritual quiz links and each customer's progress.
 * PostgreSQL only, like the rest of the CRM screens.
 */

'use strict';

const crypto = require('crypto');
const { pool, IS_PG } = require('../db/connection');
const { STEPS, VERSION, describe, journey } = require('./definition');

const DISCOUNT_HOURS = 2;
const STALE_MINUTES = 10;
const PAID = ['payment_received', 'paid', 'delivered', 'done', 'complete'];

let ready;
/** Create the table on first use, so no start-up order has to change. */
function ensureTable() {
  if (!IS_PG) return Promise.reject(new Error('Quiz needs PostgreSQL'));
  if (!ready) {
    ready = pool.query(`
      CREATE TABLE IF NOT EXISTS quiz_sessions (
        token               TEXT PRIMARY KEY,
        client_id           TEXT NOT NULL,
        phone_number        TEXT NOT NULL REFERENCES customers(phone_number) ON DELETE CASCADE,
        sent_at             TIMESTAMPTZ,
        opened_at           TIMESTAMPTZ,
        last_seen_at        TIMESTAMPTZ,
        left_at             TIMESTAMPTZ,
        completed_at        TIMESTAMPTZ,
        claimed_at          TIMESTAMPTZ,
        claimed_choice      TEXT,
        discount_expires_at TIMESTAMPTZ,
        step                TEXT NOT NULL DEFAULT 'start',
        step_no             INT  NOT NULL DEFAULT 0,
        total               INT  NOT NULL DEFAULT 0,
        answers             JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (client_id, phone_number)
      );
      CREATE TABLE IF NOT EXISTS quiz_settings (
        client_id   TEXT PRIMARY KEY,
        portal_from DATE,
        portal_to   DATE
      );
      ALTER TABLE quiz_settings ADD COLUMN IF NOT EXISTS auto_nudge BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE quiz_settings ADD COLUMN IF NOT EXISTS invite_text TEXT;
      ALTER TABLE quiz_sessions ADD COLUMN IF NOT EXISTS nudged_at TIMESTAMPTZ;
      -- First Portal date; change it in the CRM. A cleared date stays cleared.
      INSERT INTO quiz_settings (client_id, portal_from, portal_to)
      VALUES ('pj', '2026-12-24', '2026-12-25') ON CONFLICT (client_id) DO NOTHING;
    `).catch(e => { ready = null; throw e; });
  }
  return ready;
}

/** One link per customer: sending again reuses it, so they resume. */
async function getOrCreate(clientId, phone) {
  await ensureTable();
  const token = crypto.randomBytes(9).toString('base64url');
  const r = await pool.query(
    `INSERT INTO quiz_sessions (token, client_id, phone_number) VALUES ($1,$2,$3)
     ON CONFLICT (client_id, phone_number) DO UPDATE SET client_id = EXCLUDED.client_id
     RETURNING *`,
    [token, clientId, phone]
  );
  return r.rows[0];
}

async function markSent(token) {
  await pool.query('UPDATE quiz_sessions SET sent_at = NOW() WHERE token=$1', [token]);
}

async function byToken(token) {
  await ensureTable();
  const r = await pool.query('SELECT * FROM quiz_sessions WHERE token=$1', [token]);
  return r.rows[0] || null;
}

const SINGLE_KEYS = ['q1', 'q7', 'q9', 'q4', 'q5', 'q6', 'pk', 'pr', 'lk', 'sa', 'pl', 'ot'];
const MULTI_KEYS = ['q2', 'q8', 'sv', 'pv'];
const isIndex = n => Number.isInteger(n) && n >= 0 && n < 20;

/** Keep only known answer keys and sane values from the public page. */
function cleanAnswers(a) {
  const out = {};
  if (!a || typeof a !== 'object') return out;
  for (const k of SINGLE_KEYS) if (isIndex(a[k])) out[k] = a[k];
  for (const k of MULTI_KEYS) if (Array.isArray(a[k])) out[k] = [...new Set(a[k].filter(isIndex))].slice(0, k === 'q8' ? 3 : k === 'sv' ? 5 : 30);
  if (typeof a.tx === 'string') out.tx = a.tx.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
  if (a.v === VERSION) out.v = VERSION;
  return out;
}

const count = n => (Number.isInteger(n) && n >= 0 && n <= 30 ? n : 0);

/** Apply one event sent by the quiz page. Returns the updated row or null. */
async function applyEvent(token, ev) {
  const row = await byToken(token);
  if (!row) return null;
  const { type } = ev || {};
  if (!['open', 'step', 'leave', 'claim'].includes(type)) return row;

  const sets = ['last_seen_at = NOW()'];
  const vals = [token];
  const add = (sql, v) => { vals.push(v); sets.push(sql.replace('?', `$${vals.length}`)); };

  sets.push('opened_at = COALESCE(opened_at, NOW())');
  // A link first used with an older question set starts again from clean.
  const restart = row.answers?.v !== VERSION && ev.answers?.v === VERSION && ev.step !== 'end' && ev.step !== 'plan';
  if (restart) sets.push('discount_expires_at = NULL', 'completed_at = NULL', 'claimed_choice = NULL', 'claimed_at = NULL');

  if (Object.prototype.hasOwnProperty.call(STEPS, ev.step)) {
    add('step = ?', ev.step);
    add('step_no = ?', count(ev.stepNo));
    add('total = ?', count(ev.total));
    // The quiz page live before the pricing step existed ends at 'end'; the new one marks itself with pl:1.
    if (ev.step === 'plan' || (ev.step === 'end' && ev.answers?.pl !== 1)) {
      // Done means they reached the pricing page. The 2 hour clock starts then, and never resets.
      sets.push('completed_at = COALESCE(completed_at, NOW())');
      sets.push(`discount_expires_at = COALESCE(discount_expires_at, NOW() + INTERVAL '${DISCOUNT_HOURS} hours')`);
    }
  }
  if (ev.answers) add('answers = ?::jsonb', JSON.stringify(cleanAnswers(ev.answers)));

  sets.push(type === 'leave' ? 'left_at = NOW()' : 'left_at = NULL');

  if (type === 'claim' && ['service', 'refund'].includes(ev.choice)) {
    add('claimed_choice = ?', ev.choice);
    sets.push('claimed_at = NOW()');
  }

  const r = await pool.query(`UPDATE quiz_sessions SET ${sets.join(', ')} WHERE token=$1 RETURNING *`, vals);
  return r.rows[0];
}

/** They turned a price card over (or opened the shared Ritual card): a warmer lead. */
const viewedPrices = s => [].concat(s.answers?.pv ?? []).length > 0;

/** sent | link | opened | stopped | left | completed */
function statusOf(s, now = Date.now()) {
  if (s.completed_at) return 'completed';
  if (!s.opened_at) return s.sent_at ? 'sent' : 'link';
  if (s.left_at) return 'left';
  if (now - new Date(s.last_seen_at).getTime() > STALE_MINUTES * 60_000) return 'stopped';
  return 'opened';
}

async function paidPhones(rows) {
  if (!rows.length) return new Set();
  const r = await pool.query(
    `SELECT DISTINCT q.token FROM quiz_sessions q
       JOIN orders o ON o.phone_number = q.phone_number AND o.client_id = q.client_id
      WHERE q.token = ANY($1) AND o.status = ANY($2)
        AND o.created_at >= COALESCE(q.sent_at, q.created_at)`,
    [rows.map(x => x.token), PAID]
  );
  return new Set(r.rows.map(x => x.token));
}

/** Light rows for the tags in the chat list. */
async function listForClient(clientId) {
  await ensureTable();
  const r = await pool.query('SELECT * FROM quiz_sessions WHERE client_id=$1', [clientId]);
  return r.rows.map(s => ({
    phone: s.phone_number, status: statusOf(s), step_no: s.step_no, total: s.total, claimed: s.claimed_choice, priced: viewedPrices(s),
  }));
}

/** Everything for one customer's side panel. */
async function detail(clientId, phone) {
  await ensureTable();
  const r = await pool.query('SELECT * FROM quiz_sessions WHERE client_id=$1 AND phone_number=$2', [clientId, phone]);
  const s = r.rows[0];
  if (!s) return null;
  const paid = await paidPhones([s]);
  return {
    token: s.token, status: statusOf(s), step: s.step, step_name: STEPS[s.step], step_no: s.step_no, total: s.total,
    sent_at: s.sent_at, opened_at: s.opened_at, last_seen_at: s.last_seen_at, completed_at: s.completed_at,
    claimed_at: s.claimed_at, claimed_choice: s.claimed_choice, discount_expires_at: s.discount_expires_at,
    answers: describe(s.answers), paid: paid.has(s.token), priced: viewedPrices(s),
    journey: s.opened_at ? journey(s.step, statusOf(s), s.answers) : [],
  };
}

/** Totals and the screen people stop at, for links sent in the last N days. */
async function summary(clientId, days) {
  await ensureTable();
  const r = await pool.query(
    `SELECT * FROM quiz_sessions
      WHERE client_id=$1 AND sent_at >= NOW() - ($2::int * INTERVAL '1 day')`,
    [clientId, days]
  );
  const rows = r.rows;
  const paid = await paidPhones(rows);
  const dropOff = Object.keys(STEPS).filter(k => k !== 'plan').map(step => ({
    step, name: STEPS[step],
    count: rows.filter(s => s.opened_at && !s.completed_at && s.step === step).length,
  }));
  return {
    days,
    sent: rows.length,
    opened: rows.filter(s => s.opened_at).length,
    completed: rows.filter(s => s.completed_at).length,
    priced: rows.filter(viewedPrices).length,
    pressed: rows.filter(s => s.claimed_at).length,
    pressed_refund: rows.filter(s => s.claimed_choice === 'refund').length,
    paid: paid.size,
    drop_off: dropOff,
  };
}

/** The next Portal date, set once in the CRM and shown in every quiz. */
async function getPortal(clientId) {
  await ensureTable();
  const r = await pool.query(
    `SELECT to_char(portal_from, 'YYYY-MM-DD') AS "from", to_char(portal_to, 'YYYY-MM-DD') AS "to", auto_nudge, invite_text,
            COALESCE(portal_to, portal_from) < (NOW() AT TIME ZONE 'Asia/Colombo')::date AS past
       FROM quiz_settings WHERE client_id=$1`,
    [clientId]
  );
  return r.rows[0] || { from: null, to: null, past: false, auto_nudge: true, invite_text: null };
}

async function setPortal(clientId, from, to) {
  await ensureTable();
  await pool.query(
    `INSERT INTO quiz_settings (client_id, portal_from, portal_to) VALUES ($1,$2,$3)
     ON CONFLICT (client_id) DO UPDATE SET portal_from = EXCLUDED.portal_from, portal_to = EXCLUDED.portal_to`,
    [clientId, from, to]
  );
}

/** The wording last sent with a quiz link becomes the starting text next time. Empty clears it. */
async function setInviteText(clientId, text) {
  await ensureTable();
  await pool.query(
    `INSERT INTO quiz_settings (client_id, invite_text) VALUES ($1,$2)
     ON CONFLICT (client_id) DO UPDATE SET invite_text = EXCLUDED.invite_text`,
    [clientId, text || null]
  );
}

async function setAutoNudge(clientId, on) {
  await ensureTable();
  await pool.query(
    `INSERT INTO quiz_settings (client_id, auto_nudge) VALUES ($1,$2)
     ON CONFLICT (client_id) DO UPDATE SET auto_nudge = EXCLUDED.auto_nudge`,
    [clientId, !!on]
  );
}

/**
 * Finished the quiz 30 minutes to 3 hours ago, no message from them since (a button press that was never followed by a message still counts, after 10 minutes), offer window still open,
 * not paid, nudge not sent yet. Their last message is inside WhatsApp's 24 hour window.
 */
async function dueNudges(clientId) {
  await ensureTable();
  const r = await pool.query(
    `SELECT q.token, q.phone_number, q.answers
       FROM quiz_sessions q
       JOIN customers c ON c.phone_number = q.phone_number AND c.client_id = q.client_id
      WHERE q.client_id = $1 AND q.nudged_at IS NULL
        AND (q.claimed_at IS NULL OR q.claimed_at < NOW() - INTERVAL '10 minutes')
        AND q.completed_at BETWEEN NOW() - INTERVAL '3 hours' AND NOW() - INTERVAL '30 minutes'
        AND q.discount_expires_at > NOW()
        AND c.last_customer_message_at > NOW() - INTERVAL '23 hours'
        AND c.last_customer_message_at < COALESCE(q.claimed_at, q.completed_at)
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.phone_number = q.phone_number AND o.client_id = q.client_id
                         AND o.status = ANY($2) AND o.created_at >= COALESCE(q.sent_at, q.created_at))
      LIMIT 20`,
    [clientId, PAID]
  );
  return r.rows;
}

/** Claim the nudge before sending, so two server ticks can never both send it. */
async function claimNudge(token) {
  const r = await pool.query('UPDATE quiz_sessions SET nudged_at = NOW() WHERE token=$1 AND nudged_at IS NULL RETURNING token', [token]);
  return r.rowCount === 1;
}
async function releaseNudge(token) {
  await pool.query('UPDATE quiz_sessions SET nudged_at = NULL WHERE token=$1', [token]);
}

module.exports = { setInviteText, setAutoNudge, dueNudges, claimNudge, releaseNudge, getPortal, setPortal, getOrCreate, markSent, byToken, applyEvent, listForClient, detail, summary, statusOf };
