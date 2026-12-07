/**
 * @module services/reportPdf
 * @description Render a report straight to PDF with headless Chromium, from a
 * small neutral model, instead of building a Word file and converting it with
 * LibreOffice.
 *
 * Why: LibreOffice can only draw what Word can describe, so reports looked like
 * plain Word pages. HTML gives a designed cover, a contents page with real page
 * numbers, and styled remedy cards, and Chromium shapes Sinhala correctly.
 *
 * The look: a traditional Kandyan liyawela cover (vine border, lotus corners,
 * cream paper), then white pages with one thin dark border. Every section
 * starts on a new page.
 *
 * Model (all text is the client's own; nothing here is another client's copy):
 *   {
 *     cover:    { title, name, lines: [] },
 *     pages:    [{ kind: 'section'|'qa'|'note', title, content?, items?, cards? }],
 *     teaser:   string (optional closing box, see renderTeaser),
 *     meta:     { title, subject },
 *   }
 *
 * Contents page numbers come from the PDF itself: each contents row links to
 * its page, and Chromium writes each link target's page into the PDF's /Dests.
 * A first render reads those, a second render prints them.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { footerText } = require('./branding');

const FONT_DIR = path.join(__dirname, '../assets/fonts');
const RED = '#7a1f1a', GOLD = '#b5832a', INK = '#2a1b12', PAPER = '#f7efdc';

// ─── Chromium ────────────────────────────────────────────────────────────────

/**
 * Find a Chromium binary: CHROMIUM_PATH, then the system one (nixpacks
 * installs `chromium`), then the Playwright copy used on dev machines.
 *
 * @returns {string|null}
 */
function findChromium() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome']) {
    try {
      const p = execFileSync('which', [bin], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      if (p) return p;
    } catch { /* not on PATH */ }
  }
  if (fs.existsSync('/opt/pw-browsers/chromium')) return '/opt/pw-browsers/chromium';
  return null;
}

let browserPromise = null;

/**
 * One shared browser for the process; each render gets its own page.
 * Relaunched when it has died.
 */
async function getBrowser() {
  if (browserPromise) {
    const b = await browserPromise.catch(() => null);
    if (b && b.isConnected()) return b;
    browserPromise = null;
  }
  const executablePath = findChromium();
  if (!executablePath) throw new Error('Chromium not found (set CHROMIUM_PATH)');
  const { chromium } = require('playwright-core');
  browserPromise = chromium.launch({
    executablePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--font-render-hinting=none'],
  });
  const b = await browserPromise;
  b.on('disconnected', () => { browserPromise = null; });
  return b;
}

// ─── Assets ──────────────────────────────────────────────────────────────────

