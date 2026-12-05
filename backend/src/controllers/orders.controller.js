/**
 * @module controllers/orders.controller
 * @description Handlers for CRM order routes (list, export CSV, update status/flags/fields/notes).
 */

'use strict';

const db = require('../db');
const resolveClientId = require('../middleware/resolveClientId');
const { hasPermission } = require('../services/permissions');
const { creditIfPaid, TZ, VALUE_SQL } = require('../services/salesCredit');
const { fetchAdSpend } = require('../services/metaConversions');
const commission = require('../services/commission');
const { generateOrderId } = require('../services/gemini');
const clientRouter = require('../services/clientRouter');
const { DELIVERY_BASE_URL } = require('../config/env');

/**
 * The price filter: a whole rupee amount, or 'none' for orders with no price
 * recorded. Matched on the same order value the income figures use (price,
 * else the paid amount, else the items), rounded to the rupee. Anything else
 * is ignored, so a bad value shows every order instead of failing.
 */
function priceCondition(raw, params) {
  const v = String(raw || '').trim();
  if (v === 'none') return `ROUND(${VALUE_SQL}) = 0`;
  if (!/^\d{1,9}$/.test(v)) return null;
  params.push(parseInt(v, 10));
  return `ROUND(${VALUE_SQL}) = $${params.length}`;
}

/**
 * The SQL for ?source=. "web" means the customer came through the website:
 * an order placed there (source=web) or one made in WhatsApp after a tap on
 * the site (ad_via=website_whatsapp). Matching only source=web left the
 * Website filter empty while most website customers order in chat.
 */
function sourceCondition(source, params, alias = '') {
  if (!source) return null;
  const cf = `${alias}custom_fields`;
  if (source === 'web') return `(${cf}->>'source'='web' OR ${cf}->>'ad_via'='website_whatsapp')`;
  params.push(source);
  return `${cf}->>'source'=$${params.length}`;
}

/**
 * GET /api/orders — paginated order list with optional status and search filters.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function listOrders(req, res) {
  const clientId = resolveClientId(req);
  const page   = Math.max(1, parseInt(req.query.page) || 1);
  const limit  = Math.min(100, parseInt(req.query.limit) || 20);
  const offset = (page - 1) * limit;
  const status    = req.query.status    || '';
  const search    = req.query.search    || '';
  const date_from = req.query.date_from || '';
  const date_to   = req.query.date_to   || '';
  // Who closed it: a crm_users id, 'bot' for sales nobody claimed, or blank for
  // everyone.
  //
  // This is a view, not a restriction, and it stays that way for operators too.
  // Credit is stamped at payment, so a pending order has none - filtering an
  // operator's list to their own credited sales would hide every order they are
  // meant to be chasing and show them only the ones already paid. The inbox is
  // shared; what is private is the money, and that is scoped in the income
  // summary instead.
  const operator = req.query.operator || '';
  // ?source=web narrows to website orders (set by the header's Web chip).
  const source = req.query.source || '';
  // Sort direction on the order date. Whitelisted — never interpolate raw input
  // into SQL. Newest-first stays the default.
  const dir = String(req.query.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  try {
    const conditions = [];
    const params = [];
    if (clientId)   { params.push(clientId);        conditions.push(`o.client_id=$${params.length}`); }
    const srcCond = sourceCondition(source, params, 'o.');
    if (srcCond) conditions.push(srcCond);
    if (status)     { params.push(status);           conditions.push(`o.status=$${params.length}`); }
    if (search)     { params.push(`%${search}%`);   conditions.push(`(o.order_id ILIKE $${params.length} OR o.phone_number ILIKE $${params.length})`); }
    if (date_from)  { params.push(date_from);        conditions.push(`(o.created_at AT TIME ZONE '${TZ}')::date >= $${params.length}::date`); }
    if (date_to)    { params.push(date_to);          conditions.push(`(o.created_at AT TIME ZONE '${TZ}')::date <= $${params.length}::date`); }
    if (operator === 'bot') { conditions.push(`o.credited_to IS NULL`); }
    else if (operator)      { params.push(parseInt(operator, 10)); conditions.push(`o.credited_to=$${params.length}`); }
    const priceCond = priceCondition(req.query.price, params);
    if (priceCond) conditions.push(priceCond);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);  const limitIdx  = params.length;
    params.push(offset); const offsetIdx = params.length;
    const countConditions = [];
    const countParams = [];
    if (clientId)   { countParams.push(clientId);       countConditions.push(`client_id=$${countParams.length}`); }
    const countSrc = sourceCondition(source, countParams);
    if (countSrc) countConditions.push(countSrc);
    if (status)     { countParams.push(status);          countConditions.push(`status=$${countParams.length}`); }
    if (search)     { countParams.push(`%${search}%`);  countConditions.push(`(order_id ILIKE $${countParams.length} OR phone_number ILIKE $${countParams.length})`); }
    if (date_from)  { countParams.push(date_from);       countConditions.push(`(created_at AT TIME ZONE '${TZ}')::date >= $${countParams.length}::date`); }
    if (date_to)    { countParams.push(date_to);         countConditions.push(`(created_at AT TIME ZONE '${TZ}')::date <= $${countParams.length}::date`); }
    if (operator === 'bot') { countConditions.push(`credited_to IS NULL`); }
    else if (operator)      { countParams.push(parseInt(operator, 10)); countConditions.push(`credited_to=$${countParams.length}`); }
    const countPrice = priceCondition(req.query.price, countParams);
    if (countPrice) countConditions.push(countPrice);
    const countWhere = countConditions.length ? `WHERE ${countConditions.join(' AND ')}` : '';
    const [rows, countRes] = await Promise.all([
      db.pgQuery(`SELECT o.*, o.phone_number AS phone, COALESCE(NULLIF(NULLIF(TRIM(o.custom_fields->>'customer_name'), ''), 'N/A'), NULLIF(cu.name, 'N/A')) AS customer_name FROM orders o LEFT JOIN customers cu ON cu.phone_number=o.phone_number ${where} ORDER BY o.created_at ${dir}, o.order_id ${dir} LIMIT $${limitIdx} OFFSET $${offsetIdx}`, params),
      db.pgQuery(`SELECT COUNT(*) FROM orders o ${countWhere}`, countParams),
    ]);
    const orders = rows.rows.map(o => ({
      ...o,
      delivery_url: o.delivery_token ? `${DELIVERY_BASE_URL}/r/${o.delivery_token}` : null,
      ...orderLinks(o),
    }));
    res.json({ orders, total: parseInt(countRes.rows[0].count), page, limit });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}

// The website's client: only its orders can be paid on the website.
const WEB_CLIENT_ID = process.env.WEB_CLIENT_ID || null;
// Orders still waiting for money. Not payment_identified: a slip has come, so a
// card link would invite a second payment.
const UNPAID = new Set(['pending', 'pending-payment']);

/**
 * pay_url: the website's card payment page for an unpaid order of the website's
 * client. The page asks the CRM for the service and price, so the bare link is
 * enough and nobody can change the amount by editing it.
 *
 * from_web: the customer came through the website, either an order placed there
 * or a WhatsApp chat opened from it with a ref code. Its Purchase goes to Meta
 * as a website conversion (services/metaConversions.js), crediting the website ad.
 */
