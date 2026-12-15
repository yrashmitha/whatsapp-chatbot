/**
 * @module quiz/definition
 * @description English labels for the Ritual quiz answers, for the CRM screens.
 * The website quiz (pahantharu_web, public/quiz/index.html) sends option
 * indexes, so the ORDER here must match the order there.
 */

'use strict';

const ASKS = ['Blocked / no-contact person to talk again', 'Restart an ended relationship',
  'Stop fights, save the relationship', 'Pass an exam', 'Remove evil eye and blockages', 'Something else'];

const COST = ['Sleep', 'Work or studies', 'Health', 'Family time'];
const TRIED = ['Talked to them', 'Waited', 'Got a gurukam', 'Tried black magic', 'Counselling', 'Another ritual', 'Nothing yet'];
const DEEP = {
  love: ['Feel like myself again', 'Stop blaming myself', 'Stop asking why', 'Our planned future comes back', 'Not feel alone'],
  exam: ['Believe in myself', 'Fear goes', 'Family at ease', 'Effort not wasted', 'Planned future opens'],
  other: ['Feel like myself again', 'Fear goes', 'Peace at home', 'Move forward again', 'Not feel alone'],
};

/** Question steps in screen order, with the name shown in the CRM. */
const STEPS = {
  start: 'Start screen', q1: 'What they need', q2: 'What it cost them', q3: 'What they tried',
  deep: 'What they want back', day: 'The day it happens', q6: 'Hidden thing', q7: 'Their worry',
  refund: 'Money back screen', q8: 'Guardian Angel', rules: 'Rules', q9: 'When it matters', end: 'Last screen',
};

const SINGLE = {
  q6: ['Yes', 'No', 'Not sure'],
  q7: ['The money', 'Will it work', 'Privacy', 'Never done one'],
  q8: ['Yes, wants it', 'Tell me more'],
  rules: ['Yes, can follow', 'Will try their best'],
  q9: ['Has a fixed date', 'Within weeks', 'Within months', 'No rush'],
};

const kindOf = q1 => (q1 === 3 ? 'exam' : q1 >= 4 ? 'other' : 'love');

const pick = (list, v) => [].concat(v ?? []).map(n => list[n]).filter(Boolean).join(', ');

/** Turn stored answers into [{ step, question, answer }] rows for the CRM. */
function describe(answers = {}) {
  const lists = { q1: ASKS, q2: COST, q3: TRIED, deep: DEEP[kindOf(answers.q1)], ...SINGLE };
  return Object.keys(STEPS)
    .map(step => {
      const answer = step === 'day'
        ? (typeof answers.day === 'string' ? answers.day.trim() : '')
        : lists[step] ? pick(lists[step], answers[step]) : '';
      return { step, question: STEPS[step], answer };
    })
    .filter(r => r.answer);
}

module.exports = { STEPS, describe };
