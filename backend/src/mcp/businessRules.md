# How this business measures money (read this before answering any income, sales or profit question)

Currency is Sri Lankan rupees (LKR) unless a column says otherwise. All dates are Sri Lanka time (Asia/Colombo, UTC+5:30), never UTC.

## The business
A WhatsApp sales CRM. A bot and human operators sell digital services (horoscope readings, tarot, match making, marriage reports) over WhatsApp. One database serves several separate clients (table `clients`):
- `pj` PURANA JOTHIRWEDAYA: the main business. Questions like "my profit" or "my income" mean `pj` unless told otherwise.
- `aj` Divine Whispers by AJ: a different, unrelated business that only uses the CRM for report generation. Never add it into pj figures.
- `pahantharu`, `nova`, `royal_note`: other clients. Always filter by `client_id`.
A few old imported orders carry a `[SYNC]` marker (they came from a separate system); do not trust them as pj sales.

## Revenue (this is what the CRM "Income" number on the Orders page shows)
Use the `income` tool. Do NOT sum columns yourself. The rules it applies:
1. Only orders in a paid status count: `payment_received`, `paid`, `delivered`, `done`, `complete`. Not `pending`, `started`, `pending-payment` or `cancelled`. `pending` orders are the unpaid pipeline, not income.
2. An order belongs to the day money was confirmed: `credited_at`, falling back to `created_at` for old orders, converted to Colombo time. An order created on 28 Nov but paid on 5 Dec is December income.
3. Value of one order = `custom_fields->>'price'` if present (free text, first number in it, commas and spaces removed), else the payment slip amount `custom_fields->'payment_identified'->>'amount'`, else the sum of `custom_fields->'items'[].price`, else 0.
4. Price is free text, for example "1000.00" or "Rs 1,500". Never strip all non-digits (that turns "1000.00" into 100000). Always use the first number.

Special cases that look odd but are correct:
- A tarot pack (for example Rs 1,490 for three readings) is split into one order per reading. The parent order keeps the full price and the sibling orders are priced Rs 0 (`custom_fields.tarot_pack` links them). Income is therefore counted once. Do not "fix" the zero-priced siblings.
- Some paid orders legitimately have value 0 (free or comped orders).
- `custom_fields.needs` is a single free-text string, not a list.

## Who gets credit
`orders.credited_to` is the operator (`crm_users.id`) who closed the sale; NULL means the bot closed it alone ("house sale"). `credit_seq` is the sale's number in that operator's month. Credit is frozen when an order first reads as paid.

## Costs that exist in the database
- AI report generation: `orders.gen_cost_usd` (USD, Gemini tokens only), with the per-run breakdown in `orders.gen_runs`. It accumulates when a report is regenerated. The astrology data API is free, so it is not costed. Some paths are not metered (teaser reading, horoscope Q and A, aura analysis, deep match analysis), and a generation killed by a redeploy records nothing, so this is a floor, not an exact figure.
- AI chat replies: `messages.cost_usd` (USD) where recorded.
- There is no fixed exchange rate. Convert USD costs to LKR with the rate from the `ad_spend` tool (see below). Never use a rate from memory.

## Ad spend and the exchange rate (use the `ad_spend` tool)
Ad spend is read live from Meta by the `ad_spend` tool, for the same date range as the income. The ad account bills in USD, so the tool also returns:
- `implied_lkr_per_usd`: the rate Meta itself applied, derived (not fixed) from days where Meta counted exactly as many purchases as the CRM sent it. The CRM sends each paid order to Meta in LKR and Meta records it in USD, so LKR sent divided by USD recorded is the rate. It is the median across matching days, and `rate_days_used` says how many days backed it.
- `spend_total_lkr`: the spend converted with that rate.
Use that same rate to convert AI generation cost (`gen_cost_usd`) to LKR. If the tool says there are too few matching days, widen the range; never guess a rate. Say which rate you used in the answer.
Note: the Meta Ads connector in the Claude app reports the same USD spend, but only `ad_spend` gives the rate and the LKR figure.

## Costs that are NOT in the database
- Operator pay: operators are moving to incentive pay (commission on sales they close). The formula has NOT been given. Never invent a rate or compute a commission.
- Salaries, rent, tools, payment fees and any other expenses: not recorded anywhere. The owner states these in the chat each time; use exactly what they say, and label it as owner-supplied.

## Profit
There is no profit figure or formula stored in the system. Build it in the answer:
1. Revenue: the `income` tool for the exact period and client.
2. Ad spend in LKR: the `ad_spend` tool for the same period and client.
3. AI cost: sum of `orders.gen_cost_usd` for the same orders or period, converted with the rate from `ad_spend`.
4. Other costs: whatever the owner told you in this chat.
5. Profit = revenue minus all of the above. If the owner has not given other costs yet, say "profit before other costs" and ask for them rather than assuming zero.
Show each line (revenue, ad spend, AI cost, other costs, profit), the period, the client and the rate used.

## Habits for good answers
- State the client, the date range and the rule used (paid date, paid statuses) next to every total.
- If your number differs from the CRM Orders page, say so and explain the difference rather than presenting two totals.
- Always aggregate or LIMIT; never dump customer names, phone numbers or chat text unless the owner asks for them.