function orderLinks(o) {
  const cf = (typeof o.custom_fields === 'string'
    ? (() => { try { return JSON.parse(o.custom_fields); } catch { return {}; } })()
    : o.custom_fields) || {};
  const fromWeb = cf.source === 'web' || cf.ad_via === 'website_whatsapp'
    || Object.keys(cf).some((k) => k.startsWith('meta_'));
  const payable = WEB_CLIENT_ID && o.client_id === WEB_CLIENT_ID && UNPAID.has(o.status);
  return {
    from_web: fromWeb ? (cf.source === 'web' ? 'website' : 'website_whatsapp') : null,
    pay_url: payable ? `${DELIVERY_BASE_URL}/order/${encodeURIComponent(o.order_id)}` : null,
  };
}

/**
 * GET /api/orders/export — download orders as CSV.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function exportOrders(req, res) {
  const clientId  = resolveClientId(req);
  const status    = req.query.status    || '';
  const search    = req.query.search    || '';
  const date_from = req.query.date_from || '';
  const date_to   = req.query.date_to   || '';
  const source    = req.query.source    || '';
  try {
    const conditions = [];
    const params = [];
    if (clientId)  { params.push(clientId);       conditions.push(`o.client_id=$${params.length}`); }
    const srcCond = sourceCondition(source, params, 'o.');
    if (srcCond) conditions.push(srcCond);
    if (status)    { params.push(status);          conditions.push(`o.status=$${params.length}`); }
    if (search)    { params.push(`%${search}%`);  conditions.push(`(o.order_id ILIKE $${params.length} OR o.phone_number ILIKE $${params.length})`); }
    if (date_from) { params.push(date_from);       conditions.push(`(o.created_at AT TIME ZONE '${TZ}')::date >= $${params.length}::date`); }
    if (date_to)   { params.push(date_to);         conditions.push(`(o.created_at AT TIME ZONE '${TZ}')::date <= $${params.length}::date`); }
    const priceCond = priceCondition(req.query.price, params);
    if (priceCond) conditions.push(priceCond);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const r = await db.pgQuery(
      `SELECT o.order_id, o.phone_number, COALESCE(NULLIF(NULLIF(TRIM(o.custom_fields->>'customer_name'), ''), 'N/A'), NULLIF(cu.name, 'N/A')) AS customer_name, o.status,
              o.custom_fields, o.notes, o.created_at, o.client_id
       FROM orders o LEFT JOIN customers cu ON cu.phone_number=o.phone_number
       ${where} ORDER BY o.created_at DESC`, params
    );
    // Collect all unique custom_field keys across all rows (skip internal product_id key)
    const cfKeySet = new Set();
    for (const row of r.rows) {
      const cf = typeof row.custom_fields === 'string'
        ? JSON.parse(row.custom_fields || '{}')
        : (row.custom_fields || {});
      Object.keys(cf).filter(k => k !== 'product_id').forEach(k => cfKeySet.add(k));
    }
    const cfKeys = [...cfKeySet];

    const fixedCols = ['order_id', 'phone_number', 'customer_name', 'status', 'notes', 'created_at', 'client_id'];
    // Records (card payment, detected slip) as JSON, not "[object Object]".
    const escape = v => `"${(v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')).replace(/"/g, '""')}"`;
    const allHeaders = [...fixedCols, ...cfKeys].map(escape).join(',');

    const dataRows = r.rows.map(row => {
      const cf = typeof row.custom_fields === 'string'
        ? JSON.parse(row.custom_fields || '{}')
        : (row.custom_fields || {});
      return [
        ...fixedCols.map(c => escape(row[c])),
        ...cfKeys.map(k => escape(cf[k])),
      ].join(',');
    });

    // UTF-8 BOM ensures Excel/Sheets renders Sinhala and other Unicode text correctly
    const BOM = '\uFEFF';
    const csv = BOM + [allHeaders, ...dataRows].join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="orders-${Date.now()}.csv"`);
    res.send(csv);
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}

// Statuses that represent a confirmed payment (matches metaConversions.js's Purchase-event gate)
const PAID_STATUSES = ['payment_received', 'paid', 'delivered', 'done', 'complete'];

/**
 * GET /api/orders/income-summary — total income for a paid-date range (default: current calendar month).
 * Accepts date_from / date_to (YYYY-MM-DD, Colombo days, inclusive), matched on when the order was paid.
 * Amount per order: custom_fields.payment_identified.amount (confirmed payment),
 * falling back to the sum of custom_fields.items[].price (selected package) when
 * no payment record was captured. Only orders in a "paid" status are counted.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function incomeSummary(req, res) {
  const clientId = resolveClientId(req);
  if (!clientId) return res.status(400).json({ error: 'client_id required' });
  if (!await db.hasAddon(clientId, 'income_summary')) {
    return res.status(403).json({ error: 'income_summary addon not enabled' });
  }
  // An operator sees only what they closed. The owner sees the split.
  const uid = req.user?.uid ?? null;
  if (uid && !hasPermission(req.user, 'finance.income')) {
    if (!hasPermission(req.user, 'payroll.own')) {
      return res.status(403).json({ error: 'You do not have permission to see income figures' });
    }
  }

  // The month a sale belongs to is the month it was in Sri Lanka. Colombo is
  // UTC+5:30, so a payment before 05:30 on the first falls in the previous
  // month in UTC, which on a tiered commission changes what it pays.
  // Income belongs to the day the money was confirmed (credited_at is stamped
  // the first time an order reads as paid), not the day the order was opened.
  // Older paid orders have no credited_at, so they fall back to created_at.
  const PAID_AT = `COALESCE(o.credited_at, o.created_at)`;
  const MONTH = `date_trunc('month', ${PAID_AT} AT TIME ZONE '${TZ}')
                   = date_trunc('month', (NOW() AT TIME ZONE '${TZ}'))`;

  // An explicit date range (Colombo calendar days, inclusive) replaces the
  // current-month default. The dates are validated to YYYY-MM-DD before they
  // are placed in the SQL, so nothing user-controlled reaches it unchecked.
  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const from = isDay(req.query.date_from) ? req.query.date_from : null;
  const to   = isDay(req.query.date_to)   ? req.query.date_to   : null;
  const PERIOD = (from || to)
    ? [from && `(${PAID_AT} AT TIME ZONE '${TZ}')::date >= DATE '${from}'`,
       to   && `(${PAID_AT} AT TIME ZONE '${TZ}')::date <= DATE '${to}'`].filter(Boolean).join(' AND ')
    : MONTH;

  try {
    if (uid && !hasPermission(req.user, 'finance.income')) {
      const own = await db.pgQuery(
        `SELECT COUNT(*) AS order_count,
                COALESCE(SUM(
           ${VALUE_SQL}
                ), 0) AS total
           FROM orders o
          WHERE o.client_id = $1 AND o.status = ANY($2)
            AND o.credited_to = $3 AND ${PERIOD}`,
        [clientId, PAID_STATUSES, uid]
      );
      return res.json({
        scope: 'own',
        total: parseFloat(own.rows[0].total) || 0,
        order_count: parseInt(own.rows[0].order_count, 10) || 0,
        month: colomboMonth(),
        date_from: from, date_to: to,
      });
    }

    // Narrowing to one operator answers a different question: what these sales
    // brought in, and what is owed on them. The scheme prices each sale by its
    // own frozen sequence number, so the figure does not depend on which
    // filter happened to be applied when it was asked for.
    const pick = req.query.operator || '';
    if (pick) {
      const isBot = pick === 'bot';
      const sales = await db.pgQuery(
        `SELECT o.credit_seq, (
                  ${VALUE_SQL}
                ) AS amount, u.display_name
           FROM orders o
           LEFT JOIN crm_users u ON u.id = o.credited_to
          WHERE o.client_id = $1 AND o.status = ANY($2) AND ${PERIOD}
            AND ${isBot ? 'o.credited_to IS NULL' : 'o.credited_to = $3'}`,
        isBot ? [clientId, PAID_STATUSES] : [clientId, PAID_STATUSES, parseInt(pick, 10)]
      );
      const rowsP = sales.rows;
      const income = rowsP.reduce((a, x) => a + (parseFloat(x.amount) || 0), 0);
      const scheme = await commission.getScheme(clientId);
      // The bot earns nobody a commission, so do not imply one by reporting 0.
      const owed = isBot ? null : commission.totalFor(scheme, rowsP).total;
      return res.json({
        scope: isBot ? 'bot' : 'operator',
        operator: isBot ? null : { user_id: parseInt(pick, 10), name: rowsP[0]?.display_name || `user ${pick}` },
        month: colomboMonth(),
        date_from: from, date_to: to,
        total: income,
        order_count: rowsP.length,
        commission: owed,
        commission_configured: commission.isConfigured(scheme),
      });
    }

    // The owner's view: the bot's unattended sales, each operator's, and the sum.
    const r = await db.pgQuery(
      `SELECT o.credited_to,
              u.display_name,
              COUNT(*)::int AS order_count,
              COALESCE(SUM(
           ${VALUE_SQL}
              ), 0) AS total
         FROM orders o
         LEFT JOIN crm_users u ON u.id = o.credited_to
        WHERE o.client_id = $1 AND o.status = ANY($2) AND ${PERIOD}
        GROUP BY o.credited_to, u.display_name
        ORDER BY total DESC`,
      [clientId, PAID_STATUSES]
    );

    const num = (v) => parseFloat(v) || 0;
    const houseRow = r.rows.find((x) => x.credited_to === null);
    const operators = r.rows
      .filter((x) => x.credited_to !== null)
      .map((x) => ({
        user_id: x.credited_to,
        name: x.display_name || `user ${x.credited_to}`,
        total: num(x.total),
        order_count: x.order_count,
      }));

    // What each of them is owed on this month's sales so far.
    const scheme = await commission.getScheme(clientId);
    if (commission.isConfigured(scheme)) {
      for (const o of operators) {
        const seqs = await db.pgQuery(
          `SELECT o.credit_seq, (
              ${VALUE_SQL}
            ) AS amount
             FROM orders o
            WHERE o.client_id=$1 AND o.status = ANY($2) AND o.credited_to=$3 AND ${PERIOD}`,
          [clientId, PAID_STATUSES, o.user_id]);
        o.commission = commission.totalFor(scheme, seqs.rows).total;
      }
    }

    res.json({
      scope: 'all',
      month: colomboMonth(),
        date_from: from, date_to: to,
      bot: { total: num(houseRow?.total), order_count: houseRow?.order_count || 0 },
      operators,
      operator_total: operators.reduce((a, o) => a + o.total, 0),
      commission_total: operators.reduce((a, o) => a + (o.commission || 0), 0),
      commission_configured: commission.isConfigured(scheme),
      total: r.rows.reduce((a, x) => a + num(x.total), 0),
      order_count: r.rows.reduce((a, x) => a + x.order_count, 0),
    });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}

/**
 * The current month in Colombo, as YYYY-MM.
 *
 * @returns {string}
 */
