/**
 * @module utils/sectionTitle
 * @description The model often opens a report section with its own title
 * ("### ඔබේ පෞරුෂයේ සැඟවුණු ස්වභාවය…"). The document already prints the
 * section's label as its heading, so that first line is a second, different
 * title. Drop it before the section is saved.
 */

'use strict';

// A markdown heading ("# …" to "###### …") or a line that is wholly bold.
const TITLE_LINE = /^\s*(?:#{1,6}\s+\S.*|\*\*[^*\n]+\*\*\s*:?)\s*$/;

/**
 * Remove the section's opening title line, if it has one.
 * Only the first non-blank line is looked at, and only when body text follows
 * it. When the section has more headings further down, its first heading is a
 * sub-heading like the rest (the remedies section opens with its first problem
 * this way), so the text is left as it is.
 *
 * @param {string} text
 * @returns {string}
 */
function stripLeadingTitle(text) {
  if (typeof text !== 'string') return text;
  const lines = text.replace(/^\uFEFF/, '').split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first === -1 || !TITLE_LINE.test(lines[first])) return text;
  const restLines = lines.slice(first + 1);
  if (restLines.some((l) => /^\s*#{1,6}\s+\S/.test(l))) return text;
  const rest = restLines.join('\n').trimStart();
  return rest ? rest : text;
}

module.exports = { stripLeadingTitle };
