/**
 * @module controllers/webhook.controller
 * @description Handlers for the WhatsApp webhook routes
 * (GET verification, POST message processing).
 */

'use strict';

const crypto = require('crypto');
const axios  = require('axios');
const fs     = require('fs');
const path   = require('path');
const db     = require('../db');
const clientRouter = require('../services/clientRouter');
const { buildChatSession, handleMessage } = require('../services/gemini');
const { sendWhatsAppMessage, sendWhatsAppImage, sendWhatsAppAudio, sendBotReply, sendWhatsAppInteractiveList, sendWhatsAppReplyButtons, waToken, waPhoneId, markMessageRead } = require('../services/whatsapp');
const { chatSessions } = require('../workers/sessionManager');
const { UPLOADS_DIR, PUBLIC_URL } = require('../config/env');
const { analyzePaymentDocument, buildAnalysisNote } = require('../services/imageAnalysis');
const { extractFromBuffer } = require('../services/mediaExtractor');
const { getGeminiKey } = require('../services/clientKeys');
const { genTraceId, makeLogger } = require('../utils/logger');

/**
 * GET /webhook — Meta webhook verification challenge.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {void}
 */
function verifyMetaSignature(req) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) {
    console.warn('[WEBHOOK-SIG] META_APP_SECRET not set — skipping signature verification');
    return true;
  }
  const sig = req.headers['x-hub-signature-256'];
  if (!sig) {
    console.warn('[WEBHOOK-SIG] Missing X-Hub-Signature-256 header — rejecting request');
    return false;
  }
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  try {
    const valid = crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    console.log(`[WEBHOOK-SIG] Signature check: ${valid ? 'PASSED' : 'FAILED'}`);
    return valid;
  } catch {
    console.warn('[WEBHOOK-SIG] Signature comparison error — rejecting request');
    return false;
  }
}

function verifyWebhook(req, res) {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  console.log(`[WEBHOOK-GET] mode=${mode} token_match=${token === process.env.WEBHOOK_VERIFY_TOKEN}`);
  if (mode === 'subscribe' && token === process.env.WEBHOOK_VERIFY_TOKEN) {
    console.log(`[WEBHOOK-GET] Verified successfully`);
    return res.status(200).send(challenge);
  }
  console.warn(`[WEBHOOK-GET] Verification FAILED — token mismatch or wrong mode`);
  res.sendStatus(403);
}

/**
 * Keep the ad a message arrived through, if it arrived through one.
 *
 * WhatsApp attaches this to the first message after a click-to-WhatsApp ad and
 * never sends it again, so it is recorded before anything that could fail or
 * return early. Every click is kept; the first one is also stamped on the
 * customer, because that is what a sale gets attributed to.
 *
 * @param {string} clientId
 * @param {string} phone
 * @param {Object|undefined} referral - the webhook's referral object
 * @returns {Promise<void>}
 */
/**
 * Copy an ad's picture into uploads, and return the path to serve it from.
 *
 * Meta's own url is signed and carries an expiry, so it is useless to a chat
 * someone opens next month. Best effort: a failure costs the card its picture
 * and nothing else.
 *
 * @param {string} url
 * @returns {Promise<string|null>}
 */
async function cacheAdThumb(url) {
  if (!url) return null;
  try {
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 15000, maxContentLength: 5 * 1024 * 1024 });
    const type = String(res.headers['content-type'] || '');
    if (!type.startsWith('image/')) return null;
    const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
    const name = `ad-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    await fs.promises.mkdir(UPLOADS_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(UPLOADS_DIR, name), Buffer.from(res.data));
    return `${PUBLIC_URL || ''}/uploads/${name}`;
  } catch (e) {
    console.warn('[REFERRAL] could not cache the ad image:', e.message);
    return null;
  }
}

/**
 * Read what a customer sent, and remember it, whether or not the bot replies.
 *
 * Silencing the bot should stop it talking, not stop it looking. A payment slip
 * that arrives during a takeover is still a payment slip, and the amount and
 * bank on it are what the CRM needs to move the order to payment_identified.
 * Before this, 45% of images went unread because they landed while the bot was
 * paused.
 *
 * Sends nothing. Stores the reading against the message and returns the note
 * for the caller to use if it is going to reply.
 *
 * @param {object}      client
 * @param {Buffer}      buffer
 * @param {string}      mime
 * @param {string|null} caption
 * @param {string}      wamid
 * @param {string}      from
 * @param {object}      log
 * @returns {Promise<string|null>} a note describing the image, or null
 */
async function readInboundImage(client, buffer, mime, caption, wamid, from, log) {
  if (!buffer || !client?.id || !db.IS_PG) return null;

  // The payment analyser first: it knows what a slip looks like and checks the
  // account against the one we expect.
  try {
    const on = await db.pgQuery(
      `SELECT enabled FROM client_addons WHERE client_id=$1 AND addon_id='image_analyzer' AND enabled=TRUE`,
      [client.id]
    );
    if (on.rows.length) {
      const cfg = await db.getPluginConfig(client.id, 'image_analyzer');
      const analysis = await analyzePaymentDocument(buffer, mime, cfg.api_key || await getGeminiKey(client.id), {
        account: cfg.expected_account || null,
        bank:    cfg.expected_bank    || null,
        names:   cfg.expected_names   || null,
        prompt:  cfg.extraction_prompt || null,
      });
      log.info(`[IMAGE-ANALYZER] type=${analysis.document_type} payment=${analysis.is_payment_related} amount=${analysis.amount}`);

      let pending = [];
      if (analysis.is_payment_related) {
        const orders = await db.getOrdersByPhone(from, client.id);
        pending = orders.filter(o => o.status !== 'completed' && o.status !== 'cancelled');
      }
      await db.setMessageExtraction(wamid, analysis)
        .catch(e => log.warn('[IMAGE-ANALYZER] could not store the reading:', e.message));
      return buildAnalysisNote(analysis, caption, pending, cfg.verification_prompt || '');
    }
  } catch (e) {
    log.warn('[IMAGE-ANALYZER] failed:', e.message);
  }

  // Otherwise the general extractor, which at least says what is in the picture.
  try {
    const on = await db.pgQuery(
      `SELECT enabled FROM client_addons WHERE client_id=$1 AND addon_id='media_extractor' AND enabled=TRUE`,
      [client.id]
    );
    if (!on.rows.length) return null;
    const { text: extracted } = await extractFromBuffer(buffer, mime, 'photo', null, await getGeminiKey(client.id));
    if (!extracted) return null;
    await db.setMessageExtraction(wamid, { text: extracted })
      .catch(e => log.warn('[MEDIA-EXTRACTOR] could not store the reading:', e.message));
    return caption ? `${extracted}\n[Customer also included a caption: "${caption}"]` : extracted;
  } catch (e) {
    log.warn('[MEDIA-EXTRACTOR] failed:', e.message);
    return null;
  }
}

/**
 * Fetch an inbound media file and keep it, returning the url to serve it from.
 *
 * WhatsApp hands over an id, not a file. The id buys a short-lived download url
 * and then expires, so this has to happen while the message is being handled.
 * A chat opened tomorrow cannot go back and get it.
 *
 * @param {string} mediaId
 * @param {string} from    - the customer's number, used only in the filename
 * @param {Object} client
 * @returns {Promise<string|null>} a /uploads path, or null if it could not be fetched
 */
async function keepInboundMedia(mediaId, from, client) {
  if (!mediaId) return null;
  try {
    const meta = await axios.get(
      `https://graph.facebook.com/v18.0/${mediaId}`,
      { headers: { Authorization: `Bearer ${waToken(client)}` } }
    );
    const dlUrl = meta.data?.url;
    if (!dlUrl) return null;
    const res = await axios.get(dlUrl, {
      responseType: 'arraybuffer',
      headers: { Authorization: `Bearer ${waToken(client)}` },
    });
    const mime = meta.data?.mime_type || 'application/octet-stream';
    const ext = (mime.split('/')[1] || 'bin').split(';')[0];
    const fname = `wa-${from}-${Date.now()}.${ext}`;
    fs.writeFileSync(path.join(UPLOADS_DIR, fname), res.data);
    console.log(`[MEDIA-DL] kept ${fname} (${mime})`);
    // The bytes come back too. The caller may want to read the image even
    // when the bot is silent, and fetching it twice would be wasteful.
    return { url: `/uploads/${fname}`, buffer: Buffer.from(res.data), mime };
  } catch (e) {
    console.warn('[MEDIA-DL] could not keep inbound media:', e.message);
    return null;
  }
}