function colomboMonth() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit' })
    .format(new Date()).slice(0, 7);
}

/**
 * GET /api/orders/by-ad — what each ad actually produced.
 *
 * People, orders, paid orders and revenue, grouped by the ad that first brought
 * the customer in. First touch rather than last, because the question is which
 * ad produces customers, and a person who clicks a second ad on the way to
 * paying was already yours.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function ordersByAd(req, res) {
  const clientId = resolveClientId(req);
  if (!clientId) return res.status(400).json({ error: 'client_id required' });
  const from = req.query.date_from || null;
  const to   = req.query.date_to   || null;
  try {
    const r = await db.pgQuery(
      `SELECT cu.first_ad_id AS ad_id,
              MAX(cu.first_ad_headline) AS headline,
              MAX(d.name) AS ad_name,
              MAX(d.amount_spent) AS amount_spent,
              MAX(d.effective_status) AS effective_status,
              COUNT(DISTINCT cu.phone_number)::int AS people,
              COUNT(DISTINCT o.order_id)::int      AS orders,
              COUNT(DISTINCT o.order_id) FILTER (WHERE o.status = ANY($2))::int AS paid,
              COALESCE(SUM(
                CASE WHEN o.status = ANY($2) THEN (
                  ${VALUE_SQL}) ELSE 0 END
              ), 0) AS revenue
         FROM customers cu
         LEFT JOIN orders o
           ON o.phone_number = cu.phone_number AND o.client_id = cu.client_id
         LEFT JOIN ad_details d ON d.ad_id = cu.first_ad_id
         WHERE cu.client_id = $1
           AND ($3::date IS NULL OR cu.first_ad_at >= $3::date)
           AND ($4::date IS NULL OR cu.first_ad_at < ($4::date + INTERVAL '1 day'))
         GROUP BY cu.first_ad_id
         ORDER BY revenue DESC NULLS LAST`,
      [clientId, PAID_STATUSES, from, to]);

    const rows = r.rows.map(x => ({
      ad_id: x.ad_id,
      ad_name: x.ad_name,
      headline: x.headline,
      amount_spent: x.amount_spent,
      effective_status: x.effective_status,
      people: x.people,
      orders: x.orders,
      paid: x.paid,
      revenue: parseFloat(x.revenue) || 0,
      // The number the question is really about.
      cost_per_sale_inputs: { people: x.people, paid: x.paid },
    }));
    res.json({
      ads: rows.filter(x => x.ad_id),
      // Everyone who did not arrive through an ad we recorded: organic, or
      // from before this was captured at all.
      unattributed: rows.find(x => !x.ad_id) || null,
    });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}

/**
 * GET /api/orders/ad-scorecard?days=14|30 — what each ad earned for what it cost.
 *
 * One row per ad: Meta's spend for the period, the number of sales at each
 * price, total revenue, and revenue per unit of spend.
 *
 * Customers are counted when their first ad click fell in the period, and
 * every paid order they have made since counts for that ad, the first one and
 * any later ones alike. A customer who came from the ritual reel, bought a
 * Rs 990 tarot and then a Rs 5,000 ritual is one customer and two sales on the
 * ritual reel. This is why the CRM beats Meta's own report: no 7-day window,
 * and the upsell is counted.
 *
 * Spend is read live from Meta for the same days. If Meta cannot be reached
 * the sales side is still returned, with the reason in spend_error.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
/**
 * GET /api/orders/price-options: the prices orders were taken at, for the
 * price filter. The most common 30, cheapest first, with how many orders each.
 * Orders with no price recorded come back as price 0. On any error the list is
 * empty and the page simply shows no price filter.
 */
