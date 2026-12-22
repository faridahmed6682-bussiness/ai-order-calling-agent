'use strict';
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

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200).replace(/tk_[A-Za-z0-9_-]+/g, 'tk_***')}`);
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

function talkifyKey(env = {}) {
  const k = String(env.TALKIFY_API_KEY || env.CALL_PROVIDER_KEY || '').trim();
  if (k) return k;
  const api = String(env.API_KEY || '').trim();
  return api.startsWith('tk_') ? api : '';
}
function callProvider(env = {}) {
  if (talkifyKey(env)) return 'talkify';
  if (env.CALL_PROVIDER_URL) return 'generic';
  return 'mock';
}
function cleanVar(v) {
  // Variables are substituted into the spoken template by the provider;
  // strip braces/control chars so order data cannot inject template syntax.
  return String(v ?? '').replace(/[{}<>]/g, '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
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

function makeAdapters(env = process.env, log = console.log) {
  return {
    async placeCall(order, script) {
      const key = talkifyKey(env);
      if (key) {
        const base = String(env.TALKIFY_API_BASE_URL || 'https://app.talkify.com.bd').replace(/\/$/, '');
        if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error('TALKIFY_API_BASE_URL must be https');
        return postJson(`${base}/api/v1/outbound/call`, talkifyPayload(order, env), { 'x-api-key': key });
      }
      if (!env.CALL_PROVIDER_URL) { log(`[mock-call] ${order.phone} order=${order.id}`); return { mock: true }; }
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
module.exports = { makeAdapters, postJson, talkifyKey, callProvider, talkifyPayload, mapTalkifyResult, orderIdFromExternalId, parseExternalId };
