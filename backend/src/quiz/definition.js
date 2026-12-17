/**
 * @module quiz/definition
 * @description English labels for the Ritual quiz answers, for the CRM screens.
 * The website quiz (pahantharu_web, public/quiz/index.html) sends option
 * indexes, so the ORDER here must match the order there.
 */

'use strict';

const ASKS = ['Blocked / no-contact person to talk again', 'Restart an ended relationship',
  'Know their true feelings and if someone else is involved', 'Solve a third person problem',
  'Stop fights, save the relationship', 'Family against the relationship, or marriage problems', 'Something else'];

const HOW_LONG = ['This week', '1 to 4 weeks', '1 to 6 months', 'More than 6 months'];

const TRIED = ['Talked to them', 'Waited', 'Got a gurukam', 'Tried black magic', 'Counselling', 'Another ritual', 'Nothing yet'];
const MATTERS = {
  love: ['Peace of mind again', 'Dream of a future together again', 'Clear decision about the relationship',
    'Stop worrying what comes next', 'Move life forward'],
  exam: ['Believe in myself', 'Fear goes', 'Family at ease', 'Effort not wasted', 'Planned future opens'],
  other: ['Feel like myself again', 'Fear goes', 'Peace at home', 'Move forward again', 'Not feel alone'],
};

/** Question steps in screen order, with the name shown in the CRM. */
const STEPS = {
  start: 'Start screen', q1: 'What they need', q7: 'How long it has been going on', q2: 'What they tried', q3: 'What matters most',
  how: 'Ritual animation', trust: 'Trust screen', q4: 'Ask their Guardian Angel?', q5: 'Their doubt',
  doubt: 'Answer to their doubt', q6: 'Ready to follow and wait', end: 'Summary of their answers',
  plan: 'Choosing what fits them',
};

const SINGLE = {
  q5: ['The cost', 'Will it work', 'Can I trust you', 'Privacy', 'Never done one', 'No doubt'],
  q6: ['Yes, ready', 'Will try their best', 'Wants more details first'],
};

/** One word per screen, for the step bar in the CRM. */
const SHORT = {
  start: 'Start', q1: 'Need', q7: 'Time', q2: 'Tried', q3: 'Matters', how: 'Ritual', trust: 'Trust', q4: 'Angel',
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

const kindOf = q1 => (q1 === 6 ? 'other' : 'love');

const pick = (list, v) => [].concat(v ?? []).map(n => list[n]).filter(Boolean).join(', ');

/** Turn stored answers into [{ step, question, answer }] rows for the CRM. */
function describe(answers = {}) {
  if (answers.v !== VERSION) return [];
  const love = kindOf(answers.q1) === 'love';
  const angel = love
    ? 'YES. Ask: what are they hiding and what do they want, is there someone else, future problems, a better future'
    : 'YES. Ask: future problems, is a better future ahead';
  const lists = { q1: ASKS, q7: HOW_LONG, q2: TRIED, q3: MATTERS[kindOf(answers.q1)], q4: [angel, 'No'], ...SINGLE };
  const rows = Object.keys(STEPS)
    .map(step => ({ step, question: STEPS[step], answer: lists[step] ? pick(lists[step], answers[step]) : '' }))
    .filter(r => r.answer);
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
