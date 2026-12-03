'use strict';

/**
 * Website → WhatsApp attribution.
 *
 * A visitor who arrives from a website ad and then taps a WhatsApp button
 * starts a chat that carries no ad click id (that only exists for
 * click-to-WhatsApp ads) and no browser cookies. Without a link, the sale in
 * that chat is attributed to nobody.
 *
 * The website gives each WhatsApp tap a short code, puts it in the pre-filled
 * message as "(ref ABCDE)", and saves the browser's ad details against it here.
 * When the customer's first message arrives with the code, the code is claimed
 * for that phone number. Orders created for that customer afterwards carry the
 * ad source (db/orders.db.js), and their Purchase event goes to Meta as a
 * website conversion with the browser's ids (services/metaConversions.js).
 *
 * Everything is keyed by client_id: a code saved for one client can never be
 * claimed in another client's chat.
 */

const db = require('../db');

// No 0/O/1/I/L, so a code read back or typed by hand is unambiguous.
const CODE_RE = /\(ref ([A-HJKMNP-Z2-9]{5})\)/i;
const FIELD_RE = /^(ad|meta)_[a-z_]{2,30}$/;
const WINDOW = "INTERVAL '28 days'";

/** Keep only ad_* / meta_* string fields, trimmed: nothing else is stored. */
function cleanFields(fields) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [k, v] of Object.entries(fields)) {
    if (FIELD_RE.test(k) && typeof v === 'string' && v) out[k] = v.slice(0, 400);
  }
  return out;
}

/** Save a code minted by the website. Returns true when stored. */
async function saveCode(clientId, code, fields) {
  if (!db.IS_PG || !clientId || !/^[A-HJKMNP-Z2-9]{5}$/.test(code || '')) return false;
  const clean = cleanFields(fields);
  await db.pgQuery(
    `INSERT INTO web_referrals (client_id, code, fields) VALUES ($1,$2,$3::jsonb)
     ON CONFLICT (client_id, code) DO NOTHING`,
    [clientId, code.toUpperCase(), JSON.stringify(clean)]);
  return true;
}

/**
 * Claim the code in an inbound message for this phone, if there is one.
 * Only an unclaimed code from the last 28 days, for this client, is claimed.
 */
async function claimFromText(clientId, phone, text) {
  if (!db.IS_PG || !clientId || !phone || !text) return null;
  const m = String(text).match(CODE_RE);
  if (!m) return null;
  const r = await db.pgQuery(
    `UPDATE web_referrals SET phone_number=$3, claimed_at=NOW()
      WHERE client_id=$1 AND code=$2 AND phone_number IS NULL
        AND created_at > NOW() - ${WINDOW}
      RETURNING fields`,
    [clientId, m[1].toUpperCase(), phone]).catch(() => ({ rows: [] }));
  if (r.rows[0]) console.log(`[WEB-REF] ${clientId}/...${String(phone).slice(-4)} claimed website code ${m[1].toUpperCase()}`);
  return r.rows[0]?.fields || null;
}

/** The ad details of this customer's most recent website visit, if claimed. */
async function latestFor(clientId, phone) {
  if (!db.IS_PG || !clientId || !phone) return null;
  const r = await db.pgQuery(
    `SELECT fields FROM web_referrals
      WHERE client_id=$1 AND phone_number=$2 AND claimed_at > NOW() - ${WINDOW}
      ORDER BY claimed_at DESC LIMIT 1`,
    [clientId, phone]).catch(() => ({ rows: [] }));
  return r.rows[0]?.fields || null;
}

module.exports = { saveCode, claimFromText, latestFor, cleanFields, CODE_RE };