async function recordReferral(clientId, phone, referral) {
  if (!referral || typeof referral !== 'object') return;
  const adId = referral.source_id || null;
  try {
    // An image ad carries image_url, a video one carries thumbnail_url.
    const thumb = await cacheAdThumb(referral.image_url || referral.thumbnail_url);
    await db.pgQuery(
      `INSERT INTO ad_referrals
         (client_id, phone_number, source_id, source_type, source_url, headline, body, media_type, ctwa_clid, raw, thumb_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)`,
      [clientId, phone, adId, referral.source_type || null, referral.source_url || null,
       referral.headline || null, referral.body || null, referral.media_type || null,
       referral.ctwa_clid || null, JSON.stringify(referral), thumb]);

    // First touch only: COALESCE leaves an existing attribution alone.
    await db.pgQuery(
      `UPDATE customers
          SET first_ad_id       = COALESCE(first_ad_id, $3),
              first_ad_headline = COALESCE(first_ad_headline, $4),
              first_ad_at       = COALESCE(first_ad_at, NOW())
        WHERE phone_number = $2 AND client_id = $1`,
      [clientId, phone, adId, referral.headline || null]);
    console.log(`[REFERRAL] ${clientId}/${phone} arrived from ad ${adId || '(no id)'}`);
  } catch (e) {
    // Never let attribution break a conversation.
    console.warn('[REFERRAL] could not record:', e.message);
  }
}

/**
 * Apply a configured ad's override, if this ad has one.
 *
 * Unconfigured ads (the overwhelming majority) do nothing here — getAdRule
 * returns null and the normal bot flow runs exactly as it would for a
 * customer who arrived with no ad at all.
 *
 * @param {object} client
 * @param {string} phone
 * @param {string|null} adId - referral.source_id
 * @param {object} log
 * @returns {Promise<{welcomeSent: string|null}>} the welcome text, if one was sent
 */
async function applyAdRule(client, phone, adId, log) {
  if (!adId) return { welcomeSent: null };
  let welcomeSent = null;
  try {
    const rule = await db.getAdRule(client.id, adId);
    if (!rule) return { welcomeSent: null };

    // A set of welcome messages for this ad, if it has one and this is a
    // brand-new customer: it replaces the single welcome below. Any failure
    // before the first message falls back to the single welcome.
    let set = null;
    try {
      set = await require('../services/adWelcomeSet').sendIfApplicable(client, phone, adId, { log });
    } catch (e) {
      log.warn('[AD-SET] could not send the welcome set, using the single welcome:', e.message);
    }
    if (set) {
      db.noteAdWelcome(client.id, phone, set.firstWamid);
      chatSessions.delete(`${client.id}:${phone}`);
      welcomeSent = set.text || '[welcome set]';
    }

    const welcome = set ? welcomeSent : (rule.welcome_message || '').trim();
    if (welcome && !set) {
      // sendBotReply splits on [[MSG_BREAK]], so a welcome can go out as several
      // bubbles. The stored row keeps the markers, same as every other bot reply.
      const wamids = await sendBotReply(phone, welcome, client);
      const wamid = wamids?.[0] || null;
      await db.insertMessage(phone, welcome, 'bot', null, client.id, null, null, wamid);
      db.linkWamids(wamid, wamids).catch(() => {});
      db.noteAdWelcome(client.id, phone, wamid);
      // A customer who already has a live session (clicking a second ad) would
      // otherwise never see this message; rebuilding reads it from the DB.
      chatSessions.delete(`${client.id}:${phone}`);
      welcomeSent = welcome;
    }

    // 'bot_stays_on': the welcome above is all this rule does — the bot keeps
    // answering normally afterward, same as an ad with no override at all.
    if (rule.off_mode === 'bot_stays_on') {
      log.info(`[AD-RULE] ad ${adId}: ${welcome ? 'sent welcome message, ' : ''}bot stays on`);
      return { welcomeSent };
    }

    // Either the welcome message just sent was the one reply this ad owes, or
    // the ad is off_immediately and owes nothing at all. Either way the chat
    // goes manual now. Only 'off_after_reply' with no welcome message leaves
    // the bot free to answer this turn — see consumeOwedReply below.
    if (welcome || rule.off_mode === 'off_immediately') {
      await require('../services/chatOwnership').pauseForManualReply(client.id, phone, null);
      log.info(`[AD-RULE] ad ${adId}: ${welcome ? 'sent welcome message, ' : ''}chat is now manual`);
    } else {
      await db.setOwedOneReply(client.id, phone);
      log.info(`[AD-RULE] ad ${adId}: bot may answer once more, then this chat goes manual`);
    }
  } catch (e) {
    // Never let an ad override break a conversation.
    log.warn('[AD-RULE] could not apply:', e.message);
  }
  return { welcomeSent };
}

/**
 * POST /webhook — process incoming WhatsApp messages (text, image, document).
 * Responds 200 immediately and handles the message asynchronously.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @returns {void}
 */
