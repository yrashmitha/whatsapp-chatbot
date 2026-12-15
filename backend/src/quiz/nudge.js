/**
 * @module quiz/nudge
 * @description One short WhatsApp message to people who finished the quiz and went quiet.
 * Sent once, only inside the 24 hour window, only in the daytime (Sri Lanka), and
 * never if they already wrote back, pressed a package button, paid, or the offer ended.
 * It can be turned off in the CRM (Summary > Ritual quiz).
 */

'use strict';

const db = require('../db');
const clientRouter = require('../services/clientRouter');
const { sendWhatsAppMessage } = require('../services/whatsapp');
const store = require('./store');

const QUIZ_CLIENT = process.env.QUIZ_CLIENT_ID || 'pj';

// Written by ChatGPT. No name, no answers, no pressure.
const TEXT = `අපේ ප්‍රශ්නවලට උත්තර දුන්නට ස්තූතියි. 🤍
ඔයාගේ තත්ත්වය අපිට තේරුණා.
Package එකක් තෝරගන්න කලින් මොනවා හරි දැනගන්න ඕන නම් මෙතනින් අහන්න. අපි පැහැදිලි කරලා දෙන්නම්.
ඔයාගේ 10% වට්ටමත් තාම තියෙනවා.`;

let running = false;

/** 8am to 8pm in Sri Lanka. A message at night would feel like pressure. */
function daytime() {
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Colombo' }).format(new Date()));
  return h >= 8 && h < 20;
}

async function tick() {
  if (running || !daytime()) return 0;
  running = true;
  let sent = 0;
  try {
    const settings = await store.getPortal(QUIZ_CLIENT);
    if (settings.auto_nudge === false) return 0;
    const client = await clientRouter.getClientById(QUIZ_CLIENT);
    for (const s of await store.dueNudges(QUIZ_CLIENT)) {
      if (!(await store.claimNudge(s.token))) continue;
      try {
        const wamid = await sendWhatsAppMessage(s.phone_number, TEXT, client);
        await db.insertMessage(s.phone_number, TEXT, 'bot', null, QUIZ_CLIENT, null, null, wamid, null,
                               { sentManual: false });
        sent++;
      } catch (e) {
        console.error('[QUIZ NUDGE] send failed:', e.message);
        await store.releaseNudge(s.token).catch(() => {});
      }
    }
  } catch (e) {
    console.error('[QUIZ NUDGE]', e.message);
  } finally {
    running = false;
  }
  if (sent) console.log(`[QUIZ NUDGE] ${sent} sent`);
  return sent;
}

module.exports = { tick, TEXT };