async function priceOptions(req, res) {
  const clientId = resolveClientId(req);
  try {
    const params = [];
    let where = '';
    if (clientId) { params.push(clientId); where = 'WHERE o.client_id = $1'; }
    const r = await db.pgQuery(
      `SELECT ROUND(${VALUE_SQL})::bigint AS price, COUNT(*)::int AS count
         FROM orders o ${where}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 30`, params);
    const prices = r.rows.map(x => ({ price: Number(x.price), count: x.count })).sort((a, b) => a.price - b.price);
    res.json({ prices });
  } catch (e) {
    console.error('[ORDERS] price options failed:', e.message);
    res.json({ prices: [] });
  }
}

async function adScorecard(req, res) {
  const clientId = resolveClientId(req);
  if (!clientId) return res.status(400).json({ error: 'client_id required' });
  const days = [7, 14, 30, 60, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  // The period in Sri Lanka time, today included.
  const ymd = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const today = ymd(new Date());
  const shift = (d, n) => ymd(new Date(new Date(`${d}T12:00:00Z`).getTime() + n * 864e5));
  let since = shift(today, -(days - 1));
  let until = today;
  // Calendar periods: this month so far, last week (Monday to Sunday), last month.
  const period = ['this_month', 'last_week', 'last_month'].includes(req.query.period) ? req.query.period : null;
  if (period === 'this_month') {
    since = `${today.slice(0, 8)}01`;
  } else if (period === 'last_month') {
    until = shift(`${today.slice(0, 8)}01`, -1);
    since = `${until.slice(0, 8)}01`;
  } else if (period === 'last_week') {
    const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
    since = shift(today, -dow - 7);
    until = shift(since, 6);
  }

  try {
    const cohort = `cu.client_id = $1 AND cu.first_ad_id IS NOT NULL
      AND (cu.first_ad_at AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date`;
    const [people, sales, names, catalog] = await Promise.all([
      db.pgQuery(`SELECT cu.first_ad_id AS ad_id, COUNT(*)::int AS people, MAX(cu.first_ad_headline) AS headline
                    FROM customers cu WHERE ${cohort} GROUP BY cu.first_ad_id`, [clientId, since, until]),
      db.pgQuery(`SELECT cu.first_ad_id AS ad_id, cu.phone_number, (${VALUE_SQL}) AS value
                    FROM customers cu
                    JOIN orders o ON o.phone_number = cu.phone_number AND o.client_id = cu.client_id
                   WHERE ${cohort} AND o.status = ANY($4)`, [clientId, since, until, PAID_STATUSES]),
      db.pgQuery('SELECT ad_id, name, effective_status FROM ad_details WHERE client_id = $1', [clientId]),
      db.pgQuery(`SELECT DISTINCT ROUND(price)::int AS price FROM client_products
                   WHERE client_id = $1 AND active AND price > 0`, [clientId]).catch(() => ({ rows: [] })),
    ]);

    const nameOf = new Map(names.rows.map(r => [r.ad_id, r]));
    const ads = new Map();
    const row = (id) => {
      if (!ads.has(id)) {
        ads.set(id, { ad_id: id, ad_name: nameOf.get(id)?.name || null, headline: null,
          status: nameOf.get(id)?.effective_status || null, spend: null, people: 0,
          buyers: new Set(), sales: 0, revenue: 0, values: new Map() });
      }
      return ads.get(id);
    };
    for (const p of people.rows) Object.assign(row(p.ad_id), { people: p.people, headline: p.headline });

    // A Rs 0 order is the free part of a pack, not a sale of its own.
    const valueCount = new Map();
    for (const s of sales.rows) {
      const v = Math.round(parseFloat(s.value) || 0);
      if (v <= 0) continue;
      const r = row(s.ad_id);
      r.buyers.add(s.phone_number);
      r.sales += 1;
      r.revenue += v;
      r.values.set(v, (r.values.get(v) || 0) + 1);
      valueCount.set(v, (valueCount.get(v) || 0) + 1);
    }

    let currency = null;
    let spendError = null;
    try {
      const meta = await fetchAdSpend(clientId, since, until);
      currency = meta.currency;
      for (const m of meta.spend) {
        if (m.spend <= 0 && !ads.has(m.ad_id)) continue;
        const r = row(m.ad_id);
        r.spend = (r.spend || 0) + m.spend;
        if (!r.ad_name) r.ad_name = m.ad_name;
      }
    } catch (e) {
      spendError = e.message;
    }

    // Columns, cheapest first. Every package in the product catalog gets one,
    // even with no sales in the period, so a package that is not selling shows
    // as a row of zeros instead of disappearing. Then the other prices sales
    // were actually made at (a discount, a custom deal), most common first, up
    // to MAX_COLUMNS. Anything left over is counted under "other". A big shop
    // catalog would make the table unreadable, so past MAX_COLUMNS prices the
    // catalog is ignored and the columns come from sales alone.
    const MAX_COLUMNS = 8;
    const catalogPrices = catalog.rows.map(r => r.price).filter(p => p > 0);
    const fixed = catalogPrices.length <= MAX_COLUMNS ? catalogPrices : [];
    const extra = [...valueCount.entries()].filter(([v]) => !fixed.includes(v))
      .sort((a, b) => b[1] - a[1]).slice(0, Math.max(0, MAX_COLUMNS - fixed.length)).map(([v]) => v);
    const pricePoints = [...fixed, ...extra].sort((a, b) => a - b);
    const list = [...ads.values()].map(r => {
      const byPrice = Object.fromEntries(pricePoints.map(p => [p, r.values.get(p) || 0]));
      const inColumns = Object.values(byPrice).reduce((a, b) => a + b, 0);
      return {
        ad_id: r.ad_id, ad_name: r.ad_name, headline: r.headline, status: r.status,
        spend: r.spend, people: r.people, buyers: r.buyers.size, sales: r.sales,
        repeat_sales: r.sales - r.buyers.size,
        by_price: byPrice, other_sales: r.sales - inColumns, revenue: r.revenue,
        revenue_per_spend: r.spend > 0 ? r.revenue / r.spend : null,
      };
    }).sort((a, b) => (b.revenue - a.revenue) || ((b.spend || 0) - (a.spend || 0)));

    const sum = (k) => list.reduce((a, r) => a + (r[k] || 0), 0);
    const totalSpend = spendError ? null : sum('spend');
    res.json({
      days, period, since, until, currency, spend_error: spendError, price_points: pricePoints,
      ads: list,
      totals: {
        spend: totalSpend, people: sum('people'), buyers: sum('buyers'), sales: sum('sales'),
        repeat_sales: sum('repeat_sales'), other_sales: sum('other_sales'), revenue: sum('revenue'),
        by_price: Object.fromEntries(pricePoints.map(p => [p, list.reduce((a, r) => a + r.by_price[p], 0)])),
        revenue_per_spend: totalSpend > 0 ? sum('revenue') / totalSpend : null,
      },
    });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}

// Web orders that still need someone to act: awaiting payment (bank slip or
// card), or paid and waiting for the report to be prepared.
const WEB_ACTION_STATUSES = ['pending-payment', 'payment_received'];

/**
 * GET /api/orders/web-count — how many website orders need attention, per
 * status. Drives the "Web" chip in the CRM header.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function webOrdersCount(req, res) {
  const clientId = resolveClientId(req);
  try {
    // Every web order, grouped by status: `any` decides whether this client
    // gets a Web Orders tab at all; `total` is what needs action now.
    const params = [];
    let where = sourceCondition('web', params);
    if (clientId) { params.push(clientId); where += ` AND client_id=$1`; }
    const r = await db.pgQuery(
      `SELECT status, COUNT(*)::int AS n FROM orders WHERE ${where} GROUP BY status`,
      params
    );
    const byStatus = Object.fromEntries(r.rows.map(row => [row.status, row.n]));
    res.json({
      any: r.rows.reduce((sum, row) => sum + row.n, 0),
      total: WEB_ACTION_STATUSES.reduce((sum, st) => sum + (byStatus[st] || 0), 0),
      awaiting_payment: byStatus['pending-payment'] || 0,
      paid: byStatus.payment_received || 0,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
}

/**
 * PATCH /api/orders/:id/status — update order status.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function updateStatus(req, res) {
  // payment_identified is deliberately absent from PAID_STATUSES: a slip has
  // been seen, not banked. It must not count as income, must not freeze a
  // credit, and is the one money-adjacent status an operator may set.
  const ALLOWED = ['pending','started','payment_identified','delivered','done','cancelled','payment_received','paid','complete'];
  const { status } = req.body;
  if (!status || !ALLOWED.includes(status))
    return res.status(400).json({ error: `Invalid status. Allowed: ${ALLOWED.join(', ')}` });
  const clientId = resolveClientId(req);
  try {
    // Saying the money arrived is the owner's call, because the owner is the one
    // checking the bank. The gate is on any status that would freeze credit, not
    // just on the word "payment_received", or an operator could jump an order
    // straight to delivered and credit themselves a sale nobody had banked.
    // Already-credited orders are exempt: marking a paid order delivered is the
    // ordinary next step and belongs to whoever is doing the work.
    if (PAID_STATUSES.includes(status) && !hasPermission(req.user, 'orders.mark_paid')) {
      const seen = await db.pgQuery(
        `SELECT credited_at FROM orders WHERE order_id=$1 AND client_id=$2`,
        [req.params.id, clientId]);
      if (!seen.rows.length) return res.status(404).json({ error: 'No such order' });
      if (!seen.rows[0].credited_at) {
        return res.status(403).json({
          error: 'Only the account owner can confirm a payment, since they are the one checking the bank.',
          permission: 'orders.mark_paid',
        });
      }
    }
    await db.pgQuery(`UPDATE orders SET status=$1 WHERE order_id=$2`, [status, req.params.id]);
    res.json({ ok: true });
    // Freeze whose sale this is, once, the first time it reads as paid.
    creditIfPaid(clientId, req.params.id, status);
    // An order that is no longer pending should not keep nagging from the
    // Follow-ups reminders list.
    if (status !== 'pending') {
      require('../services/followUpReminders').autoResolveForOrder(clientId, req.params.id).catch(() => {});
    }
    // Fire CAPI Purchase event when an admin manually marks an order as paid
    if (PAID_STATUSES.includes(status)) {
      db.pgQuery('SELECT phone_number, client_id FROM orders WHERE order_id=$1', [req.params.id])
        .then(({ rows }) => {
          if (rows.length) {
            // A paid order settles the lead question: they bought.
            db.pgQuery(
              `INSERT INTO customer_settings (phone_number, client_id, lead_status, lead_status_at)
               VALUES ($1,$2,'bought',NOW())
               ON CONFLICT (phone_number, client_id)
               DO UPDATE SET lead_status='bought', lead_status_at=NOW(), next_call_at=NULL`,
              [rows[0].phone_number, rows[0].client_id]).catch(() => {});
            const { fireCAPIEvent } = require('../services/metaConversions');
            fireCAPIEvent(rows[0].client_id, 'Purchase', rows[0].phone_number, { order_id: req.params.id }).catch(() => {});
          }
        }).catch(() => {});
    }
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}

/**
 * PATCH /api/orders/:id/fields — replace custom_fields JSON on an order.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function updateFields(req, res) {
  const { custom_fields } = req.body;
  if (!custom_fields || typeof custom_fields !== 'object')
    return res.status(400).json({ error: 'custom_fields object required' });
  try {
    await db.updateOrderCustomFields(req.params.id, custom_fields);
    res.json({ ok: true });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}

/**
 * PATCH /api/orders/:id/notes — update internal notes on an order.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function updateNotes(req, res) {
  const { notes } = req.body;
  try {
    await db.pgQuery(`UPDATE orders SET notes=$1 WHERE order_id=$2`, [notes ?? null, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}

async function createOrder(req, res) {
  const clientId = resolveClientId(req);
  const { phone_number, custom_fields, notes } = req.body;
  if (!phone_number) return res.status(400).json({ error: 'phone_number required' });
  if (!custom_fields || typeof custom_fields !== 'object') return res.status(400).json({ error: 'custom_fields object required' });
  try {
    const client = clientId ? await clientRouter.getClientById(clientId) : null;
    const orderId = await generateOrderId(client);
    // Ensure customer row exists (FK constraint on orders.phone_number)
    await db.pgQuery(
      `INSERT INTO customers (phone_number, client_id) VALUES ($1, $2) ON CONFLICT (phone_number) DO NOTHING`,
      [phone_number, clientId || null]
    );
    // Update customer name if provided
    // "N/A" is the AI order-fill's placeholder for "no name found": never let it
    // overwrite a real contact name.
    if (custom_fields.customer_name && String(custom_fields.customer_name).trim() !== 'N/A') {
      await db.pgQuery(
        `UPDATE customers SET name=$1 WHERE phone_number=$2`,
        [custom_fields.customer_name, phone_number]
      );
    }
    await db.insertOrder(orderId, phone_number, clientId || null, custom_fields);
    if (notes) {
      await db.pgQuery(`UPDATE orders SET notes=$1 WHERE order_id=$2`, [notes, orderId]);
    }
    // A manually-created order is still a lead — fire it to Meta the same as the
    // bot's place_order does, so an order typed in by an operator (often for an
    // ad customer whose chat the bot never handled) is not invisible to Ads.
    if (clientId) {
      require('../services/metaConversions')
        .fireCAPIEvent(clientId, 'Lead', phone_number, { order_id: orderId })
        .catch(() => {});
    }
    // The bot writes a summary when it places an order; an order typed in by
    // hand had none. Written in the background so creating the order is not
    // held up by a model call, and it shows on the order a few seconds later.
    require('../services/orderSummary')
      .generateOrderSummary(clientId || null, phone_number, orderId, { customFields: custom_fields, notes })
      .catch(() => {});
    res.json({ ok: true, order_id: orderId });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
}


/**
 * DELETE /api/orders/:id — remove an order permanently.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function deleteOrder(req, res) {
  const clientId = resolveClientId(req);
  try {
    // Scoped here as well as by orderScope: one guard failing should not be
    // enough to delete another tenant's order.
    const r = clientId
      ? await db.pgQuery('DELETE FROM orders WHERE order_id=$1 AND client_id=$2', [req.params.id, clientId])
      : await db.pgQuery('DELETE FROM orders WHERE order_id=$1', [req.params.id]);
    if (r.rowCount === 0) return res.status(404).json({ error: 'Order not found' });
    console.log(`[ORDER] Deleted ${req.params.id} (client=${clientId || 'superadmin'})`);
    res.json({ ok: true });
  } catch (e) {
    console.error('[ORDER] delete failed:', e.message);
    res.status(500).json({ error: e.message });
  }
}

/**
 * POST /api/orders/:id/remarks — append a remark.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function addRemark(req, res) {
  const clientId = resolveClientId(req);
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text required' });
  if (text.length > 2000) return res.status(400).json({ error: 'Remark is too long (2000 characters max)' });

  const entry = JSON.stringify([{ text, ts: new Date().toISOString(), by: req.user?.username || null }]);
  try {
    const r = clientId
      ? await db.pgQuery(
          `UPDATE orders SET remarks = COALESCE(remarks, '[]'::jsonb) || $1::jsonb
            WHERE order_id=$2 AND client_id=$3 RETURNING remarks`,
          [entry, req.params.id, clientId])
      : await db.pgQuery(
          `UPDATE orders SET remarks = COALESCE(remarks, '[]'::jsonb) || $1::jsonb
            WHERE order_id=$2 RETURNING remarks`,
          [entry, req.params.id]);
    if (r.rowCount === 0) return res.status(404).json({ error: 'Order not found' });
    res.json({ ok: true, remarks: r.rows[0].remarks });
  } catch (e) {
    console.error('[ORDER] addRemark failed:', e.message);
    res.status(500).json({ error: e.message });
  }
}

/**
 * DELETE /api/orders/:id/remarks/:index — remove one remark by position.
 *
 * Read then write rather than a jsonb path delete, so an index that no longer
 * exists is reported instead of silently removing nothing.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function deleteRemark(req, res) {
  const clientId = resolveClientId(req);
  const idx = parseInt(req.params.index, 10);
  if (!Number.isInteger(idx) || idx < 0) return res.status(400).json({ error: 'invalid index' });
  try {
    const sel = clientId
      ? await db.pgQuery('SELECT remarks FROM orders WHERE order_id=$1 AND client_id=$2', [req.params.id, clientId])
      : await db.pgQuery('SELECT remarks FROM orders WHERE order_id=$1', [req.params.id]);
    if (sel.rowCount === 0) return res.status(404).json({ error: 'Order not found' });

    let remarks = sel.rows[0].remarks || [];
    if (typeof remarks === 'string') { try { remarks = JSON.parse(remarks); } catch { remarks = []; } }
    if (idx >= remarks.length) return res.status(400).json({ error: 'That remark is already gone' });

    remarks.splice(idx, 1);
    const upd = clientId
      ? await db.pgQuery('UPDATE orders SET remarks=$1 WHERE order_id=$2 AND client_id=$3', [JSON.stringify(remarks), req.params.id, clientId])
      : await db.pgQuery('UPDATE orders SET remarks=$1 WHERE order_id=$2', [JSON.stringify(remarks), req.params.id]);
    if (upd.rowCount === 0) return res.status(404).json({ error: 'Order not found' });
    res.json({ ok: true, remarks });
  } catch (e) {
    console.error('[ORDER] deleteRemark failed:', e.message);
    res.status(500).json({ error: e.message });
  }
}

module.exports = {
  webOrdersCount,
  adScorecard, priceOptions,
  ordersByAd, listOrders, exportOrders, incomeSummary, updateStatus, updateFields, updateNotes, createOrder, deleteOrder, addRemark, deleteRemark };