function receiveWebhook(req, res) {
  if (!verifyMetaSignature(req)) {
    console.warn('[WEBHOOK] Signature verification failed — request rejected');
    return res.sendStatus(403);
  }
  res.sendStatus(200);

  // Declare outside try so catch block can reference them for error recovery
  let from = null, client = null, userMessage = null;
  let log = makeLogger(genTraceId(), null, null);

  (async () => {
    try {
      const value = req.body?.entry?.[0]?.changes?.[0]?.value;
      console.log(`[WEBHOOK-POST] Received payload, has messages: ${!!value?.messages?.length}`);

      // Delivery receipts arrive as their own event with no messages array.
      // Record them before the early return, or a report that never reached the
      // customer is indistinguishable from one they read.
      if (value?.statuses?.length) {
        for (const st of value.statuses) {
          try {
            const e = st.errors?.[0];
            // The title alone ("Media upload error") does not say what was
            // wrong; WhatsApp puts the reason in error_data.details. Keep both.
            const details = e?.error_data?.details;
            const why = [e?.title || e?.message, details && details !== (e?.title || e?.message) ? details : null]
              .filter(Boolean).join(': ');
            const matched = await db.updateMessageStatus(st.id, st.status, {
              code: e?.code, message: why || undefined,
            });
            if (st.status === 'failed') {
              console.warn(`[WA-STATUS] FAILED to ${st.recipient_id}: ${e?.code || '?'} ${why || 'unknown'} (wamid=${st.id})`);
            } else if (matched) {
              console.log(`[WA-STATUS] ${st.status} — ${st.recipient_id}`);
            }
          } catch (err) {
            console.warn('[WA-STATUS] Failed to record status:', err.message);
          }
        }
        return;
      }

      if (!value?.messages?.length) {
        console.log(`[WEBHOOK-POST] No messages in payload (other event) — skipping`);
        return;
      }

      // ── Resolve client from incoming phone_number_id ──────────────────────
      const incomingPhoneNumberId = value.metadata?.phone_number_id;
      client = await clientRouter.getClientByPhoneNumberId(incomingPhoneNumberId)
        || clientRouter.buildLocalClient();

      // DEV OVERRIDE: set DEV_CLIENT_ID in .env to force a specific client
      if (process.env.DEV_CLIENT_ID) {
        client = (await clientRouter.getClientById(process.env.DEV_CLIENT_ID)) || client;
      }

      // Meta requires the WABA id on business_messaging conversions and will
      // not let either of our tokens read it, but it is right here on every
      // inbound message. Recorded once, per client, without anyone typing it.
      const wabaId = req.body?.entry?.[0]?.id;
      if (wabaId && client?.id && client.waba_id !== wabaId) {
        db.pgQuery('UPDATE client_configs SET waba_id=$1 WHERE client_id=$2', [wabaId, client.id])
          .then(() => clientRouter.invalidateClient?.(client.id))
          .catch(() => {});
      }

      const msg  = value.messages[0];
      // From March 31 2026, Meta may omit phone number for username-enabled users.
      // Fall back to BSUID (business-scoped user ID) from contacts array.
      from = msg.from || value.contacts?.[0]?.user_id;
      let sessionKey = `${client.id}:${from}`;

      const traceId = genTraceId();
      log = makeLogger(traceId, client.id, from);

      // A reaction is not something the customer said, it is a mark on a message
      // already in the thread, so it goes on that message the way WhatsApp shows
      // it. No new bubble, no attention flag, no jump to the top of the chat list,
      // and no bot turn. Handled before anything else so it works with the bot off.
      // Only when the reacted-to message is unknown (sent from the phone itself,
      // or before ids were kept) does it fall through and get stored as a line.
      if (msg.type === 'reaction' && msg.reaction?.message_id) {
        const placed = await db.setMessageReaction(client.id, from, msg.reaction.message_id, msg.reaction.emoji)
          .catch(e => { log.warn('[REACTION] could not record:', e.message); return false; });
        if (placed) {
          log.info(`[REACTION] ${msg.reaction.emoji || '(removed)'} on ${msg.reaction.message_id}`);
          return;
        }
        log.info(`[REACTION] target ${msg.reaction.message_id} not found, storing it as a line`);
      }

      // Before anything that can return early. The reply can be retried; the
      // referral arrives exactly once and is gone if this turn bails out.
      let adWelcome = null;
      if (msg.referral) {
        await db.upsertCustomer(from, null, client.id);
        await recordReferral(client.id, from, msg.referral);
        adWelcome = (await applyAdRule(client, from, msg.referral.source_id, log))?.welcomeSent || null;
      }

      // A chat opened from the website's WhatsApp button carries "(ref XXXXX)":
      // tie this phone to the website visit's ad source. Never blocks a reply.
      if (msg.text?.body) {
        await require('../services/webReferrals').claimFromText(client.id, from, msg.text.body)
          .catch((e) => log.warn?.(`[WEB-REF] claim failed: ${e.message}`));
      }

      // Deliberately not marking it read yet. A blue tick says somebody read
      // this, and nobody has: the bot might be switched off, in which case the
      // customer would see their message go blue and then get nothing, which
      // reads as being ignored. The receipt is sent below, once we know the bot
      // is actually going to answer, or later when an operator opens the chat.
      // Note: WhatsApp Cloud API does not support typing indicators
      await new Promise(r => setTimeout(r, 1000 + Math.random() * 1500));

      // Whether the bot may answer at all, decided before anything is
      // dispatched on message type. This used to live below the text handling,
      // so a photo or a PDF was answered whatever the switch said: the operator
      // saw their typed conversation respected while the model kept replying to
      // everything the customer sent as an attachment.
      const botMayReply = await (async () => {
        if (client.ai_enabled === false) return false;
        return db.getCustomerAiEnabled(from, client.id);
      })();

      if (!botMayReply) {
        // Store it so a person can answer in the CRM, labelled the way the
        // branch below would have labelled it.
        const label = msg.type === 'image'
          ? `[Photo:${msg.image?.id || ''}]${msg.image?.caption ? ` ${msg.image.caption}` : ''}`
          : msg.type === 'document'
            ? `[Document: ${msg.document?.filename || 'file'}]`
            : msg.type === 'audio'
              ? '[Voice message]'
              : msg.type === 'video'
                ? `[Video]${msg.video?.caption ? ` ${msg.video.caption}` : ''}`
              : (msg.text?.body || msg.interactive?.list_reply?.title
                 || msg.interactive?.button_reply?.title
                 || msg.button?.text
                 || (msg.type === 'reaction' ? `[Reaction] ${msg.reaction?.emoji || '(removed)'} on a previous message` : null)
                 || `[${msg.type}]`);
        const mediaType = msg.type === 'image' ? 'image'
          : msg.type === 'document' ? 'pdf'
          : msg.type === 'audio' ? 'audio'
          : msg.type === 'video' ? 'video' : null;

        // Keep the file as well as the label. The bot is not going to look at
        // it, but the person handling this chat certainly wants to.
        const mediaId = msg.image?.id || msg.document?.id || msg.audio?.id || msg.video?.id || null;
        const kept = mediaType ? await keepInboundMedia(mediaId, from, client) : null;

        await db.upsertCustomer(from, null, client.id);
        await db.insertMessage(from, label, 'user', null, client.id, mediaType, kept?.url || null, msg.id);

        // Read it anyway. The bot is not going to say anything, but a slip is
        // still a slip and whoever is handling this chat needs the amount and
        // the bank without opening the picture themselves.
        if (msg.type === 'image' && kept?.buffer) {
          await readInboundImage(client, kept.buffer, kept.mime, msg.image?.caption || null, msg.id, from, log)
            .catch(e => log.warn('[WEBHOOK] could not read the image while silent:', e.message));
        }
        // A PDF (a bank slip, a transaction history) gets read the same way, so
        // the operator sees the amount and bank without opening the file.
        if (msg.type === 'document' && kept?.buffer) {
          await readInboundImage(client, kept.buffer, kept.mime || 'application/pdf', msg.document?.caption || null, msg.id, from, log)
            .catch(e => log.warn('[WEBHOOK] could not read the document while silent:', e.message));
        }
        // Transcribe a voice note even while silent, so the operator reads the
        // words in the CRM instead of playing the clip.
        if (msg.type === 'audio' && kept?.buffer) {
          try {
            const { text } = await extractFromBuffer(kept.buffer, kept.mime || 'audio/ogg', 'voice', null, await getGeminiKey(client.id));
            if (text && text.trim()) {
              await db.setMessageExtraction(msg.id, { text: text.trim() })
                .catch(e => log.warn('[VOICE] could not store transcription while silent:', e.message));
            }
          } catch (e) {
            log.warn('[VOICE] transcription failed while silent:', e.message);
          }
        }

        // Global switch off: the welcome still goes out, and only the welcome.
        // An ad's own welcome was already sent above (applyAdRule runs first).
        // A chat with no ad gets the no-ad welcome block (or the plain first
        // welcome) on its first message, the same text the bot would have sent.
        if (client.ai_enabled === false && !adWelcome) {
          try {
            const { rows: prior } = await db.pgQuery(
              `SELECT 1 FROM messages WHERE phone_number=$1 AND client_id=$2 AND sender_type <> 'user' LIMIT 1`,
              [from, client.id]);
            const orders = prior.length ? [] : await db.getOrdersByPhone(from, client.id);
            if (!prior.length && !orders.length) {
              const { strategy } = await db.resolveStrategy(from, client.id, client);
              const blockName = String(client[`first_message_block_${strategy.toLowerCase()}`] || '').trim().replace(/[^a-z0-9_-]/gi, '');
              let welcomeText = '';
              if (blockName) {
                const resolved = await require('../services/quickReplyBlocks').resolveBlocks(client.id, `[[QR:${blockName}]]`, strategy);
                if (resolved.used.length) welcomeText = resolved.text;
              }
              if (!welcomeText) welcomeText = (client.first_welcome_message || '').trim();
              if (welcomeText) {
                const wamids = await sendBotReply(from, welcomeText, client);
                await db.insertMessage(from, welcomeText, 'bot', null, client.id, null, null, wamids?.[0] || null);
                db.linkWamids(wamids?.[0], wamids).catch(() => {});
                markMessageRead(msg.id, client).catch(() => {});
                log.info('[WEBHOOK] bot off - sent the welcome only');
                return;
              }
            }
          } catch (e) {
            log.warn('[WEBHOOK] bot off - could not send the welcome:', e.message);
          }
        }

        // An away message is opt-in and only for the global switch: a chat an
        // operator has taken over is being handled by a person, and telling
        // that customer nobody is available would be false.
        const away = client.ai_enabled === false ? (client.away_message || '').trim() : '';
        if (away) {
          const recent = await db.pgQuery(
            `SELECT 1 FROM messages
              WHERE client_id=$1 AND phone_number=$2 AND sender_type='bot'
                AND message_text=$3 AND created_at > NOW() - INTERVAL '6 hours'
              LIMIT 1`, [client.id, from, away]);
          if (!recent.rows.length) {
            await sendWhatsAppMessage(from, away, client);
            await db.insertMessage(from, away, 'bot', null, client.id);
            log.info(`[WEBHOOK] bot off - away message sent`);
            return;
          }
        }
        log.info(`[WEBHOOK] bot off for ${msg.type} - stored, nothing sent`);
        return;
      }

      // This message came from an ad whose welcome message was just sent. The
      // welcome IS the reply: it greets and asks what they need. Letting the
      // bot answer as well sent a second greeting, a menu or a package block
      // whatever it was told, so it is decided here and not in the prompt.
      // Their message stays in the history, so the bot answers it together
      // with their reply to the welcome.
      if (adWelcome) {
        const text = msg.text?.body || msg.interactive?.button_reply?.title
          || msg.interactive?.list_reply?.title || msg.button?.text || `[${msg.type}]`;
        await db.insertMessage(from, text, 'user', null, client.id, null, null, msg.id);
        // The welcome answered it, so the blue tick is honest.
        markMessageRead(msg.id, client).catch(() => {});
        log.info('[AD-RULE] ad welcome was the reply to this message - bot waits for the next one');
        return;
      }

      // The bot is going to read it, so the tick is honest.
      markMessageRead(msg.id, client).catch(() => {});

      log.info(`[WEBHOOK] type=${msg.type}`);

      // ── Image messages ──────────────────────────────────────────────────────
      if (msg.type === 'image') {
        const caption = msg.image?.caption?.trim() || '';
        log.info(`[WEBHOOK] Image received | caption="${caption}"`);

        await db.upsertCustomer(from, null, client?.id);
        if (chatSessions.has(sessionKey)) {
          const dbMsgs = await db.getMessagesByPhone(from, client?.id);
          if (dbMsgs.length === 0) chatSessions.delete(sessionKey);
        }
        if (!chatSessions.has(sessionKey)) {
          chatSessions.set(sessionKey, { chat: await buildChatSession(from, client), phoneNumber: from });
        }
        const imgSession = chatSessions.get(sessionKey);
        imgSession.lastUsed = Date.now();

        const mediaId = msg.image?.id || '';
        const userLabel = `[Photo:${mediaId}]${caption ? ` ${caption}` : ''}`;

        let customerMediaUrl = null;
        let imgBuffer = null;
        let imgMimeType = 'image/jpeg';
        if (mediaId) {
          try {
            const metaRes = await axios.get(
              `https://graph.facebook.com/v18.0/${mediaId}`,
              { headers: { Authorization: `Bearer ${waToken(client)}` } }
            );
            const dlUrl = metaRes.data?.url;
            if (dlUrl) {
              const imgRes = await axios.get(dlUrl, {
                responseType: 'arraybuffer',
                headers: { Authorization: `Bearer ${waToken(client)}` }
              });
              imgMimeType = metaRes.data?.mime_type || 'image/jpeg';
              const ext = imgMimeType.split('/')[1]?.split(';')[0] || 'jpg';
              const fname = `wa-${from}-${Date.now()}.${ext}`;
              fs.writeFileSync(path.join(UPLOADS_DIR, fname), imgRes.data);
              customerMediaUrl = `/uploads/${fname}`;
              imgBuffer = Buffer.from(imgRes.data);
              console.log(`[MEDIA-DL] Customer image saved: ${fname}`);
            }
          } catch (e) {
            console.warn('[MEDIA-DL] Failed to download customer image:', e.message);
          }
        }

        await db.insertMessage(from, userLabel, 'user', null, client?.id ?? null, 'image', customerMediaUrl, msg.id);

        // ── Image Analyzer addon ────────────────────────────────────────────
        let imageNote = null;
        if (imgBuffer) {
          try {
            const analyzerCheck = await db.pgQuery(
              `SELECT enabled FROM client_addons WHERE client_id=$1 AND addon_id='image_analyzer' AND enabled=TRUE`,
              [client.id]
            );
            if (analyzerCheck.rows.length) {
              log.info(`[IMAGE-ANALYZER] Analyzing image`);
              const cfg = await db.getPluginConfig(client.id, 'image_analyzer');
              const analysis = await analyzePaymentDocument(imgBuffer, imgMimeType, cfg.api_key || await getGeminiKey(client.id), {
                account: cfg.expected_account || null,
                bank:    cfg.expected_bank    || null,
                names:   cfg.expected_names   || null,
                prompt:  cfg.extraction_prompt || null,
              });
              log.info(`[IMAGE-ANALYZER] Result: type=${analysis.document_type} payment=${analysis.is_payment_related} amount=${analysis.amount}`);

              let pendingOrders = [];
              if (analysis.is_payment_related) {
                const orders = await db.getOrdersByPhone(from, client.id);
                pendingOrders = orders.filter(o => o.status !== 'completed' && o.status !== 'cancelled');
              }

              imageNote = buildAnalysisNote(analysis, caption, pendingOrders, cfg.verification_prompt || '');
              await db.setMessageExtraction(msg.id, analysis)
                .catch(e => log.warn('[IMAGE-ANALYZER] Could not store the reading:', e.message));
            }
          } catch (e) {
            console.warn('[IMAGE-ANALYZER] Failed, using default note:', e.message);
          }
        }
        if (!imageNote && imgBuffer && db.IS_PG) {
          try {
            const extractorCheck = await db.pgQuery(
              `SELECT enabled FROM client_addons WHERE client_id=$1 AND addon_id='media_extractor' AND enabled=TRUE`,
              [client.id]
            );
            if (extractorCheck.rows.length) {
              log.info('[MEDIA-EXTRACTOR] Extracting image content via Gemini');
              const { text: extracted } = await extractFromBuffer(imgBuffer, imgMimeType, 'photo', null, await getGeminiKey(client.id));
              if (extracted) {
                await db.setMessageExtraction(msg.id, { text: extracted })
                  .catch(e => log.warn('[MEDIA-EXTRACTOR] Could not store the reading:', e.message));
              }
              if (extracted) {
                imageNote = caption ? `${extracted}\n[Customer also included a caption: "${caption}"]` : extracted;
                log.info('[MEDIA-EXTRACTOR] Image extraction succeeded');
              }
            }
          } catch (e) {
            console.warn('[MEDIA-EXTRACTOR] Image extraction failed:', e.message);
          }
        }
        if (!imageNote) {
          imageNote = caption
            ? `[Customer sent a photo with caption: "${caption}". You cannot see the image itself. Acknowledge what the customer has sent and respond appropriately. Add a short note that you cannot view images directly but the team will review it.]`
            : `[Customer sent a photo (no caption). You cannot see the image. Acknowledge what the customer has sent and respond appropriately. Add a short note that you cannot view images but the team will review it.]`;
        }

        const { botReply, imagesToSend, productImagesToSend: imgProductImages, isFallback: imgFallback } = await handleMessage(from, imageNote, imgSession.chat, { skipUserInsert: true, client, traceId });
        if (imgFallback) {
          log.warn(`[WEBHOOK] Fallback triggered on image — suppressing reply to customer`);
          db.pgQuery(
            `UPDATE customers SET needs_attention=TRUE WHERE phone_number=$1 AND client_id=$2`,
            [from, client.id]
          ).catch(e => log.warn('[FALLBACK] Failed to set needs_attention:', e.message));
          if (client.owner_phone) {
            const notif = `⚠️ Bot fallback triggered\nCustomer: ${from}\nMessage: [Image]${msg.image?.caption ? ` "${msg.image.caption}"` : ''}`;
            sendWhatsAppMessage(client.owner_phone, notif, client).catch(e => log.warn('[FALLBACK-NOTIF] Failed:', e.message));
          }
        } else if (botReply.trim()) {
          await sendBotReply(from, botReply, client);
        }

        for (const filename of imagesToSend) {
          const imgCaption = filename.toLowerCase().startsWith('review')
            ? ''
            : filename.toLowerCase().startsWith('horoscope')
              ? 'ලග්න කොටු 12 සහ නවාංශ කොටු 12 දෙකම පෙනෙන ලෙස photo send කරන්න 🙏'
              : 'මේවා මම ඉක්මනින්ම හොයාගත්ත කීප දෙනෙකුගේ screenshots 🙏';
          const imgW = await sendWhatsAppImage(from, filename, imgCaption, client);
          const isPdf = filename.toLowerCase().endsWith('.pdf');
          await db.insertMessage(from, isPdf ? `[PDF: ${filename}]` : `[Image: ${filename}]`, 'bot', null, client?.id ?? null, isPdf ? 'pdf' : 'image', `/templates/${encodeURIComponent(filename)}`, imgW);
        }
        for (const { url, caption: pc } of (imgProductImages || [])) {
          try {
            await axios.post(
              `https://graph.facebook.com/v18.0/${waPhoneId(client)}/messages`,
              { messaging_product: 'whatsapp', to: from, type: 'image', image: { link: url, caption: pc } },
              { headers: { Authorization: `Bearer ${waToken(client)}`, 'Content-Type': 'application/json' } }
            );
            await db.insertMessage(from, `[Image: ${pc}]`, 'bot', null, client?.id ?? null, 'image', url);
            console.log(`[WA-IMG] Media image sent after image message: ${pc}`);
          } catch (e) {
            console.warn(`[WA-IMG] Failed to send media image "${pc}":`, e?.response?.data ?? e.message);
          }
        }
        return;
      }

      // ── Document messages (PDFs etc.) ───────────────────────────────────────
      if (msg.type === 'document') {
        const docMediaId = msg.document?.id;
        const docFileName = msg.document?.filename || 'document.pdf';
        let docStoredUrl = null;
        let docBuffer = null;
        let docMimeType = 'application/pdf';
        if (docMediaId) {
          try {
            const metaRes = await axios.get(
              `https://graph.facebook.com/v18.0/${docMediaId}`,
              { headers: { Authorization: `Bearer ${waToken(client)}` } }
            );
            const dlUrl = metaRes.data?.url;
            if (dlUrl) {
              const docRes = await axios.get(dlUrl, {
                responseType: 'arraybuffer',
                headers: { Authorization: `Bearer ${waToken(client)}` }
              });
              docMimeType = metaRes.data?.mime_type || 'application/pdf';
              const safeName = docFileName.replace(/[^a-zA-Z0-9.\-_]/g, '_');
              const fname = `wa-doc-${from}-${Date.now()}-${safeName}`;
              fs.writeFileSync(path.join(UPLOADS_DIR, fname), docRes.data);
              docStoredUrl = `/uploads/${fname}`;
              docBuffer = Buffer.from(docRes.data);
              console.log(`[MEDIA-DL] Customer document saved: ${fname}`);
            }
          } catch (e) {
            console.warn('[MEDIA-DL] Failed to download customer document:', e.message);
          }
        }
        await db.upsertCustomer(from, null, client?.id);
        await db.insertMessage(from, `[Document: ${docFileName}]`, 'user', null, client?.id ?? null, 'pdf', docStoredUrl, msg.id);

        // ── Image Analyzer addon for PDFs ───────────────────────────────────
        let docAnalyzed = false;
        if (docBuffer) {
          try {
            const analyzerCheck = await db.pgQuery(
              `SELECT enabled FROM client_addons WHERE client_id=$1 AND addon_id='image_analyzer' AND enabled=TRUE`,
              [client.id]
            );
            if (analyzerCheck.rows.length) {
              log.info(`[IMAGE-ANALYZER] Analyzing PDF`);
              // Build a session if needed (mirrors image path)
              if (!chatSessions.has(sessionKey)) {
                chatSessions.set(sessionKey, { chat: await buildChatSession(from, client), phoneNumber: from });
              }
              const docSession = chatSessions.get(sessionKey);
              docSession.lastUsed = Date.now();

              const cfg = await db.getPluginConfig(client.id, 'image_analyzer');
              const analysis = await analyzePaymentDocument(docBuffer, docMimeType, cfg.api_key || await getGeminiKey(client.id), {
                account: cfg.expected_account || null,
                bank:    cfg.expected_bank    || null,
                names:   cfg.expected_names   || null,
                prompt:  cfg.extraction_prompt || null,
              });
              log.info(`[IMAGE-ANALYZER] PDF result: type=${analysis.document_type} payment=${analysis.is_payment_related} amount=${analysis.amount}`);

              let pendingOrders = [];
              if (analysis.is_payment_related) {
                const orders = await db.getOrdersByPhone(from, client.id);
                pendingOrders = orders.filter(o => o.status !== 'completed' && o.status !== 'cancelled');
              }

              const docNote = buildAnalysisNote(analysis, '', pendingOrders, cfg.verification_prompt || '');
              await db.setMessageExtraction(msg.id, analysis)
                .catch(e => log.warn('[IMAGE-ANALYZER] Could not store the reading:', e.message));
              const { botReply: docReply, imagesToSend: docImages, productImagesToSend: docProductImages, isFallback: docFallback } = await handleMessage(from, docNote, docSession.chat, { skipUserInsert: true, client, traceId });
              if (docFallback) {
                log.warn(`[WEBHOOK] Fallback triggered on document — suppressing reply to customer`);
                db.pgQuery(
                  `UPDATE customers SET needs_attention=TRUE WHERE phone_number=$1 AND client_id=$2`,
                  [from, client.id]
                ).catch(e => log.warn('[FALLBACK] Failed to set needs_attention:', e.message));
                if (client.owner_phone) {
                  const notif = `⚠️ Bot fallback triggered\nCustomer: ${from}\nMessage: [Document: ${docFileName}]`;
                  sendWhatsAppMessage(client.owner_phone, notif, client).catch(e => log.warn('[FALLBACK-NOTIF] Failed:', e.message));
                }
              } else if (docReply.trim()) {
                await sendBotReply(from, docReply, client);
              }
              for (const filename of docImages) {
                await sendWhatsAppImage(from, filename, '', client);
              }
              for (const { url, caption: pc } of (docProductImages || [])) {
                try {
                  await axios.post(
                    `https://graph.facebook.com/v18.0/${waPhoneId(client)}/messages`,
                    { messaging_product: 'whatsapp', to: from, type: 'image', image: { link: url, caption: pc } },
                    { headers: { Authorization: `Bearer ${waToken(client)}`, 'Content-Type': 'application/json' } }
                  );
                  await db.insertMessage(from, `[Image: ${pc}]`, 'bot', null, client?.id ?? null, 'image', url);
                  console.log(`[WA-IMG] Media image sent after PDF message: ${pc}`);
                } catch (e) {
                  console.warn(`[WA-IMG] Failed to send media image "${pc}":`, e?.response?.data ?? e.message);
                }
              }
              docAnalyzed = true;
            }
          } catch (e) {
            console.warn('[IMAGE-ANALYZER] PDF analysis failed:', e.message);
          }
        }
        if (!docAnalyzed) {
          let docExtracted = false;
          if (docBuffer && db.IS_PG) {
            try {
              const extractorCheck = await db.pgQuery(
                `SELECT enabled FROM client_addons WHERE client_id=$1 AND addon_id='media_extractor' AND enabled=TRUE`,
                [client.id]
              );
              if (extractorCheck.rows.length) {
                if (!chatSessions.has(sessionKey)) {
                  chatSessions.set(sessionKey, { chat: await buildChatSession(from, client), phoneNumber: from });
                }
                const docSession = chatSessions.get(sessionKey);
                docSession.lastUsed = Date.now();

                log.info('[MEDIA-EXTRACTOR] Extracting document content via Gemini');
                const { text: extracted } = await extractFromBuffer(docBuffer, docMimeType, docFileName, null, await getGeminiKey(client.id));
                if (extracted) {
                  await db.setMessageExtraction(msg.id, { text: extracted })
                    .catch(e => log.warn('[MEDIA-EXTRACTOR] Could not store the reading:', e.message));
                }
                const docNote = extracted || `[Customer sent a document (${docFileName}). Acknowledge receipt and let them know the team will review it.]`;
                log.info(`[MEDIA-EXTRACTOR] Document extraction ${extracted ? 'succeeded' : 'returned empty — using fallback note'}`);

                const { botReply: docReply, isFallback: docFallback } = await handleMessage(from, docNote, docSession.chat, { skipUserInsert: true, client, traceId });
                if (docFallback) {
                  log.warn('[WEBHOOK] Fallback on extracted document — suppressing reply');
                  await sendWhatsAppMessage(from, 'ලිපිය ලැබුණා, ස්තූතියි! 🙏', client);
                } else if (docReply.trim()) {
                  await sendBotReply(from, docReply, client);
                }
                docExtracted = true;
              }
            } catch (e) {
              console.warn('[MEDIA-EXTRACTOR] Document extraction failed:', e.message);
            }
          }
          if (!docExtracted) {
            await sendWhatsAppMessage(from, 'ලිපිය ලැබුණා, ස්තූතියි! 🙏', client);
          }
        }
        return;
      }

      // ── Voice messages ─────────────────────────────────────────────────────
      // WhatsApp customers routinely send their birth details or their problem
      // as a voice note. Transcribe it with Gemini and feed the text through as
      // if they had typed it — otherwise the bot is deaf to the whole message.
      if (msg.type === 'audio' || msg.type === 'voice') {
        const audMedia = msg.audio || msg.voice || {};
        const audMediaId = audMedia.id;
        let audStoredUrl = null, audBuffer = null, audMime = 'audio/ogg';
        if (audMediaId) {
          try {
            const metaRes = await axios.get(
              `https://graph.facebook.com/v18.0/${audMediaId}`,
              { headers: { Authorization: `Bearer ${waToken(client)}` } }
            );
            const dlUrl = metaRes.data?.url;
            if (dlUrl) {
              const audRes = await axios.get(dlUrl, {
                responseType: 'arraybuffer',
                headers: { Authorization: `Bearer ${waToken(client)}` },
              });
              audMime = metaRes.data?.mime_type || 'audio/ogg';
              const ext = (audMime.split('/')[1] || 'ogg').split(';')[0];
              const fname = `wa-voice-${from}-${Date.now()}.${ext}`;
              fs.writeFileSync(path.join(UPLOADS_DIR, fname), audRes.data);
              audStoredUrl = `/uploads/${fname}`;
              audBuffer = Buffer.from(audRes.data);
              console.log(`[MEDIA-DL] Customer voice message saved: ${fname}`);
            }
          } catch (e) {
            console.warn('[MEDIA-DL] Failed to download customer voice message:', e.message);
          }
        }

        await db.upsertCustomer(from, null, client?.id);
        await db.insertMessage(from, '[Voice message]', 'user', null, client?.id ?? null, 'audio', audStoredUrl, msg.id);

        let transcript = '';
        if (audBuffer) {
          try {
            const { text } = await extractFromBuffer(audBuffer, audMime, 'voice', null, await getGeminiKey(client.id));
            transcript = (text || '').trim();
            if (transcript) {
              await db.setMessageExtraction(msg.id, { text: transcript })
                .catch(e => log.warn('[VOICE] could not store transcription:', e.message));
              log.info(`[VOICE] transcribed ${transcript.length} chars`);
            }
          } catch (e) {
            console.warn('[VOICE] transcription failed:', e.message);
          }
        }

        if (!chatSessions.has(sessionKey)) {
          chatSessions.set(sessionKey, { chat: await buildChatSession(from, client), phoneNumber: from });
        }
        const audSession = chatSessions.get(sessionKey);
        audSession.lastUsed = Date.now();

        const voiceNote = transcript
          ? `[The customer sent a voice message. Transcription of what they said: "${transcript}"]\n\nReply to this exactly as if they had typed it.`
          : `[The customer sent a voice message that could not be transcribed. Ask them to type the message, or tell them the team will listen to it.]`;

        const { botReply: vReply, imagesToSend: vImages, isFallback: vFallback } =
          await handleMessage(from, voiceNote, audSession.chat, { skipUserInsert: true, client, traceId });

        if (vFallback) {
          log.warn('[WEBHOOK] Fallback triggered on voice message — suppressing reply');
          db.pgQuery(
            `UPDATE customers SET needs_attention=TRUE WHERE phone_number=$1 AND client_id=$2`,
            [from, client.id]
          ).catch(e => log.warn('[FALLBACK] Failed to set needs_attention:', e.message));
          if (client.owner_phone) {
            sendWhatsAppMessage(client.owner_phone, `⚠️ Bot fallback triggered\nCustomer: ${from}\nMessage: [Voice message]${transcript ? ` "${transcript.slice(0, 200)}"` : ''}`, client)
              .catch(e => log.warn('[FALLBACK-NOTIF] Failed:', e.message));
          }
        } else if (vReply.trim()) {
          await sendBotReply(from, vReply, client);
        }
        for (const filename of (vImages || [])) {
          const cap = filename.toLowerCase().startsWith('review')
            ? ''
            : filename.toLowerCase().startsWith('horoscope')
              ? 'ලග්න කොටු 12 සහ නවාංශ කොටු 12 දෙකම පෙනෙන ලෙස photo send කරන්න 🙏'
              : 'මේවා මම ඉක්මනින්ම හොයාගත්ත කීප දෙනෙකුගේ screenshots 🙏';
          const w = await sendWhatsAppImage(from, filename, cap, client);
          const isPdf = filename.toLowerCase().endsWith('.pdf');
          await db.insertMessage(from, isPdf ? `[PDF: ${filename}]` : `[Image: ${filename}]`, 'bot', null, client?.id ?? null, isPdf ? 'pdf' : 'image', `/templates/${encodeURIComponent(filename)}`, w);
        }
        return;
      }

      // ── Interactive replies (list row or button tap) ────────────────────────
      // The customer chose rather than typed. Feed the row's title through as
      // the message so the assistant reads it exactly as if they had written it,
      // and nothing downstream needs to know the difference.
      if (msg.type === 'interactive') {
        const choice = msg.interactive?.list_reply || msg.interactive?.button_reply;
        if (choice) {
          userMessage = choice.title || choice.id;
          log.info(`[WEBHOOK] Interactive reply: id="${choice.id}" title="${choice.title || ''}"`);
        }
      }

      // A quick reply tapped on a *template* arrives as its own type, not as an
      // interactive reply, and carries the button's words in msg.button.text.
      // Without this the reply to a re-engagement template is dropped as an
      // unsupported type: the customer taps the offer and hears nothing back,
      // which is the worst possible outcome for a message we paid to send.
      if (msg.type === 'button') {
        userMessage = msg.button?.text || msg.button?.payload;
        log.info(`[WEBHOOK] Template button: "${userMessage || ''}"`);
      }

      // ── Text messages ───────────────────────────────────────────────────────
      userMessage = userMessage || msg.text?.body;
      if (!userMessage) {
        // A sticker, location pin, contact card, reaction, order, or anything
        // else Meta calls "unsupported" used to just be logged and dropped
        // here — nothing was ever written to the messages table, so the
        // customer's message was invisible in the CRM, not just unanswered.
        // Pull the actual content per type rather than a bare type label, so
        // the operator sees what was actually sent, not just that something was.
        // Meta's own internal traffic, not a customer: a "from_user_id" field
        // in Meta's internal id format ("GB.<digits>") instead of a real
        // phone number, error code 131051, and raw_type "unknown" — Meta's
        // own webhook layer could not name the type either. Seen landing on
        // this same webhook unrelated to any customer conversation (likely
        // OTP/authentication-template infrastructure). No real person is on
        // the other end, so no customer row and no message — just a log line.
        if (msg.errors?.[0]?.code === 131051 && msg.unsupported?.raw_type === 'unknown') {
          log.info(`[WEBHOOK] Meta-internal traffic (code 131051, raw_type unknown) — skipping, not a customer: ${JSON.stringify(msg.unsupported)}`);
          return;
        }

        let contentLabel = null;
        let mediaType = null;
        let mediaUrl  = null;

        if (msg.type === 'location' && msg.location) {
          const { latitude, longitude, name, address } = msg.location;
          const parts = [name, address].filter(Boolean).join(' — ');
          contentLabel = `[Location]${parts ? ` ${parts}` : ''} https://maps.google.com/?q=${latitude},${longitude}`;
        } else if (msg.type === 'contacts' && Array.isArray(msg.contacts)) {
          const people = msg.contacts.map(c => {
            const name = c.name?.formatted_name || 'Unnamed';
            const phones = (c.phones || []).map(p => p.phone).filter(Boolean).join(', ');
            return phones ? `${name} (${phones})` : name;
          });
          contentLabel = `[Contact card] ${people.join('; ')}`;
        } else if (msg.type === 'reaction' && msg.reaction) {
          contentLabel = `[Reaction] ${msg.reaction.emoji || '(removed)'} on a previous message`;
        } else if (msg.type === 'order' && msg.order) {
          const items = (msg.order.product_items || [])
            .map(i => `${i.product_retailer_id} x${i.quantity}${i.item_price ? ` @ ${i.item_price} ${i.currency || ''}` : ''}`)
            .join(', ');
          contentLabel = `[Order] ${items || '(no items)'}`;
        } else if (msg.type === 'video' && msg.video?.id) {
          // A customer's video used to land here as raw JSON, with nothing
          // downloaded, so nobody could watch it. Keep it and show it in the
          // thread. The bot does not watch videos, so as before it stays quiet
          // and the chat is flagged for a person.
          const kept = await keepInboundMedia(msg.video.id, from, client);
          const cap = msg.video.caption ? ` ${msg.video.caption}` : '';
          if (kept) { mediaType = 'video'; mediaUrl = kept.url; contentLabel = `[Video]${cap}`; }
          else contentLabel = `[Video] (could not download)${cap}`;
        } else if (msg.type === 'sticker' && msg.sticker?.id) {
          const kept = await keepInboundMedia(msg.sticker.id, from, client);
          if (kept) { mediaType = 'image'; mediaUrl = kept.url; contentLabel = msg.sticker.animated ? '[Animated sticker]' : '[Sticker]'; }
          else contentLabel = '[Sticker] (could not download)';
        } else {
          // Genuinely unexpected, or Meta's own catch-all type="unsupported"
          // (a message its Cloud API itself could not parse — polls, message
          // edits, view-once media, and other newer client features land
          // here with no per-type sub-object at all, only an errors array).
          // Dump the WHOLE message object rather than just msg[msg.type],
          // which is empty for exactly this case — this is the only way to
          // ever see what Meta actually sent instead of a bare type name.
          const { from: _f, id: _id, timestamp: _ts, type: _t, ...rest } = msg;
          contentLabel = `[${msg.type || 'unknown'}] ${JSON.stringify(rest)}`;
        }

        log.warn(`[WEBHOOK] Unsupported message type "${msg.type}" — storing content: ${contentLabel}`);
        await db.upsertCustomer(from, null, client.id);
        await db.insertMessage(from, contentLabel, 'user', null, client.id, mediaType, mediaUrl, msg.id);
        await db.pgQuery(
          `UPDATE customers SET needs_attention=TRUE WHERE phone_number=$1 AND client_id=$2`,
          [from, client.id]
        ).catch(e => log.warn('[WEBHOOK] Could not flag needs_attention for unsupported type:', e.message));
        return;
      }


      // Package message limit check
      if (client.package_message_limit) {
        const freeLimit  = client.package_message_limit + (client.bonus_messages || 0);
        const totalLimit = freeLimit + (client.overage_limit || 0);
        // Billing period starts on the same day-of-month as the client's onboard date
        const billingDay = client.created_at ? new Date(client.created_at).getDate() : 1;
        const now = new Date();
        let periodStart = new Date(now.getFullYear(), now.getMonth(), billingDay);
        if (periodStart > now) periodStart = new Date(now.getFullYear(), now.getMonth() - 1, billingDay);
        const { rows: usageRows } = await db.pgQuery(
          `SELECT COUNT(*)::int AS cnt FROM messages
           WHERE client_id=$1 AND sender_type='bot'
           AND created_at >= $2`,
          [client.id, periodStart]
        );
        const used = usageRows[0].cnt;
        if (used >= totalLimit) {
          await db.upsertCustomer(from, null, client.id);
          await db.insertMessage(from, userMessage, 'user', null, client.id, null, null, msg.id);
          const limitMsg = client.contact_number
            ? `Our AI assistant has reached its monthly limit. Please contact us at ${client.contact_number} for assistance 🙏`
            : `Our AI assistant has reached its monthly limit. We'll be back next month 🙏`;
          await sendWhatsAppMessage(from, limitMsg, client);
          await db.insertMessage(from, limitMsg, 'bot', null, client.id);
          log.info(`[WEBHOOK] Monthly limit reached (${used}/${totalLimit})`);
          return;
        }
        if (used >= freeLimit) {
          log.info(`[WEBHOOK] Overage zone: ${used - freeLimit + 1}/${client.overage_limit} overage msgs used`);
        }
      }

      // Invalidate stale in-memory session if DB was cleared externally
      if (chatSessions.has(sessionKey)) {
        const dbMsgs = await db.getMessagesByPhone(from, client?.id);
        if (dbMsgs.length === 0) {
          log.info(`[SESSION] DB cleared — rebuilding session`);
          chatSessions.delete(sessionKey);
        }
      }
      const settingsFingerprint = `${client.ai_model}|${client.knowledge_base_enabled}|${client.product_catalog_enabled}`;

      const existingSession = chatSessions.get(sessionKey);
      if (!existingSession || existingSession.settingsFingerprint !== settingsFingerprint) {
        if (existingSession) log.info(`[SESSION] Settings changed — rebuilding session`);
        else log.info(`[SESSION] New session`);
        chatSessions.set(sessionKey, {
          chat:                await buildChatSession(from, client),
          phoneNumber:         from,
          settingsFingerprint,
        });
      }
      const session = chatSessions.get(sessionKey);
      session.lastUsed = Date.now();

      // A one-time greeting for this customer's first-ever message, distinct
      // from the ad-referral welcome (which is scoped to click-to-WhatsApp
      // ads) and from away_message (sent instead of a reply, bot off). This
      // one is sent in addition to, and before, the bot's normal reply below
      // — the bot keeps talking afterward, it never goes manual-only.
      if (client.first_welcome_message) {
        const { rows: existingCustomerRows } = await db.pgQuery(
          `SELECT 1 FROM customers WHERE phone_number=$1 AND client_id=$2`,
          [from, client.id]
        );
        if (existingCustomerRows.length === 0) {
          const welcomeWamid = await sendWhatsAppMessage(from, client.first_welcome_message, client);
          await db.insertMessage(from, client.first_welcome_message, 'bot', null, client.id, null, null, welcomeWamid);
          log.info('[WELCOME] First-ever contact — sent first_welcome_message');
        }
      }

      // This message came from an ad whose welcome message was just sent, so
      // the customer has already been greeted. Say so for this turn, whatever
      // the prompt's own first-message rule says, and quote the welcome so the
      // bot carries on from it.
      const { botReply: rawBotReply, imagesToSend, productImagesToSend, isFallback } = await handleMessage(from, userMessage, session.chat, { client, traceId });

      // An 'off_after_reply' ad with no welcome message: this reply, the one
      // just computed, is the one reply that ad is owed. Pausing here rather
      // than waiting for it to be sent is safe — this turn's reply was already
      // decided and goes out regardless; only the next turn is affected.
      if (await db.consumeOwedReply(client.id, from)) {
        await require('../services/chatOwnership').pauseForManualReply(client.id, from, null);
        log.info(`[AD-RULE] one reply sent for the ad that referred this chat — now manual`);
      }

      // Extract [[VOICE:keyword]] tokens before sending text
      const voiceTokenRegex = /\[\[VOICE:([a-z0-9_]+)\]\]/gi;
      const voiceKeywords = [];
      let botReply = rawBotReply;
      let vMatch;
      while ((vMatch = voiceTokenRegex.exec(rawBotReply)) !== null) {
        voiceKeywords.push(vMatch[1].toLowerCase());
      }
      if (voiceKeywords.length > 0) {
        botReply = rawBotReply.replace(/\[\[VOICE:[a-z0-9_]+\]\]/gi, '').replace(/\s{2,}/g, ' ').trim();
      }

      // Extract [[LIST:menu_id]] — a tappable menu instead of asking the
      // customer to type a number back. Same shape as the voice marker: pull
      // the ids out, strip them from the text, send after the words.
      const listIds = [];
      let lMatch;
      const listTokenRegex = /\[\[LIST:([a-z0-9_]+)\]\]/gi;
      while ((lMatch = listTokenRegex.exec(botReply)) !== null) listIds.push(lMatch[1].toLowerCase());
      if (listIds.length > 0) {
        botReply = botReply.replace(/\[\[LIST:[a-z0-9_]+\]\]/gi, '').replace(/\n{3,}/g, '\n\n').trim();
      }

      // [[BUTTONS:menu_id]] — up to three inline choices, for a decision too
      // small to be worth opening a list for.
      const buttonIds = [];
      let bMatch;
      const buttonTokenRegex = /\[\[BUTTONS:([a-z0-9_]+)\]\]/gi;
      while ((bMatch = buttonTokenRegex.exec(botReply)) !== null) buttonIds.push(bMatch[1].toLowerCase());
      if (buttonIds.length > 0) {
        botReply = botReply.replace(/\[\[BUTTONS:[a-z0-9_]+\]\]/gi, '').replace(/\n{3,}/g, '\n\n').trim();
      }

      if (isFallback) {
        log.warn(`[WEBHOOK] Fallback triggered — suppressing reply to customer`);
        db.pgQuery(
          `UPDATE customers SET needs_attention=TRUE WHERE phone_number=$1 AND client_id=$2`,
          [from, client.id]
        ).catch(e => log.warn('[FALLBACK] Failed to set needs_attention:', e.message));
        if (client.owner_phone) {
          const notif = `⚠️ Bot fallback triggered\nCustomer: ${from}\nMessage: ${userMessage.substring(0, 200)}`;
          sendWhatsAppMessage(client.owner_phone, notif, client).catch(e => log.warn('[FALLBACK-NOTIF] Failed:', e.message));
        }
        // Gemini usually recovers within seconds — retry once automatically before giving up
        ;(async () => {
          await new Promise(r => setTimeout(r, 8000));
          try {
            log.info(`[INSTANT-RETRY] Retrying for ${from}`);
            const retryNote = '[SYSTEM: Automatic retry after a brief delay. Reply naturally to the customer message without mentioning any delay or technical issue.]';
            const { botReply: retryReply, isFallback: retryFailed } = await handleMessage(
              from, userMessage, session.chat, { skipUserInsert: true, client, retryNote }
            );
            if (!retryFailed && retryReply.trim()) {
              await sendBotReply(from, retryReply, client);
              db.pgQuery(
                `UPDATE customers SET needs_attention=FALSE WHERE phone_number=$1 AND client_id=$2`,
                [from, client.id]
              ).catch(() => {});
              log.info(`[INSTANT-RETRY] Success for ${from}`);
            } else {
              log.warn(`[INSTANT-RETRY] Also failed for ${from} — queueing for later retry`);
              db.pgQuery(
                `INSERT INTO message_retry_queue (phone_number, client_id, message_text, retry_after)
                 VALUES ($1, $2, $3, NOW() + INTERVAL '5 minutes')`,
                [from, client.id, userMessage]
              ).catch(() => {});
            }
          } catch (e) {
            log.error(`[INSTANT-RETRY] Error for ${from}:`, e.message);
            db.pgQuery(
              `INSERT INTO message_retry_queue (phone_number, client_id, message_text, retry_after)
               VALUES ($1, $2, $3, NOW() + INTERVAL '5 minutes')`,
              [from, client.id, userMessage]
            ).catch(() => {});
          }
        })();
      } else if (!botReply.trim()) {
        log.warn(`[WEBHOOK] Empty botReply from Gemini — skipping send`);
      } else {
        // Images the assistant asked for go out before the words that follow
        // them: a review screenshot or a sample chart is evidence, and evidence
        // shown after the sentence that refers to it reads backwards.
        //
        // handleMessage already wrote botReply's row, timestamped when the
        // reply was computed — before any of these images were actually sent.
        // A flat backdate once overshot how long that gap actually was and
        // landed an image's timestamp before the customer's own message that
        // started the exchange, which read as the bot replying before it was
        // asked anything. Anchoring to that specific row's real timestamp
        // instead fixes it regardless of how fast or slow this turn ran.
        const anchorId = await db.getLatestBotMessageId(from, client?.id ?? null);
        let imgOffsetMs = 600;
        for (const filename of imagesToSend) {
          const caption = filename.toLowerCase().startsWith('review')
            ? ''
            : filename.toLowerCase().startsWith('horoscope')
              ? 'ලග්න කොටු 12 සහ නවාංශ කොටු 12 දෙකම පෙනෙන ලෙස photo send කරන්න 🙏'
              : 'මේවා මම ඉක්මනින්ම හොයාගත්ත කීප දෙනෙකුගේ screenshots 🙏';
          const imgWamid = await sendWhatsAppImage(from, filename, caption, client);
          const isPdf = filename.toLowerCase().endsWith('.pdf');
          const opts = anchorId ? { beforeMessageId: anchorId, beforeOffsetMs: imgOffsetMs } : {};
          await db.insertMessage(from, isPdf ? `[PDF: ${filename}]` : `[Image: ${filename}]`, 'bot', null, client?.id ?? null, isPdf ? 'pdf' : 'image', `/templates/${encodeURIComponent(filename)}`, imgWamid, null, opts);
          imgOffsetMs -= 200;
        }

        const wamids = await sendBotReply(from, botReply, client);
        await db.attachWamidToLatestBotMessage(from, client.id, wamids[wamids.length - 1])
          // Every part, so a reaction to the first part of a split reply still
          // finds this row.
          .then(() => db.linkWamids(wamids[wamids.length - 1], wamids))
          .catch(e => log.warn('[WA-STATUS] Could not attach wamid:', e.message));
      }

      // Send any tappable menus the assistant asked for, after the words that
      // introduce them.
      for (const menuId of listIds) {
        try {
          const menu = (client.interactive_menus || {})[menuId];
          if (!menu) {
            log.warn(`[WA-LIST] No menu "${menuId}" configured for client ${client.id}`);
            continue;
          }
          const sent = await sendWhatsAppInteractiveList(from, menu, client);
          if (sent) {
            await db.insertMessage(from, menu.body || '', 'bot', null, client?.id ?? null,
              null, null, typeof sent === 'string' ? sent : null, { kind: 'list', id: menuId, ...menu });
          }
        } catch (e) {
          log.warn(`[WA-LIST] Failed to send menu "${menuId}":`, e.message);
        }
      }

      // Send any inline button choices the assistant asked for.
      for (const menuId of buttonIds) {
        try {
          const menu = (client.interactive_menus || {})[menuId];
          if (!menu) {
            log.warn(`[WA-BTN] No menu "${menuId}" configured for client ${client.id}`);
            continue;
          }
          const wamid = await sendWhatsAppReplyButtons(from, menu, client);
          if (wamid) {
            await db.insertMessage(from, menu.body || '', 'bot', null, client?.id ?? null,
              null, null, wamid, { kind: 'buttons', id: menuId, ...menu });
          }
        } catch (e) {
          log.warn(`[WA-BTN] Failed to send buttons "${menuId}":`, e.message);
        }
      }

      // Send voice clips referenced by the AI
      for (const keyword of voiceKeywords) {
        try {
          const clip = await db.getVoiceClipByKeyword(client.id, keyword);
          if (clip) {
            const wamid = await sendWhatsAppAudio(from, clip.audio_url, client);
            await db.insertMessage(from, `[Voice: ${clip.name}]`, 'bot', null, client?.id ?? null, 'audio', clip.audio_url, wamid);
            log.info(`[VOICE-CLIP] Sent "${clip.name}" (${keyword}) to ${from}`);
          } else {
            log.warn(`[VOICE-CLIP] No clip found for keyword "${keyword}" in client ${client.id}`);
          }
        } catch (e) {
          log.warn(`[VOICE-CLIP] Failed to send keyword "${keyword}":`, e.message);
        }
      }

      // (images already sent above, before the text that refers to them)

      // Send product images / PDFs from RAG search or send_image tool
      for (const { url, caption } of (productImagesToSend || [])) {
        const isPdf = /\.pdf(\?|$)/i.test(url);
        const waBody = isPdf
          ? { messaging_product: 'whatsapp', to: from, type: 'document', document: { link: url, filename: caption || 'document.pdf', caption } }
          : { messaging_product: 'whatsapp', to: from, type: 'image',    image:    { link: url, caption } };
        try {
          const mediaResp = await axios.post(
            `https://graph.facebook.com/v18.0/${waPhoneId(client)}/messages`,
            waBody,
            { headers: { Authorization: `Bearer ${waToken(client)}`, 'Content-Type': 'application/json' } }
          );
          await db.insertMessage(from, isPdf ? `[PDF: ${caption}]` : `[Image: ${caption}]`, 'bot', null, client?.id ?? null, isPdf ? 'pdf' : 'image', url,
            mediaResp.data?.messages?.[0]?.id || null);
          log.info(`[WA-MEDIA] Sent ${isPdf ? 'PDF' : 'image'}: ${caption}`);
        } catch (e) {
          log.warn(`[WA-MEDIA] Failed to send "${caption}":`, e?.response?.data ?? e.message);
        }
      }
    } catch (err) {
      log.error(`[WEBHOOK] ERROR:`, err?.response?.data ?? err.message);
      if (from && client && userMessage) {
        db.pgQuery(
          `UPDATE customers SET needs_attention=TRUE WHERE phone_number=$1 AND client_id=$2`,
          [from, client.id]
        ).catch(e => log.warn('[OUTER-CATCH] Failed to set needs_attention:', e.message));
        if (client.owner_phone) {
          const notif = `⚠️ Bot error\nCustomer: ${from}\nMessage: ${userMessage.substring(0, 200)}`;
          sendWhatsAppMessage(client.owner_phone, notif, client).catch(e => log.warn('[OUTER-CATCH-NOTIF] Failed:', e.message));
        }
        try {
          await db.pgQuery(
            `INSERT INTO message_retry_queue (phone_number, client_id, message_text, retry_after)
             VALUES ($1, $2, $3, NOW() + INTERVAL '5 minutes')`,
            [from, client.id, userMessage]
          );
          console.log(`[RETRY-QUEUE] Enqueued message from ${from} for retry in 5 min`);
        } catch (qErr) {
          console.error(`[RETRY-QUEUE] Failed to enqueue:`, qErr.message);
        }
      }
    }
  })();
}

// _applyAdRule is exported for tests only.
module.exports = { verifyWebhook, receiveWebhook, _applyAdRule: applyAdRule };
