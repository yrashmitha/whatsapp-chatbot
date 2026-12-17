/**
 * @module quiz/definition
 * @description English labels for the Ritual quiz answers, for the CRM screens.
 * The website quiz (pahantharu_web, public/quiz/index.html) sends option
 * indexes, so the ORDER here must match the order there.
 */

'use strict';

const ASKS = ['They blocked me', 'Someone else has them', 'They left me', 'They are not like before',
  'They say they will leave me', 'Family against us, or marriage problems', 'Wrote it in their own words'];

/** The "help I need" screen changes with the first answer (same order as ASKS; the last is the general set). */
const HELP = [
  ['For them to talk to me again', 'To understand why they blocked me', 'To start our relationship again', 'To calm my mind while I wait', 'To get clarity on my future with them'],
  ['For them to come back to me', 'To know if it is real or only temporary', 'To solve the third person problem', 'To calm my mind', 'To understand if we have a future'],
  ['For them to come back to me', 'To know if they still think of me', 'To start again from the beginning', 'To heal my heart', 'To get clarity on my future with them'],
  ['For the love to return like before', 'To understand what changed', 'To get close again', 'To protect what we have', 'To understand where our love is going'],
  ['For them to stay', 'To stop the breakup', 'To get a clear decision', 'To calm my mind', 'To get clarity on our future'],
  ['For the family to accept us', 'To be free of the pressure on us', 'To solve the problems at home', 'To calm my mind', 'To understand where we go from here'],
  ['For them to come back to me', 'To know their true feelings', 'To calm my mind', 'To protect our relationship', 'To understand my future with them'],
];

const SERVICES = ['Ritual in my own name for my need, with Photos and Video', 'Reiki: ease my stress and gain strength to stand strong in this hard time', 'Special mantra methods for my need, to speed up results', 'Free Tarot reading after one month, to see how the Ritual energy was absorbed for my need', 'Money back option if no good results for my matter within 6 months'];

const REL = ['A couple', 'Married', 'Secret or complicated', 'Two men', 'Two women', 'Prefers not to say'];

const HOW_LONG = ['This week', '1 to 4 weeks', '1 to 6 months', 'More than 6 months'];

const TRIED = ['Talked to them', 'Waited', 'Got a gurukam', 'Tried black magic', 'Counselling', 'Another ritual', 'Nothing yet'];

/** Question steps in screen order, with the name shown in the CRM. */
const STEPS = {
  start: 'Start screen', q1: 'Their situation', q8: 'The help they need', q7: 'How long it has been going on',
  q2: 'What they tried', how: 'Ritual animation', trust: 'Trust screen', q9: 'Their relationship', q4: 'Ask their Guardian Angel?', q5: 'Their doubt',
  doubt: 'Answer to their doubt', q6: 'Ready to follow and wait', end: 'Summary of their answers',
  plan: 'Choosing what fits them',
};

const SINGLE = {
  q5: ['The cost', 'Will it work', 'Can I trust you', 'Privacy', 'Never done one', 'No doubt'],
  q6: ['Yes, ready', 'Will try their best', 'Wants more details first'],
};

/** One word per screen, for the step bar in the CRM. */
const SHORT = {
  start: 'Start', q1: 'Situation', q8: 'Help', q7: 'Time', q2: 'Tried', how: 'Ritual', trust: 'Trust', q9: 'Bond', q4: 'Angel',
  q5: 'Doubt', doubt: 'Reply', q6: 'Ready', end: 'Summary', plan: 'Pricing',
};

/**
 * Numbered steps for one person: done, doing, dropped or still ahead.
 * The doubt reply screen only exists when their doubt was one of the first five.
 */
function journey(step, status, answers = {}) {
  const keys = Object.keys(SHORT).filter(k => k !== 'doubt' || (answers.q5 >= 0 && answers.q5 <= 4) || step === 'doubt');
  const at = keys.indexOf(step);
  if (at < 0) return [];
  const stuck = ['stopped', 'left'].includes(status);
  return keys.map((k, i) => {
    let state = 'ahead';
    if (i < at) state = 'done';
    else if (i === at) state = status === 'completed' ? 'done' : stuck ? 'dropped' : 'doing';
    return { n: i + 1, key: k, label: SHORT[k], state };
  });
}

/** Version of the question set these labels belong to. */
const VERSION = 3;

const pick = (list, v) => [].concat(v ?? []).map(n => list[n]).filter(Boolean).join(', ');

const ranked = (list, v) => [].concat(v ?? []).map((n, i) => list[n] && `${i + 1}. ${list[n]}`).filter(Boolean).join('  ');

/** Turn stored answers into [{ step, question, answer }] rows for the CRM. */
function describe(answers = {}) {
  if (answers.v !== VERSION) return [];
  const angel = 'YES. Ask: what are they hiding and what do they want, is there someone else, future problems, a better future';
  const helpSet = HELP[answers.q1 >= 0 && answers.q1 <= 5 ? answers.q1 : 6];
  const lists = { q1: ASKS, q8: helpSet, q7: HOW_LONG, q2: TRIED, q9: REL, q4: [angel, 'No'], ...SINGLE };
  const rows = Object.keys(STEPS)
    .map(step => ({ step, question: STEPS[step], answer: lists[step] ? (step === 'q8' ? ranked(lists[step], answers[step]) : pick(lists[step], answers[step])) : '' }))
    .filter(r => r.answer);
  if (typeof answers.tx === 'string' && answers.tx.trim()) {
    rows.splice(1, 0, { step: 'tx', question: 'Their own words', answer: answers.tx.trim() });
  }
  const chosen = [].concat(answers.sv ?? []).map(n => SERVICES[n]).filter(Boolean);
  if (chosen.length) rows.push({ step: 'sv', question: 'Services they chose on the last page', answer: chosen.join('  |  ') });
  const CARDS = ['Royal', 'Premium', 'Private', 'Shared Ritual (group blessing)'];
  const seen = [].concat(answers.pv ?? []).map(n => CARDS[n]).filter(Boolean).join(', ');
  if (seen) rows.push({ step: 'pv', question: 'Opened the price side of', answer: seen });
  if (answers.lk === 1) rows.push({ step: 'lk', question: 'Opened "lock your slot with Rs 1,000"', answer: 'Yes' });
  if (answers.ot === 1) rows.push({ step: 'ot', question: 'Tapped "see other packages" (price felt too high)', answer: 'Yes' });
  if (answers.sa === 1) rows.push({ step: 'sa', question: 'Opened "see all packages"', answer: 'Yes' });
  const pack = ['Private (Rs 5,000)', 'Premium (Rs 7,500)', 'Royal (Rs 12,500)'][answers.pk];
  if (pack) rows.push({ step: 'pk', question: 'Package button pressed', answer: pack });
  return rows;
}

module.exports = { STEPS, VERSION, describe, journey };
