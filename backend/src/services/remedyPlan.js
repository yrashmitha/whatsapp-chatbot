/**
 * @module services/remedyPlan
 * @description The remedy plan: a second, separate PDF sent after a horoscope
 * report. It picks the issues from the report's remedies section and lists,
 * for each, what the customer can do at home and which of the client's own
 * paid remedies (bodhi pooja, devale pooja, ata pirikara…) would help, with
 * the price quoted for this customer.
 *
 * The AI only drafts it. Offers can come only from the client's remedy list
 * (plugin setting remedy_catalogue), never an invented service or price, and
 * the operator edits everything before the PDF is made.
 *
 * Stored on the order as horoscope_data.remedy_plan:
 *   { intro, issues: [{ title, why, self: [string], offers: [{ name, detail, price }] }], updated_at }
 */

'use strict';

const db = require('../db');
const { getGenAI } = require('./clientKeys');
const { sendRequiredMeta } = require('./aiRetry');
const { makeMeter, recordOrderGenCost } = require('./genCost');
const { coverBirthLine } = require('./horoscope');

/**
 * Parse the client's remedy list. One remedy per line:
 *   Name | price | short description
 * Price and description are optional. Blank lines and lines starting # are skipped.
 *
 * @param {string} text
 * @returns {Array<{name: string, price: number|null, detail: string}>}
 */
function parseCatalogue(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const [name, price, ...rest] = l.split('|').map((x) => x.trim());
    const n = parseFloat(String(price || '').replace(/[^0-9.]/g, ''));
    return { name, price: Number.isFinite(n) && n > 0 ? n : null, detail: rest.join(' | ') };
  }).filter((r) => r.name);
}

/** Limit a plan to the shape we store, so a bad request cannot save junk. */
function cleanPlan(plan) {
  const str = (v, max = 2000) => String(v ?? '').slice(0, max);
  const issues = Array.isArray(plan?.issues) ? plan.issues.slice(0, 12) : [];
  return {
    intro: str(plan?.intro, 4000),
    issues: issues.map((x) => ({
      title: str(x?.title, 300),
      why: str(x?.why, 2000),
      self: (Array.isArray(x?.self) ? x.self : []).slice(0, 15).map((t) => str(t, 600)).filter((t) => t.trim()),
      offers: (Array.isArray(x?.offers) ? x.offers : []).slice(0, 10).map((o) => {
        const p = parseFloat(String(o?.price ?? '').replace(/[^0-9.]/g, ''));
        return { name: str(o?.name, 200), detail: str(o?.detail, 600), price: Number.isFinite(p) && p > 0 ? p : null };
      }).filter((o) => o.name.trim()),
    })),
    updated_at: new Date().toISOString(),
  };
}

const PROMPT = `You are preparing a remedy plan for a customer of a Sri Lankan astrology service. It is sent the day after their horoscope report.

You get: the report's remedies section(s), the customer's own questions with their answers, and the business's REMEDY LIST (the paid remedies the business performs on the customer's behalf).

Return ONLY JSON in this shape:
{
  "intro": "2-3 short sentences",
  "issues": [
    { "title": "...", "why": "1-2 sentences", "self": ["...", "..."], "offers": [ { "name": "exact name from the REMEDY LIST", "detail": "one short line: when and why, for this customer" } ] }
  ]
}

Rules:
- Language: natural spoken Sinhala, the business speaking as "අපි" to the customer as "ඔබ". Do not use ":" or ";" in any text.
- issues: 2 to 4, taken from the problems the remedies section names (the "###" headings), most important first. Rewrite each title in plain words the customer understands. Link to the customer's own questions where it fits.
- why: what this issue affects in their life, from the report. No new predictions, no dates the report does not give.
- self: 2 to 4 things the customer can do themselves at home or at a temple, taken from the report (pirith, the right day and colour of flowers, daily habits). Short and practical.
- offers: 0 to 3 per issue, chosen ONLY from the REMEDY LIST, copying the name exactly. Pick what truly matches the issue. Do not offer the same remedy under several issues unless it really serves each. If nothing on the list fits, leave offers empty.
- Never invent a remedy, a price, a gem, an oil or a yantra. Never promise a result. No fear words. Honest and calm.
- intro: thank them briefly, say this plan picks the most important remedies from their report, and that they can do the home remedies themselves while we can do the others on their behalf if they cannot go.`;