let fontCss = null;
function fontFaces() {
  if (fontCss) return fontCss;
  const face = (family, file, weight) => {
    const b64 = fs.readFileSync(path.join(FONT_DIR, file)).toString('base64');
    return `@font-face{font-family:'${family}';font-weight:${weight};src:url(data:font/ttf;base64,${b64}) format('truetype')}`;
  };
  fontCss = [
    face('Abhaya', 'AbhayaLibre-Regular.ttf', 400),
    face('Abhaya', 'AbhayaLibre-Bold.ttf', 700),
    face('Noto', 'NotoSansSinhala-Regular.ttf', 400),
    face('Noto', 'NotoSansSinhala-Bold.ttf', 700),
  ].join('\n');
  return fontCss;
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Text safe inside a double-quoted CSS string within a <style> element. */
const cssString = (s) => String(s ?? '').replace(/[\\"]/g, '\\$&').replace(/[<>\n\r]/g, ' ');
const svgUrl = (s) => `url("data:image/svg+xml;utf8,${encodeURIComponent(s)}")`;

/** Running liyawela vine for the cover border (a 36×18 tile). */
function vine(rotated) {
  const g = `<g fill="none" stroke="${GOLD}" stroke-width="1.1" stroke-linecap="round">
    <path d="M0 9 C6 2 12 2 18 9 S30 16 36 9"/>
    <path d="M9 4.3 c-3.2 -2.2 -6.4 0.6 -4.4 3 c1.6 1.8 3.8 0.2 2.6 -1.3"/>
    <path d="M27 13.7 c3.2 2.2 6.4 -0.6 4.4 -3 c-1.6 -1.8 -3.8 -0.2 -2.6 1.3"/></g>
  <path d="M15.5 6.5 q2.5 -4.5 6 -4.2 q-1.8 3.6 -6 4.2z" fill="${RED}" opacity=".85"/>
  <path d="M20.5 11.5 q-2.5 4.5 -6 4.2 q1.8 -3.6 6 -4.2z" fill="${RED}" opacity=".85"/>
  <circle cx="2" cy="9" r="1" fill="${GOLD}"/><circle cx="34" cy="9" r="1" fill="${GOLD}"/>`;
  return rotated
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="36" viewBox="0 0 18 36"><g transform="translate(18 0) rotate(90)">${g}</g></svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="18" viewBox="0 0 36 18">${g}</svg>`;
}

/** Lotus (පියුම) used for dividers and bullets. */
function lotus(c1 = RED, c2 = GOLD) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 28">
  <path d="M20 2 C25 9 25 17 20 25 C15 17 15 9 20 2z" fill="${c1}"/>
  <path d="M20 25 C13 22 8 15 7 8 C13 10 18 16 20 25z" fill="${c1}" opacity=".8"/>
  <path d="M20 25 C27 22 32 15 33 8 C27 10 22 16 20 25z" fill="${c1}" opacity=".8"/>
  <path d="M20 25 C12 25 5 21 1 15 C8 15 15 19 20 25z" fill="${c2}"/>
  <path d="M20 25 C28 25 35 21 39 15 C32 15 25 19 20 25z" fill="${c2}"/>
  <rect x="9" y="25.5" width="22" height="1.6" rx=".8" fill="${c2}"/></svg>`;
}

const CORNER = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60">
  <rect x="1" y="1" width="58" height="58" fill="${PAPER}" stroke="${RED}" stroke-width="1.4"/>
  <rect x="5" y="5" width="50" height="50" fill="none" stroke="${GOLD}" stroke-width=".8"/>
  <g transform="translate(30 30)">${[0, 90, 180, 270].map((a) => `<path transform="rotate(${a})" d="M0 -3 C5 -9 5 -17 0 -22 C-5 -17 -5 -9 0 -3z" fill="${RED}"/>`).join('')}
  ${[45, 135, 225, 315].map((a) => `<path transform="rotate(${a})" d="M0 -4 C3 -8 3 -13 0 -16 C-3 -13 -3 -8 0 -4z" fill="${GOLD}"/>`).join('')}
  <circle r="3.4" fill="${GOLD}"/><circle r="1.4" fill="${RED}"/></g></svg>`;

/**
 * Pixel size of a PNG or JPEG, or null.
 *
 * @param {Buffer} buf
 * @returns {{w: number, h: number}|null}
 */
function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
}

/** A square logo sits in the round gold medallion; any other shape is shown as it is. */
function isSquare(buf) {
  const s = imageSize(buf);
  return !!s && s.h > 0 && Math.abs(s.w / s.h - 1) < 0.1;
}

const DIVIDER = '<div class="div"><span></span><i class="lt"></i><span></span></div>';

// ─── Content (the CRM's light markdown) ──────────────────────────────────────

/** **bold** spans; any stray single asterisks are dropped. */
function inline(text) {
  const parts = String(text).replace(/\*\*/g, '\u0000').split('\u0000');
  return parts.map((p, i) => (i % 2 ? `<b>${esc(p.replace(/\*/g, ''))}</b>` : esc(p.replace(/\*/g, '')))).join('');
}

/**
 * Split section text into blocks: headings, bullets, numbered items, paragraphs.
 * Same rules the Word builder used, so saved sections render the same way.
 *
 * @param {string} content
 * @returns {Array<{type: 'h'|'li'|'ol'|'p', text: string}>}
 */
function parseBlocks(content) {
  const out = [];
  for (const raw of String(content || '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || /^[-*_]{3,}$/.test(line)) continue;
    if (/^#{1,6}\s*/.test(line)) { out.push({ type: 'h', text: line.replace(/^#{1,6}\s*/, '').replace(/\*/g, '').trim() }); continue; }
    if (/^\*\*[^*]+\*\*\s*:?$/.test(line)) { out.push({ type: 'h', text: line.replace(/\*/g, '').replace(/:$/, '').trim() }); continue; }
    if (/^[-*•●]\s+/.test(line)) { out.push({ type: 'li', text: line.replace(/^[-*•●]\s+/, '') }); continue; }
    if (/^\d+[.)]\s/.test(line)) { out.push({ type: 'ol', text: line.replace(/^\d+[.)]\s*/, '') }); continue; }
    out.push({ type: 'p', text: line });
  }
  return out;
}

/** A bullet that offers to do the remedy for the customer gets highlighted. */
const OFFERS_HELP = /අප(?:\s|ගේ|ට|\s*ආයතනය|\s*වෙතින්)|අපි ඔබ/;

/**
 * @param {string} content
 * @param {boolean} cards - wrap each heading and what follows in a card (remedies)
 */
function bodyHtml(content, cards) {
  let html = '', list = null, inCard = false;
  const close = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const b of parseBlocks(content)) {
    if (b.type === 'h') {
      close();
      if (cards) { if (inCard) html += '</div>'; html += `<div class="card"><h3>${inline(b.text)}</h3>`; inCard = true; }
      else html += `<h3>${inline(b.text)}</h3>`;
      continue;
    }
    if (b.type === 'li' || b.type === 'ol') {
      if (cards && b.type === 'li' && OFFERS_HELP.test(b.text)) { close(); html += `<p class="offer"><i class="lt"></i>${inline(b.text)}</p>`; continue; }
      const tag = b.type === 'li' ? 'ul' : 'ol';
      if (list !== tag) { close(); html += `<${tag}>`; list = tag; }
      html += `<li>${inline(b.text)}</li>`;
      continue;
    }
    close();
    html += `<p>${inline(b.text)}</p>`;
  }
  close();
  if (inCard) html += '</div>';
  return html;
}

/**
 * The closing box, from the client's own text (plugin setting
 * remedy_plan_teaser). First line is the heading. "- **Head** text" lines
 * become side-by-side cards, a "> " line is the highlighted contact line,
 * and anything after that line is printed small.
 */
function renderTeaser(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const [title, ...rest] = lines;
  let html = '', steps = [], afterContact = false;
  const flushSteps = () => {
    if (!steps.length) return;
    html += `<div class="steps">${steps.map((s) => {
      const m = s.match(/^\*\*([^*]+)\*\*\s*(.*)$/);
      return m ? `<div><b>${esc(m[1])}</b>${inline(m[2])}</div>` : `<div>${inline(s)}</div>`;
    }).join('')}</div>`;
    steps = [];
  };
  for (const l of rest) {
    if (/^[-*•]\s+/.test(l)) { steps.push(l.replace(/^[-*•]\s+/, '')); continue; }
    flushSteps();
    if (l.startsWith('>')) { html += `<div class="contact">${inline(l.replace(/^>\s*/, ''))}</div>`; afterContact = true; continue; }
    html += `<p${afterContact ? ' class="fine"' : ''}>${inline(l)}</p>`;
  }
  flushSteps();
  return `<div class="plan" id="pg-teaser"><h2>${inline(title)}</h2>${DIVIDER}${html}</div>`;
}

// ─── Page ────────────────────────────────────────────────────────────────────

function css(brand) {
  return `${fontFaces()}
@page{size:A4;margin:0}
@page inner{margin:10mm 10mm 12mm;border:1pt solid #3a2418;
  @bottom-center{content:"${cssString(footerText(brand))}  ·  " counter(page);font:9pt Noto;color:${RED};padding-bottom:1.5mm}}
*{box-sizing:border-box}
html{background:#fff}
body{margin:0;font-family:Noto;color:${INK};font-size:10.5pt;line-height:1.78;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.lt{display:inline-block;width:20px;height:14px;background:${svgUrl(lotus())} center/contain no-repeat;vertical-align:-2px}
.div{display:flex;align-items:center;gap:3mm;justify-content:center;margin:2mm auto 7mm;width:70mm}
.div span{flex:1;height:5px;background:${svgUrl(vine(false))} center/auto 100% repeat-x}
.div .lt{width:24px;height:17px}
/* cover */
.cover{height:297mm;position:relative;break-after:page;padding:20mm 22mm;text-align:center;overflow:hidden;
  background:radial-gradient(ellipse at 50% 42%,#fff8e6 0,${PAPER} 60%,#efe0bd 100%)}
.frame{position:absolute;inset:0;border:1.4pt solid ${RED}}
.frame:before{content:"";position:absolute;inset:2.2mm;border:.6pt solid ${GOLD}}
.band{position:absolute}
.band.t,.band.b{left:12mm;right:12mm;height:4.6mm;background:${svgUrl(vine(false))} 0 0/auto 100% repeat-x;border-top:.5pt solid ${GOLD};border-bottom:.5pt solid ${GOLD}}
.band.t{top:3.6mm}.band.b{bottom:3.6mm;transform:scaleY(-1)}
.band.l,.band.r{top:12mm;bottom:12mm;width:4.6mm;background:${svgUrl(vine(true))} 0 0/100% auto repeat-y;border-left:.5pt solid ${GOLD};border-right:.5pt solid ${GOLD}}
.band.l{left:3.6mm}.band.r{right:3.6mm;transform:scaleX(-1)}
.cn{position:absolute;width:11mm;height:11mm;background:${svgUrl(CORNER)} center/contain no-repeat}
.cn.a{top:1.2mm;left:1.2mm}.cn.b{top:1.2mm;right:1.2mm}.cn.c{bottom:1.2mm;left:1.2mm}.cn.d{bottom:1.2mm;right:1.2mm}
.inv{font-family:Abhaya;font-weight:700;color:${RED};font-size:26pt;margin:14mm 0 0}
.cover .div{width:90mm;margin-top:4mm}
.logo{margin:12mm auto 0;max-width:80mm;max-height:80mm}
.logo img{max-width:80mm;max-height:80mm;display:block;margin:0 auto}
.logo.round{width:78mm;height:78mm;border-radius:50%;padding:3.2mm;background:conic-gradient(${GOLD},#e7c675,${GOLD},#8e6118,${GOLD});box-shadow:0 0 0 1.4mm ${PAPER},0 0 0 1.9mm ${RED}}
.logo.round img{width:100%;height:100%;max-width:none;max-height:none;border-radius:50%;object-fit:cover}
.brand{font-family:Abhaya;font-weight:700;font-size:30pt;color:${RED};margin:10mm 0 0;line-height:1.2}
.rtitle{font-family:Abhaya;font-weight:700;font-size:21pt;color:${GOLD};margin-top:2mm}
.who{margin:14mm auto 0;width:125mm;border-top:.8pt solid ${GOLD};border-bottom:.8pt solid ${GOLD};padding:5mm 0 4mm}
.who .nm{font-family:Abhaya;font-weight:700;font-size:23pt;line-height:1.3}
.who .bd{font-size:10.5pt;color:#4a3828}
/* inner pages */
.inner{page:inner}
.flow{padding:10mm 13mm 8mm;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.pg{break-before:page}
.pg:first-child{break-before:auto}
.kicker{text-align:center;font-family:Abhaya;font-weight:700;color:${GOLD};font-size:12pt;letter-spacing:4px}
h2{font-family:Abhaya;font-weight:700;color:${RED};font-size:24pt;line-height:1.3;text-align:center;margin:0 6mm;break-after:avoid}
.body p{margin:0 0 3.2mm;text-align:justify}
.body h3{font-family:Abhaya;font-weight:700;color:${RED};font-size:15.5pt;line-height:1.4;margin:5mm 0 1.5mm;break-after:avoid;border-bottom:.6pt solid ${GOLD};padding-bottom:1mm}
.body ul,.body ol{padding:0;margin:0 0 3mm}
.body ul{list-style:none}
.body ol{padding-left:6mm}
.body li{margin:0 0 2mm;break-inside:avoid}
.body ul>li{position:relative;padding-left:7mm}
.body ul>li:before{content:"";position:absolute;left:0;top:2.2mm;width:4.2mm;height:3mm;background:${svgUrl(lotus(GOLD, RED))} center/contain no-repeat}
.card{border:.8pt solid ${GOLD};border-left:3pt solid ${RED};border-radius:1.5mm;padding:4mm 5mm 2mm;margin:0 0 5mm}
.card h3{border:0;margin-top:0;font-size:16pt}
.offer{background:${RED};color:#fff6e2;border-radius:1.5mm;padding:2.6mm 4mm;margin:2mm 0 3mm !important;text-align:left !important;break-inside:avoid}
.offer .lt{background-image:${svgUrl(lotus('#f3d58a', '#fff6e2'))};margin-right:2mm}
.qa{margin:0 0 6mm}
.qa{break-before:auto}
.qa+.qa{margin-top:8mm}
.qa .q{background:${PAPER};border:.8pt solid ${GOLD};border-left:3pt solid ${RED};border-radius:1.5mm;padding:3mm 4.5mm;margin:0 0 4mm;break-inside:avoid;break-after:avoid}
.qa .q small{display:block;font-family:Noto;font-weight:700;color:${GOLD};font-size:9pt;letter-spacing:1px}
.qa .q span{font-family:Abhaya;font-weight:700;color:${INK};font-size:14.5pt;line-height:1.45}
/* contents */
.toc ol{list-style:none;padding:0;margin:4mm 4mm 0}
.toc li{display:flex;align-items:baseline;gap:3mm;padding:1.6mm 0;border-bottom:.4pt dotted #cdb68a}
.toc a{color:inherit;text-decoration:none;display:contents}
.toc .n{font-family:Abhaya;font-weight:700;color:${GOLD};width:9mm;flex:none}
.toc .t{font-size:11pt;flex:1}
.toc .p{font-family:Abhaya;font-weight:700;color:${RED};font-size:12pt;min-width:8mm;text-align:right}
.toc .extra{border-bottom:0;margin-top:2mm}
.toc .extra .t{color:${RED};font-weight:700}
/* closing box */
.plan{break-before:page;break-inside:avoid;margin-top:4mm;border:1.2pt solid ${RED};outline:.6pt solid ${GOLD};outline-offset:1.4mm;border-radius:2mm;
  background:linear-gradient(180deg,#fff9ec,#f8ebcc);padding:9mm 10mm 7mm;text-align:center}
.plan h2{font-size:22pt;margin:0}
.plan p{margin:0 0 3mm}
.plan .steps{display:flex;gap:4mm;margin:5mm 0 6mm;text-align:left}
.plan .steps div{flex:1;background:#fffdf6;border:.6pt solid ${GOLD};border-radius:1.5mm;padding:3mm 3.5mm;font-size:10pt;line-height:1.75}
.plan .steps b{display:block;font-family:Abhaya;color:${RED};font-size:13.5pt;margin-bottom:1mm}
.plan .contact{display:inline-block;background:${RED};color:#fff6e2;border-radius:10mm;padding:2mm 7mm;font-weight:700;font-size:11pt;margin-bottom:3mm}
.plan .fine{font-size:8.8pt;color:#6b5843}
.sign{text-align:right;margin-top:12mm;font-weight:700}
/* remedy plan */
.rp ~ .plan{break-before:auto;margin-top:8mm}
.rp-intro p{text-align:justify;margin:0 0 3mm}
.rp-issue{margin:0 0 9mm}
.rp-issue h3{font-family:Abhaya;font-weight:700;color:${RED};font-size:21pt;line-height:1.4;margin:0 0 1mm;break-after:avoid}
.rp-issue .why{margin:0 0 3mm;text-align:justify}
.rp-box{border:.8pt solid ${GOLD};border-radius:1.5mm;padding:3mm 4.5mm 1.5mm;margin:0 0 3mm;break-inside:avoid}
.rp-box .lbl{font-family:Abhaya;font-weight:700;font-size:15.5pt;color:${GOLD};margin:0 0 1.5mm}
.rp-box ul{list-style:none;padding:0;margin:0}
.rp-box li{position:relative;padding-left:7mm;margin:0 0 1.6mm}
.rp-box li:before{content:"";position:absolute;left:0;top:2.2mm;width:4.2mm;height:3mm;background:${svgUrl(lotus(GOLD, RED))} center/contain no-repeat}
.rp-offer{display:flex;gap:4mm;align-items:baseline;border-top:.4pt dotted #cdb68a;padding:2mm 0}
.rp-offer:first-of-type{border-top:0}
.rp-offer .nm{font-weight:700;color:${RED}}
.rp-offer .dt{display:block;font-size:9.6pt;color:#4a3828}
.rp-offer .pr{margin-left:auto;font-family:Abhaya;font-weight:700;font-size:13pt;white-space:nowrap}
.rp-we{background:#fdf6e6;border-color:${RED};border-left:3pt solid ${RED}}
.rp-we .lbl{color:${RED}}
.rp-sum{break-inside:avoid;margin:4mm 0 0}
.rp-sum table{width:100%;border-collapse:collapse;font-size:10.5pt}
.rp-sum td{padding:2mm 1mm;border-bottom:.4pt solid #e2d3b0}
.rp-sum td:last-child{text-align:right;font-family:Abhaya;font-weight:700;font-size:12.5pt;white-space:nowrap}
.rp-sum tr.tot td{border-bottom:0;border-top:1pt solid ${RED};color:${RED};font-weight:700;font-size:12pt}
`;
}

/**
 * @param {Object} model
 * @param {Object} brand
 * @param {Object<string, number>} pageOf - contents anchor id → page number
 * @returns {string}
 */
function buildHtml(model, brand, pageOf) {

  if (model.remedy) return pageHtml(model, brand, remedyHtml(model.remedy), renderTeaser(model.teaser), '');

  const pages = (model.pages || []).filter((p) => p && (p.content || (p.items && p.items.length)));
  let n = 0;
  const rows = [];
  const pagesHtml = pages.map((p, i) => {
    const id = `pg-${i}`;
    const num = p.kind === 'section' ? String(++n).padStart(2, '0') : '';
    if (p.title) rows.push({ id, num, title: p.title });
    let body;
    if (p.kind === 'qa') {
      body = p.items.filter((q) => q && q.answer).map((q, k) => `<div class="qa"><div class="q"><small>ගැටලුව ${k + 1}</small><span>${inline(q.question || '')}</span></div>${bodyHtml(q.answer, false)}</div>`).join('');
    } else {
      body = bodyHtml(p.content, !!p.cards);
    }
    return `<section class="pg" id="${id}">${num ? `<div class="kicker">${num}</div>` : ''}${p.title ? `<h2>${inline(p.title)}</h2>${DIVIDER}` : ''}<div class="body">${body}</div></section>`;
  }).join('\n');

  const teaser = renderTeaser(model.teaser);
  if (teaser) rows.push({ id: 'pg-teaser', num: '✦', title: String(model.teaser).trim().split('\n')[0].trim(), extra: true });

  const toc = rows.length > 2
    ? `<section class="pg toc"><h2>${esc(model.contentsTitle || 'පටුන')}</h2>${DIVIDER}<ol>${rows.map((r) =>
      `<li${r.extra ? ' class="extra"' : ''}><a href="#${r.id}"><span class="n">${esc(r.num)}</span><span class="t">${inline(r.title)}</span><span class="p">${pageOf[r.id] ?? ''}</span></a></li>`).join('')}</ol></section>`
    : '';

  return pageHtml(model, brand, pagesHtml, teaser, toc);
}

/** The whole document: liyawela cover, then the inner pages. */
function pageHtml(model, brand, pagesHtml, teaser, toc) {
  const cover = model.cover || {};
  const logo = brand.logo
    ? `<div class="logo${isSquare(brand.logo.buffer) ? ' round' : ''}"><img src="data:image/${brand.logo.type === 'jpg' ? 'jpeg' : 'png'};base64,${brand.logo.buffer.toString('base64')}"></div>`
    : '';
  const frame = '<div class="frame"><div class="band t"></div><div class="band b"></div><div class="band l"></div><div class="band r"></div><i class="cn a"></i><i class="cn b"></i><i class="cn c"></i><i class="cn d"></i></div>';
  const sign = brand.signature
    ? `<div class="sign">මෙයට,<br>${esc(brand.signature)}</div>`
    : '';

  return `<!doctype html><html lang="si"><head><meta charset="utf-8"><title>${esc(model.meta?.title || '')}</title><style>${css(brand)}</style></head><body>
<div class="cover">${frame}
  ${brand.invocation ? `<div class="inv">${esc(brand.invocation)}</div>${DIVIDER}` : '<div style="height:20mm"></div>'}
  ${logo}
  ${brand.name ? `<div class="brand">${esc(brand.name)}</div>` : ''}
  ${cover.title ? `<div class="rtitle">${esc(cover.title)}</div>` : ''}
  <div class="who"><div class="nm">${esc(cover.name || '')}</div>${(cover.lines || []).filter(Boolean).map((l) => `<div class="bd">${esc(l)}</div>`).join('')}</div>
</div>
<div class="inner"><div class="flow">
${toc}
${pagesHtml}
${teaser}
${sign}
</div></div>
</body></html>`;
}

const money = (n) => (Number(n) > 0 ? `රු. ${Number(n).toLocaleString('en-US')}` : '');

/**
 * The body of a remedy plan: intro, one block per issue (what the customer can
 * do themselves, then what the business does for them, with prices), and a
 * price summary.
 *
 * @param {{intro?: string, issues?: Array, labels?: Object}} plan
 */
function remedyHtml(plan) {
  const L = { self: 'ඔබටම කළ හැකි', we: 'අපි ඔබ වෙනුවෙන් කරන්නම්', sum: 'අපි ඔබ වෙනුවෙන් කරන පිළියම්', total: 'සියල්ලම කරනවා නම්', ...(plan.labels || {}) };
  const issues = (plan.issues || []).filter((x) => x && (x.title || (x.self || []).length || (x.offers || []).length));
  const intro = String(plan.intro || '').split(/\n+/).map((l) => l.trim()).filter(Boolean).map((l) => `<p>${inline(l)}</p>`).join('');
  const all = [];
  const blocks = issues.map((x, i) => {
    const self = (x.self || []).map((t) => String(t).trim()).filter(Boolean);
    const offers = (x.offers || []).filter((o) => o && o.name);
    offers.forEach((o) => all.push(o));
    return `<div class="rp-issue"><div class="kicker" style="text-align:left">${String(i + 1).padStart(2, '0')}</div>
      <h3>${inline(x.title || '')}</h3>${x.why ? `<p class="why">${inline(x.why)}</p>` : ''}
      ${self.length ? `<div class="rp-box"><div class="lbl">${esc(L.self)}</div><ul>${self.map((t) => `<li>${inline(t)}</li>`).join('')}</ul></div>` : ''}
      ${offers.length ? `<div class="rp-box rp-we"><div class="lbl">${esc(L.we)}</div>${offers.map((o) =>
        `<div class="rp-offer"><div><span class="nm">${inline(o.name)}</span>${o.detail ? `<span class="dt">${inline(o.detail)}</span>` : ''}</div><div class="pr">${money(o.price)}</div></div>`).join('')}</div>` : ''}
    </div>`;
  }).join('');
  const priced = all.filter((o) => Number(o.price) > 0);
  const total = priced.reduce((a, o) => a + Number(o.price), 0);
  const summary = priced.length > 1
    ? `<div class="rp-sum"><h3 style="font-family:Abhaya;color:${RED};font-size:20pt;margin:0 0 2mm">${esc(L.sum)}</h3><table>${priced.map((o) =>
      `<tr><td>${inline(o.name)}</td><td>${money(o.price)}</td></tr>`).join('')}<tr class="tot"><td>${esc(L.total)}</td><td>${money(total)}</td></tr></table></div>`
    : '';
  return `<section class="pg rp">${intro ? `<div class="rp-intro">${intro}</div>${DIVIDER}` : ''}${blocks}${summary}</section>`;
}

/** Read each named destination's page number out of a Chromium PDF. */
async function destinationPages(pdfBuffer) {
  const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef } = require('pdf-lib');
  const doc = await PDFDocument.load(pdfBuffer);
  const index = new Map(doc.getPages().map((p, i) => [p.ref.toString(), i + 1]));
  const dests = doc.catalog.lookupMaybe(PDFName.of('Dests'), PDFDict);
  const out = {};
  if (!dests) return out;
  for (const [key, val] of dests.entries()) {
    const arr = val instanceof PDFRef ? doc.context.lookup(val, PDFArray) : val;
    const target = arr instanceof PDFArray ? arr.get(0) : null;
    const page = target ? index.get(target.toString()) : undefined;
    if (page) out[key.decodeText ? key.decodeText() : key.toString().replace(/^\//, '')] = page;
  }
  return out;
}

/**
 * Render a report model to a finished PDF Buffer, metadata stamped.
 *
 * @param {Object} model
 * @param {Object} brand - from getBrand()
 * @returns {Promise<Buffer>}
 */
async function renderReportPdf(model, brand) {
  const browser = await getBrowser();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const render = async (pageOf) => {
      await page.setContent(buildHtml(model, brand, pageOf), { waitUntil: 'load', timeout: 60000 });
      await page.evaluate(() => document.fonts.ready);
      return page.pdf({ printBackground: true, preferCSSPageSize: true, timeout: 120000 });
    };
    const first = await render({});
    const pdf = model.remedy ? first : await render(await destinationPages(first));

    const { PDFDocument } = require('pdf-lib');
    const doc = await PDFDocument.load(pdf);
    doc.setTitle(model.meta?.title || brand.pdf.title || '');
    doc.setAuthor(brand.pdf.author || '');
    doc.setCreator(brand.pdf.producer || '');
    doc.setProducer(brand.pdf.producer || '');
    doc.setSubject(model.meta?.subject || brand.pdf.subject || '');
    doc.setKeywords([]);
    return Buffer.from(await doc.save());
  } finally {
    await context.close().catch(() => {});
  }
}

/** False when REPORT_ENGINE=docx forces the old LibreOffice path. */
function htmlEngineEnabled() {
  return String(process.env.REPORT_ENGINE || '').toLowerCase() !== 'docx';
}

module.exports = { renderReportPdf, htmlEngineEnabled, buildHtml, parseBlocks };
