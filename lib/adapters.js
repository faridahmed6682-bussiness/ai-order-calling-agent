'use strict';
// Provider adapters. Without env config everything runs in MOCK mode:
// no real call / WhatsApp / Meta event is sent, actions are logged only.
// Real telephony needs a paid BD provider account (e.g. Talkify Interactive
// Calls API) — set CALL_PROVIDER_URL + CALL_PROVIDER_KEY to enable.

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

function makeAdapters(env = process.env, log = console.log) {
  return {
    async placeCall(order, script) {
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
module.exports = { makeAdapters, postJson };