/**
 * Draft a remedy plan with the AI from the report already on the order.
 *
 * @param {string} clientId
 * @param {string} orderId
 * @param {Object} hd - horoscope_data
 * @param {Object} config - horoscope_reading plugin config
 * @returns {Promise<Object>} the cleaned plan (not yet saved)
 */
async function suggestRemedyPlan(clientId, orderId, hd, config) {
  const sections = hd.sections || {};
  const keys = Object.keys(sections);
  const label = config.remedies_section_label || '';
  // Only the section the client marked as the remedies section. Other
  // sections that mention remedies (an oils page, for instance) can carry
  // product claims that must not be repeated in a plan; without a marked
  // section, fall back to sections named as remedies.
  let picked = label && keys.includes(label) ? [label] : [];
  if (!picked.length) picked = keys.filter((k) => /පිළියම|පිලියම|remed/i.test(k));
  if (!picked.length) {
    const e = new Error('No remedies section found in this report'); e.status = 400; throw e;
  }

  const catalogue = parseCatalogue(config.remedy_catalogue);
  const ctx = [
    '=== REMEDIES SECTION ===',
    ...picked.map((k) => `--- ${k} ---\n${sections[k]}`),
    '',
    '=== CUSTOMER QUESTIONS ===',
    ...((hd.special_answers || []).filter((q) => q && q.question).map((q, i) => `${i + 1}. ${q.question}\n${String(q.answer || '').slice(0, 1500)}`)),
    '',
    '=== REMEDY LIST ===',
    catalogue.length ? catalogue.map((c) => `- ${c.name}${c.detail ? ` (${c.detail})` : ''}`).join('\n') : '(empty: leave every offers list empty)',
  ].join('\n');

  const model = (await getGenAI(clientId)).getGenerativeModel({
    model: 'gemini-2.5-flash',
    generationConfig: { temperature: 0.4, responseMimeType: 'application/json' },
    systemInstruction: PROMPT,
  });
  const meter = makeMeter();
  const { text, usage } = await sendRequiredMeta(model.startChat({}), ctx, 'Remedy plan');
  meter.add(usage);
  await recordOrderGenCost(orderId, 'remedy_plan', meter);

  let raw;
  try { raw = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch {
    const e = new Error('The AI returned something unreadable. Try again.'); e.status = 502; throw e;
  }

  // Keep only offers that are on the list, and take name and price from the list.
  const byName = new Map(catalogue.map((c) => [c.name.replace(/\s+/g, ' ').trim(), c]));
  for (const x of raw.issues || []) {
    x.offers = (x.offers || []).map((o) => {
      const c = byName.get(String(o?.name || '').replace(/\s+/g, ' ').trim());
      return c ? { name: c.name, detail: o.detail || c.detail || '', price: c.price } : null;
    }).filter(Boolean);
  }
  return cleanPlan(raw);
}

/**
 * The PDF model for reportPdf.
 *
 * @param {Object} plan
 * @param {Object} cf - order custom_fields
 * @param {Object} config - horoscope_reading plugin config
 * @param {string} customerName
 */
function remedyPlanModel(plan, cf, config, customerName) {
  const title = config.remedy_plan_title || '';
  return {
    cover: { title, name: customerName || '', lines: [coverBirthLine(cf.birth_date || '', cf.birth_time || '')] },
    remedy: plan,
    teaser: config.remedy_plan_closing || '',
    meta: { title, subject: title },
  };
}

module.exports = { parseCatalogue, cleanPlan, suggestRemedyPlan, remedyPlanModel };
