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

// All Sinhala below was written by ChatGPT. No name, no quoted answers, no pressure.
const THANKS = 'අපේ ප්‍රශ්නවලට උත්තර දුන්නට ස්තූතියි. 🤍';
// One gentle line per situation (same lines as the "what do you need" screen). Index = answers.q1.
const MIRROR = [
  'එයා ඔයාව Block කරපු එක ඔයාට කොච්චර අමාරුද කියලා අපිට තේරෙනවා.',
  'ආදරේ කරපු කෙනා වෙන කෙනෙක් එක්ක ඉන්නවා දකින එක ලේසි නෑ. අපිට කිව්වට ස්තූතියි.',
  'ආදරේ කරපු කෙනෙක් දාලා ගියාම හිතට දැනෙන දුක අපිට තේරෙනවා.',
  'කලින් වගේ එයා ඔයා එක්ක නැති එක හිතට බරක් වෙන්න ඇති.',
  'එයා මොන තීරණයක් ගනීද කියලා බලාගෙන ඉන්න එක ඔයාට කොච්චර අමාරුද කියලා අපිට තේරෙනවා.',
  'ආදරේ වෙනුවෙන් මේ වගේ ප්‍රශ්නවලට මුහුණ දෙන එක ලේසි නෑ. අපිට කිව්වට ස්තූතියි.',
];
// One line per doubt (q5 0 to 4) and situation (q1 0 to 5). Written by ChatGPT.
const DOUBT = [
  [
    "එයා එක්ක ආයෙත් කතා කරන්න බලාගෙන ඉන්න අතරේ වියදම ගැනත් හිතන්න වෙන එක අපිට තේරෙනවා.",
    "ආදරේ කරන කෙනා ගැන මෙච්චර හිතන අතරේ මුදල් ගැනත් හොඳින් හිතන එක සාධාරණයි.",
    "එයා දාලා ගියාට පස්සේ හිත හදාගන්නත් අමාරු ඇති. වියදම ගැන ඔයාට තියෙන සැකයත් අපිට තේරෙනවා.",
    "කලින් තිබුණු ආදරේ වෙනස් වෙද්දී මේ වෙනුවෙන් මුදලක් වැය කරන එක ගැන හිතන එක සාධාරණයි.",
    "එයාගේ තීරණය ගැන බලාගෙන ඉන්න අතරේ මුදල් ගැනත් තීරණයක් ගන්න එක ලේසි නෑ.",
    "ගෙදර ප්‍රශ්නත් එක්ක මේ වෙනුවෙන් යන වියදම ගැන හිතන එක අපිට තේරෙනවා."
  ],
  [
    "එයා ආයෙත් කතා කරයි කියලා බලාගෙන ඉන්න ඔයාට ප්‍රතිඵල ගැන ප්‍රශ්න තියෙන එක සාමාන්‍යයි.",
    "එයා ගැන තාමත් බලාපොරොත්තු තියෙන නිසා මේකෙන් වෙනසක් වෙයිද කියලා හිතෙන එක අපිට තේරෙනවා.",
    "ආදරේ කරපු කෙනෙක් දාලා ගියාම ආයෙත් බලාපොරොත්තුවක් තියාගන්න එක ලේසි නෑ.",
    "කලින් තිබුණු ආදරේ ආයෙත් ලැබෙයිද කියලා ඔයාගේ හිතේ ප්‍රශ්න ඇති. ඒක අපිට තේරෙනවා.",
    "එයාගේ තීරණය තාම පැහැදිලි නැති නිසා ප්‍රතිඵල ගැන ඔයාට සැකයක් තියෙන එක සාධාරණයි.",
    "මේ ප්‍රශ්නවලට විසඳුමක් හොයන ඔයාට Ritual එකෙන් වෙනසක් වෙයිද කියලා හිතෙන එක සාමාන්‍යයි."
  ],
  [
    "එයා එක්ක කතා කරන්න බැරුව ඉන්න මේ වෙලාවේ කාව විශ්වාස කරන්නද කියලා හිතෙන එක අපිට තේරෙනවා.",
    "මේ වගේ පෞද්ගලික දෙයක් ගැන උදව් ගන්න කලින් අපිව විශ්වාස කරන්න පුළුවන්ද කියලා හිතන එක සාධාරණයි.",
    "ආදරේ කරපු කෙනෙක් දාලා ගියාට පස්සේ තව කෙනෙක්ව විශ්වාස කරන එක ලේසි නැති වෙන්න පුළුවන්.",
    "ඔයාගේ සම්බන්ධය ගැන අපිත් එක්ක කතා කරන්න කලින් අපි ගැන හොඳින් දැනගන්න කැමති එක සාධාරණයි.",
    "හිතට මෙච්චර බරක් තියෙන වෙලාවක උදව් ගන්නේ කාගෙන්ද කියලා හොඳින් හිතන එක වැදගත්.",
    "ගෙදර ප්‍රශ්න ගැන පිට කෙනෙක් එක්ක කතා කරන්න කලින් විශ්වාසය ගැන හිතන එක අපිට තේරෙනවා."
  ],
  [
    "එයා එක්ක තියෙන ප්‍රශ්නය වෙන අය දැනගන්නවට ඔයා අකමැති වෙන්න පුළුවන්. ඒක අපිට තේරෙනවා.",
    "මේ වගේ පෞද්ගලික කාරණාවකදී ඔයාගේ විස්තරවල ආරක්ෂාව ගැන හිතන එක වැදගත්.",
    "ඔයා විඳින දුකත්, ඔයාලගේ පෞද්ගලික විස්තරත් ඔයාටම තියාගන්න ඕන කියලා අපිට තේරෙනවා.",
    "ඔයාලා දෙන්නා අතරේ සිද්ධ වෙන දේවල් පෞද්ගලිකව තියාගන්න ඔයාට ඕන ඇති. ඒක සාධාරණයි.",
    "එයාගේ තීරණය ගැන වගේම ඔයාලගේ පෞද්ගලිකත්වය ගැනත් ඔයා හිතන බව අපිට තේරෙනවා.",
    "ගෙදර සහ විවාහ ජීවිතේ ප්‍රශ්න වෙන අය දැනගන්නවට අකමැති එක සාමාන්‍යයි."
  ],
  [
    "එයා එක්ක ආයෙත් කතා කරන්න බලාගෙන ඉන්න ඔයාට මේ අලුත් අත්දැකීම ගැන ප්‍රශ්න ඇති.",
    "ආදරේ කරන කෙනා ගැන මේ වගේ තත්ත්වයක ඉද්දී අලුත් දෙයක් කරන්න කලින් විස්තර දැනගන්න එක වැදගත්.",
    "එයා දාලා ගියාට පස්සේ උදව්වක් හොයන ඔයාට Ritual ගැන ප්‍රශ්න තියෙන එක අපිට තේරෙනවා.",
    "ඔයාලගේ සම්බන්ධය ගැන හිතන අතරේ පළවෙනි වතාවට Ritual එකක් කරගන්න එක ගැනත් ප්‍රශ්න ඇති.",
    "එයාගේ තීරණය ගැන බලාගෙන ඉන්න මේ වෙලාවේ අලුත් දෙයක් කරන්න කලින් ඒ ගැන තේරුම් ගන්න එක වැදගත්.",
    "ගෙදර ප්‍රශ්නවලට උදව් හොයන ඔයාට පළවෙනි වතාවට Ritual එකක් ගැන හිතද්දී ප්‍රශ්න තියෙන එක සාමාන්‍යයි."
  ]
];

