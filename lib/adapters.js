'use strict';
const crypto = require('crypto');
// Provider adapters. Without env config everything runs in MOCK mode:
// no real call / WhatsApp / Meta event is sent, actions are logged only.
//
// Production calls: Talkify Interactive Calls API.
//   POST {TALKIFY_API_BASE_URL}/api/v1/outbound/call
//   Header: X-API-Key: <key>
//   Body: { phone:"8801XXXXXXXXX", template:"...{{name}}...", variables:{...},
//           dtmfOptions:{"1":"Confirm","2":"Cancel"}, externalId:"<orderId>:attempt<N>" }
// Result comes back on POST /webhook/talkify (see server.js).
// Key env: TALKIFY_API_KEY (preferred). Fallbacks: CALL_PROVIDER_KEY, or
// API_KEY when it is a Talkify key (tk_...) — the dashboard API key and the
// Talkify key should normally be different values; rotate any key ever
// pasted into chat.
//
// Alternative production calls: Infobip Advanced Voice Message.
//   POST {INFOBIP_BASE_URL}/tts/3/advanced
//   Header: Authorization: App <INFOBIP_API_KEY>
//   Body: { messages:[{ from, destinations:[{to:"8801..."}], text, language,
//           maxDtmf:1, dtmfTimeout:10, notifyUrl, callbackData }] }
// Result comes back as a delivery report on POST /webhook/infobip.
// Provider choice: CALL_PROVIDER=infobip|talkify|generic|mock wins.
// Without it exactly the old behaviour stays (Talkify > generic > mock):
// adding an Infobip key alone never activates Infobip or switches a
// working Talkify setup. An unknown CALL_PROVIDER refuses to dial.

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
    redirect: 'error', // never follow a redirect carrying an auth header
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200).replace(/tk_[A-Za-z0-9_-]+/g, 'tk_***').replace(/\bApp\s+\S+/g, 'App ***').replace(/([?&](?:token|secret)=)[^&\s"']+/g, '$1***')}`);
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

function talkifyKey(env = {}) {
  const k = String(env.TALKIFY_API_KEY || env.CALL_PROVIDER_KEY || '').trim();
  if (k) return k;
  const api = String(env.API_KEY || '').trim();
  return api.startsWith('tk_') ? api : '';
}
function infobipKey(env = {}) {
  return String(env.INFOBIP_API_KEY || '').trim();
}
function callProvider(env = {}) {
  const chosen = String(env.CALL_PROVIDER || '').trim().toLowerCase();
  if (chosen) return ['infobip', 'talkify', 'generic', 'mock'].includes(chosen) ? chosen : 'invalid';
  if (talkifyKey(env)) return 'talkify';
  if (env.CALL_PROVIDER_URL) return 'generic';
  return 'mock';
}
function infobipBaseUrl(env = {}) {
  let raw = String(env.INFOBIP_BASE_URL || '').trim();
  if (!raw) throw new Error('INFOBIP_BASE_URL not set (your Infobip API base URL, e.g. https://xxxxx.api.infobip.com)');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try { u = new URL(raw); } catch { throw new Error('INFOBIP_BASE_URL is not a valid URL'); }
  const local = u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname);
  // Pin the host: a typo'd/hostile base would exfiltrate the App key and
  // customer numbers. Account hosts look like xxxxx.api.infobip.com
  // (regional api-xx.infobip.com also accepted).
  const infobipHost = u.hostname === 'api.infobip.com' || u.hostname.endsWith('.api.infobip.com') ||
    /^api-[a-z0-9-]+\.infobip\.com$/.test(u.hostname);
  if ((!local && (u.protocol !== 'https:' || !infobipHost)) || u.username || u.password || u.search || u.hash ||
      (u.pathname && u.pathname !== '/')) {
    throw new Error('INFOBIP_BASE_URL must be https://<account>.api.infobip.com');
  }
  return u.origin;
}
function publicBaseUrl(env = {}) {
  const raw = String(env.PUBLIC_URL || '').trim().replace(/\/$/, '');
  let u;
  try { u = new URL(raw); } catch { throw new Error('PUBLIC_URL not set (https base URL, needed for the Infobip delivery-report webhook)'); }
  const local = u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname);
  if ((!local && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash) {
    throw new Error('PUBLIC_URL must be an https base URL without query/fragment');
  }
  return raw;
}
function infobipSecret(env = {}) {
  const secret = String(env.INFOBIP_WEBHOOK_SECRET || '').trim();
  if (secret.length < 32 || secret === 'change-me') return '';
  // Must be its own secret, not a reuse of another credential.
  if ([env.API_KEY, env.WEBHOOK_SECRET, env.TALKIFY_WEBHOOK_SECRET, env.INFOBIP_API_KEY]
    .some(v => v && String(v).trim() === secret)) return '';
  return secret;
}
// Per-attempt webhook token: HMAC of the attempt binding. The real secret
// never leaves the server; a leaked notifyUrl authorizes only that one
// attempt (attempt binding + final-state + idempotency neutralise replay).
function infobipToken(env, orderId, attempt) {
  return crypto.createHmac('sha256', infobipSecret(env))
    .update(`infobip:${orderId}:attempt${attempt}`).digest('hex');
}
function infobipConfigured(env = {}) {
  try {
    return Boolean(infobipKey(env) && /^\d{7,15}$/.test(String(env.INFOBIP_FROM_NUMBER || '').replace(/\D/g, '')) &&
      /^[a-z]{2,3}(-[a-z]{2})?$/.test(String(env.INFOBIP_LANGUAGE || 'bn').trim().toLowerCase()) &&
      infobipBaseUrl(env) && publicBaseUrl(env) && infobipSecret(env));
  } catch { return false; }
}
// Throws with the missing/invalid field name; called before attempts++
// so a misconfiguration never burns call attempts without dialling.
function assertCallReady(env = {}) {
  const provider = callProvider(env);
  if (provider === 'invalid') throw new Error(`CALL_PROVIDER invalid: use infobip|talkify|generic|mock`);
  if (provider === 'infobip') {
    if (!infobipKey(env)) throw new Error('INFOBIP_API_KEY not set');
    infobipBaseUrl(env); publicBaseUrl(env);
    if (!/^\d{7,15}$/.test(String(env.INFOBIP_FROM_NUMBER || '').replace(/\D/g, ''))) {
      throw new Error('INFOBIP_FROM_NUMBER not set (numeric caller ID, E.164 digits without +)');
    }
    if (!infobipSecret(env)) throw new Error('INFOBIP_WEBHOOK_SECRET not set (32+ chars, distinct from other secrets)');
    const lang = String(env.INFOBIP_LANGUAGE || 'bn').trim().toLowerCase();
    if (!/^[a-z]{2,3}(-[a-z]{2})?$/.test(lang)) throw new Error('INFOBIP_LANGUAGE invalid (e.g. bn)');
  }
  if (provider === 'talkify' && !talkifyKey(env)) throw new Error('TALKIFY_API_KEY not set');
  if (provider === 'generic' && !env.CALL_PROVIDER_URL) throw new Error('CALL_PROVIDER_URL not set');
  return provider;
}
function httpsBase(raw, fallback, label) {
  let base = String(raw || fallback || '').trim().replace(/\/$/, '');
  if (base && !/^[a-z][a-z0-9+.-]*:\/\//i.test(base)) base = 'https://' + base;
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) {
    throw new Error(`${label} must be https`);
  }
  return base;
}
function cleanVar(v) {
  // Variables are substituted into the spoken template by the provider;
  // strip braces/control chars so order data cannot inject template syntax.
  return String(v ?? '').replace(/[{}<>&,]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
}
function talkifyPayload(order, env = {}) {
  const attempt = Math.max(1, Number(order.attempts) || 1);
  return {
    phone: String(order.phone || '').replace(/\D/g, ''),
    template: env.TALKIFY_TEMPLATE ||
      'আসসালামু আলাইকুম {{name}}, {{shop}} থেকে বলছি। আপনার অর্ডার {{product}} মোট {{amount}} টাকা। অর্ডার কনফার্ম করতে ১ চাপুন, বাতিল করতে ২ চাপুন।',
    variables: {
      name: cleanVar(order.customerName),
      product: cleanVar(order.product),
      amount: cleanVar(order.total),
      total: cleanVar(order.total),
      shop: cleanVar(env.SHOP_NAME || 'আমাদের দোকান'),
      orderId: cleanVar(order.id),
    },
    dtmfOptions: { '1': 'Confirm', '2': 'Cancel' },
    // Per-attempt externalId: Talkify dedupes on externalId, so reusing the
    // bare order id would make every retry return the original call instead
    // of dialling again.
    externalId: `${order.id}:attempt${attempt}`,
  };
}
// Map a Talkify call.completed webhook body to an internal result.
// Returns 'confirmed' | 'cancelled' | 'no_answer' | null (ignore event).
function mapTalkifyResult(body = {}) {
  const status = String(body.status || '').toUpperCase().replace(/[\s-]+/g, '_');
  const digit = body.dtmfPressed == null ? '' : String(body.dtmfPressed);
  const answered = status === 'COMPLETED';
  if (answered && digit === '1') return 'confirmed';
  if (answered && digit === '2') return 'cancelled';
  if (['NO_ANSWER', 'BUSY', 'FAILED', 'FAILURE', 'CANCELLED', 'CANCELED', 'REJECTED', 'UNREACHABLE', 'TIMEOUT', 'COMPLETED', 'ANSWERED'].includes(status)) {
    return 'no_answer'; // answered but pressed nothing also lands here
  }
  return null; // QUEUED / RINGING / IN_PROGRESS etc: not a final result
}
function parseExternalId(externalId) {
  const m = String(externalId || '').match(/^([A-Za-z0-9_-]{1,64}):attempt([1-9]\d*)$/);
  return m ? { orderId: m[1], attempt: Number(m[2]) } : null;
}
function orderIdFromExternalId(externalId) {
  const p = parseExternalId(externalId);
  return p ? p.orderId : String(externalId || '');
}

function infobipPayload(order, env = {}) {
  assertCallReady({ ...env, CALL_PROVIDER: 'infobip' });
  const from = String(env.INFOBIP_FROM_NUMBER || '').replace(/\D/g, '');
  const to = String(order.phone || '').replace(/\D/g, '');
  if (!/^8801[3-9]\d{8}$/.test(to)) throw new Error('destination is not a valid BD mobile number');
  const attempt = Math.max(1, Number(order.attempts) || 1);
  // cleanVar strips <>{}&, so order data cannot inject SSML/template
  // syntax or comma-pauses into the spoken text (Infobip text is SSML).
  const text = `আসসালামু আলাইকুম ${cleanVar(order.customerName)}। ${cleanVar(env.SHOP_NAME || 'আমাদের দোকান')} থেকে বলছি। ` +
    `আপনার অর্ডার ${cleanVar(order.product)} মোট ${cleanVar(Number(order.total) || 0)} টাকা। ` +
    'অর্ডার কনফার্ম করতে ১ চাপুন, বাতিল করতে ২ চাপুন।';
  return {
    messages: [{
      from,
      destinations: [{ to }],
      text: text.slice(0, 1400),
      language: String(env.INFOBIP_LANGUAGE || 'bn').trim().toLowerCase() || 'bn',
      maxDtmf: 1,
      dtmfTimeout: 10,
      validityPeriod: 30, // minutes: a stale order must not ring hours later
      // No Infobip-side retry object: app attempts + attempt binding own
      // retries; provider retries would conflict with both.
      // Delivery reports are unsigned and notifyUrl is URL-only, so a
      // per-attempt HMAC token rides in the query — never the secret.
      notifyUrl: `${publicBaseUrl(env)}/webhook/infobip?token=${infobipToken(env, order.id, attempt)}`,
      notifyContentType: 'application/json',
      notifyContentVersion: 1, // pinned to the flat report shape parsed below
      callbackData: `${order.id}:attempt${attempt}`,
    }],
  };
}

// Normalise an Infobip delivery-report webhook body to a list of reports.
// Shapes: {results:[...]}, a single report object, or nested voiceCall.
function infobipReports(body = {}) {
  const list = Array.isArray(body.results) ? body.results : [body];
  return list.filter(r => r && typeof r === 'object').map(r => {
    const vc = (r.voiceCall && typeof r.voiceCall === 'object') ? r.voiceCall : {};
    const digits = [r.dtmfCodes, r.dtmf, vc.dtmfCodes, vc.dtmf]
      .filter(v => v != null && String(v).trim() !== '').map(v => String(v).trim().replace(/#$/, ''));
    return {
      callbackData: r.callbackData ?? vc.callbackData ?? '',
      messageId: r.messageId ?? vc.messageId ?? '',
      to: String(r.to ?? vc.to ?? '').replace(/\D/g, ''),
      // Conflicting digit fields must never prefer '1'.
      dtmf: digits.length && digits.every(d => d === digits[0]) ? digits[0] : '',
      dtmfConflict: digits.length > 1 && !digits.every(d => d === digits[0]),
      statusName: String((r.status && r.status.name) || r.statusName || '').toUpperCase(),
      groupName: String((r.status && r.status.groupName) || r.groupName || '').toUpperCase(),
      errorName: String((r.error && r.error.name) || '').toUpperCase(),
    };
  });
}
// Map one normalised Infobip report to an internal result.
// Returns 'confirmed' | 'cancelled' | 'no_answer' | null (ignore, not final).
// Infobip sends several reports per message: PENDING_* and
// DELIVERED_TO_OPERATOR are intermediate and must not consume the result;
// only DELIVERED_TO_HANDSET is final for DTMF. Status CANCELLED means the
// call was cancelled at origination — only DTMF 2 cancels the order.
function mapInfobipResult(report = {}) {
  const name = report.statusName || '';
  if (/^PENDING/.test(name) || name === 'DELIVERED_TO_OPERATOR' || name === 'ACCEPTED') return null;
  if (name === 'DELIVERED_TO_HANDSET') {
    if (!report.dtmfConflict && report.dtmf === '1') return 'confirmed';
    if (!report.dtmfConflict && report.dtmf === '2') return 'cancelled';
    return 'no_answer'; // answered, pressed nothing/other/conflicting key
  }
  if (/^(UNDELIVERABLE|EXPIRED|REJECTED|FAILED|CANCELLED|CANCELED)/.test(name) ||
      /(NO_ANSWER|BUSY|UNREACHABLE)/.test(`${name} ${report.errorName || ''}`)) {
    return 'no_answer'; // terminal failure wins over any digit
  }
  return null; // unknown/non-final status: do not guess
}

function makeAdapters(env = process.env, log = console.log) {
  return {
    async placeCall(order, script) {
      const provider = assertCallReady(env); // no silent fallback, ever
      if (provider === 'infobip') {
        const r = await postJson(`${infobipBaseUrl(env)}/tts/3/advanced`, infobipPayload(order, env),
          { authorization: `App ${infobipKey(env)}`, accept: 'application/json' });
        // HTTP 200 can still carry a per-destination rejection (no credit,
        // bad sender, blocked route): inspect it or the order hangs.
        const msg = r && Array.isArray(r.messages) ? r.messages[0] : null;
        if (!msg) throw new Error('Infobip send response missing messages');
        const st = String((msg.status && (msg.status.name || msg.status.groupName)) || '').toUpperCase();
        if (/^(UNDELIVERABLE|REJECTED|EXPIRED|FAILED|CANCELLED)/.test(st)) {
          throw new Error(`Infobip rejected call: ${st}`);
        }
        return { ...r, id: msg.messageId || null, callId: msg.messageId || r.bulkId || null };
      }
      if (provider === 'mock') { log(`[mock-call] ${order.phone} order=${order.id}`); return { mock: true }; }
      const key = talkifyKey(env);
      if (provider === 'talkify') {
        if (!key) throw new Error('TALKIFY_API_KEY not set');
        const base = httpsBase(env.TALKIFY_API_BASE_URL, 'https://app.talkify.com.bd', 'TALKIFY_API_BASE_URL');
        return postJson(`${base}/api/v1/outbound/call`, talkifyPayload(order, env), { 'x-api-key': key });
      }
      return postJson(env.CALL_PROVIDER_URL, {
        to: order.phone, orderId: order.id, script,
        confirmDigit: '1', cancelDigit: '2',
        webhookUrl: env.PUBLIC_URL ? `${env.PUBLIC_URL.replace(/\/$/, '')}/webhook/call-result` : undefined,
      }, env.CALL_PROVIDER_KEY ? { authorization: `Bearer ${env.CALL_PROVIDER_KEY}` } : {});
    },
    async sendWhatsApp(order) {
      if (!env.WHATSAPP_API_URL) { log(`[mock-whatsapp] ${order.phone} order=${order.id} confirmed`); return { mock: true }; }
      return postJson(env.WHATSAPP_API_URL, {
        to: order.phone, type: 'template',
        template: env.WHATSAPP_TEMPLATE || 'order_confirmed',
        orderId: order.id, total: order.total,
      }, env.WHATSAPP_API_KEY ? { authorization: `Bearer ${env.WHATSAPP_API_KEY}` } : {});
    },
    async sendPurchase(order) {
      // Meta Conversions API. event_id = order id => dedupe with browser Pixel.
      if (!env.META_PIXEL_ID || !env.META_CAPI_TOKEN) { log(`[mock-purchase] order=${order.id} value=${order.total} BDT`); return { mock: true }; }
      return postJson(`https://graph.facebook.com/v21.0/${env.META_PIXEL_ID}/events?access_token=${encodeURIComponent(env.META_CAPI_TOKEN)}`, {
        data: [{
          event_name: 'Purchase', event_time: Math.floor(Date.now() / 1000),
          event_id: String(order.id), action_source: 'phone_call',
          user_data: { ph: [require('crypto').createHash('sha256').update(order.phone.replace(/\D/g, '')).digest('hex')] },
          custom_data: { currency: 'BDT', value: Number(order.total) || 0, order_id: String(order.id) },
        }],
      });
    },
  };
}
module.exports = { makeAdapters, postJson, talkifyKey, infobipKey, callProvider, assertCallReady, infobipConfigured, infobipSecret, infobipToken, talkifyPayload, mapTalkifyResult, orderIdFromExternalId, parseExternalId, infobipPayload, infobipReports, mapInfobipResult };