// Closing by doubt (q5 0 to 4). Each ends with one easy question so they write back. Written by ChatGPT.
const CLOSINGS = [
  `ඔයා වැඩිම මිල තියෙන Package එකම ගන්න ඕන නෑ. ඔයාට ගැළපෙන එක ගැන අපි පැහැදිලි කරලා දෙන්නම්.
Royal එකේ මාස 6ක් ඇතුළත ප්‍රතිඵල නැත්නම්, කොන්දේසි අනුව රු. 5,000ක් අඩු කරලා ඉතුරු මුදල ආපසු ලබාගන්න පුළුවන්.
ඔයාගේ 10%ක වට්ටමත් තාම තියෙනවා.
ඔයාට පහසුවෙන් වියදම් කරන්න පුළුවන් මුදල කීයක් විතරද?`,
  `Ritual එක කරන විදිහ ගැන අපිට ඔයාට පැහැදිලි කරලා දෙන්න පුළුවන්.
Royal එකේ මාස 6ක් ඇතුළත ප්‍රතිඵල නැත්නම්, කොන්දේසි අනුව රු. 5,000ක් අඩු කරලා ඉතුරු මුදල ආපසු ලබාගන්න පුළුවන්.
ඔයාගේ 10%ක වට්ටමත් තාම තියෙනවා.
Ritual එක ගැන ඔයාට මුලින්ම දැනගන්න ඕන මොකක්ද?`,
  `අපිට අවුරුදු 40ක පළපුරුද්දක් තියෙනවා.
මේ වෙනකල් Ritual 500කට වැඩියෙන් කරලා තියෙනවා.
හැම Ritual එකක්ම සූදානම් කරන්නේ ඒ කෙනා වෙනුවෙන්මයි.
අපි ගැන ඔයාට මුලින්ම දැනගන්න ඕන මොනවද?`,
  `ඔයාගේ පෞද්ගලික විස්තර, Ritual එකේ Photos, Videos සහ Guardian Angel පණිවිඩය අපි වෙනත් පාරිභෝගිකයන්ට ලබා දෙන්නේ නෑ.
ඒ හැමදේම අපි රහසිගතව තියාගන්නවා.
ඔයාට වැඩියෙන්ම සැලකිලිමත් වෙන්න ඕන මොන විස්තර ගැනද?`,
  `මේක සරල පියවර 3කින් සිද්ධ වෙනවා.
මුලින්ම අපි ඔයාගෙන් අවශ්‍ය විස්තර ලබාගන්නවා.
Portal දවසේ ඔයා වෙනුවෙන් Ritual එක කරලා Photos, Videos සහ Guardian Angel පණිවිඩය WhatsApp එකෙන් එවනවා.
මේ පියවර තුනෙන් ඔයාට වැඩි විස්තර දැනගන්න ඕන මොන පියවර ගැනද?`,
];
// No special doubt: the earlier closing plus the easy question from the result closing.
const CLOSING_DEFAULT = `Package එකක් තෝරගන්න කලින් ඔයාට තියෙන ඕනෑම ප්‍රශ්නයක් මෙතනින් අහන්න. අපි පැහැදිලි කරලා දෙන්නම්.
Royal එකේ මාස 6ක් ඇතුළත ප්‍රතිඵලයක් නැත්නම්, කොන්දේසි අනුව රු. 5,000ක් අඩු කරලා ඉතුරු මුදල ආපසු ලබාගන්න පුළුවන්.
ඒ නිසා මුදල් ගැන තියෙන අවදානමත් ටිකක් අඩුයි.
ඔයාගේ 10%ක වට්ටමත් තාම තියෙනවා.
Ritual එක ගැන ඔයාට මුලින්ම දැනගන්න ඕන මොකක්ද?`;

// One emoji per closing line (same order as the lines above). Empty string means none.
const EMOJI = [
  ['✨', '💰', '🎁', '💬'],
  ['✨', '💰', '🎁', '💬'],
  ['✅', '✅', '✅', '💬'],
  ['🔒', '🔒', '💬'],
  ['✨', '✅', '✅', '💬'],
];
const EMOJI_DEFAULT = ['💬', '💰', '✨', '🎁', '💬'];

/** Every line is its own short paragraph (blank line between), with an emoji at the start of the closing lines. */
const dress = (text, emojis) => text.split('\n').map((l, i) => (emojis[i] ? `${emojis[i]} ${l}` : l));

/**
 * Thanks, then one line for their doubt and situation (or only their situation when they had no
 * special doubt), then a closing that matches the doubt and ends with an easy question.
 */
function buildText(answers) {
  const ok = answers && answers.v === 3;
  const q1 = ok ? answers.q1 : null, q5 = ok ? answers.q5 : null;
  const sit = Number.isInteger(q1) && q1 >= 0 && q1 <= 5;
  const line = sit ? (Number.isInteger(q5) && DOUBT[q5] ? DOUBT[q5][q1] : MIRROR[q1]) : null;
  const known = ok && Number.isInteger(q5) && CLOSINGS[q5];
  const closing = known ? dress(CLOSINGS[q5], EMOJI[q5]) : dress(CLOSING_DEFAULT, EMOJI_DEFAULT);
  return [THANKS, line, ...closing].filter(Boolean).join('\n\n');
}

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
        const text = buildText(s.answers);
        const wamid = await sendWhatsAppMessage(s.phone_number, text, client);
        await db.insertMessage(s.phone_number, text, 'bot', null, QUIZ_CLIENT, null, null, wamid, null,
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

module.exports = { tick, buildText };
