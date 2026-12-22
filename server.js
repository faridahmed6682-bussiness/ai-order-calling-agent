'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createStore, normalizePhone, validPhone, callScript, applyResult, verifySignature, safeEqual } = require('./lib/core');
const { makeAdapters, callProvider, assertCallReady, infobipConfigured, infobipSecret, infobipToken, mapTalkifyResult, parseExternalId, infobipReports, mapInfobipResult } = require('./lib/adapters');

const env = process.env;
const store = createStore(env.DATA_FILE || path.join(__dirname, 'data', 'orders.json'));
const adapters = makeAdapters(env);
const MAX_ATTEMPTS = Number(env.MAX_CALL_ATTEMPTS || 3);

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function send(res, code, body, type = 'application/json') {
  const b = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'x-content-type-options': 'nosniff' });
  res.end(b);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 1e6) reject(new Error('too_large')); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function authed(req, url) {
  if (!env.API_KEY) return env.NODE_ENV !== 'production'; // fail-closed in production
  return safeEqual(req.headers['x-api-key'], env.API_KEY) || (url && safeEqual(url.searchParams.get('key'), env.API_KEY));
}
if (env.NODE_ENV === 'production' && (!env.API_KEY || !env.WEBHOOK_SECRET || env.API_KEY === 'change-me' || env.WEBHOOK_SECRET === 'change-me')) {
  console.error('FATAL: set strong API_KEY and WEBHOOK_SECRET in production'); process.exit(1);
}

async function runEffects(order, effects) {
  for (const e of effects) {
    try {
      if (e === 'whatsapp') { await adapters.sendWhatsApp(order); order.whatsappSent = true; }
      if (e === 'purchase') { await adapters.sendPurchase(order); order.purchaseSent = true; }
    } catch (err) { order.effectErrors = [...(order.effectErrors || []), `${e}: ${err.message}`].slice(-5); }
  }
  store.save();
}

async function startCall(order) {
  try { assertCallReady(env); } catch (err) {
    // Misconfiguration must not burn a call attempt without dialling.
    order.status = 'no_response';
    order.effectErrors = [...(order.effectErrors || []), `call: ${err.message}`].slice(-5);
    store.save(); return order;
  }
  order.status = 'calling'; order.attempts = (order.attempts || 0) + 1;
  order.lastCallAt = new Date().toISOString(); store.save();
  try {
    const r = await adapters.placeCall(order, callScript(order, env.SHOP_NAME));
    order.providerCallId = r.id || r.callId || (r.mock ? 'mock' : null);
  } catch (err) {
    order.status = 'no_response'; order.effectErrors = [...(order.effectErrors || []), `call: ${err.message}`].slice(-5);
  }
  store.save();
  return order;
}

function dashboard() {
  const counts = {};
  for (const o of store.data.orders) counts[o.status] = (counts[o.status] || 0) + 1;
  const rows = [...store.data.orders].reverse().map(o => `<div class="card">
    <b>#${esc(o.id)}</b> ${esc(o.customerName)} · ৳${esc(o.total)} · <span class="pill ${esc(o.status)}">${esc(o.status)}</span><br>
    <a href="tel:${esc(o.phone)}">${esc(o.phone)}</a> · ${esc(o.product || '')} · কল চেষ্টা ${o.attempts || 0}/${MAX_ATTEMPTS}
    ${(o.effectErrors || []).length ? `<div style="color:#b00020">⚠ ${esc(o.effectErrors[o.effectErrors.length - 1])}</div>` : ''}
    <div class="row">
      <button onclick="act('${esc(o.id)}','confirm')">✓ নিশ্চিত Confirm</button>
      <button onclick="act('${esc(o.id)}','cancel')">✕ বাতিল Cancel</button>
      <button onclick="act('${esc(o.id)}','retry')">↻ আবার কল Retry</button>
    </div></div>`).join('') || '<p>কোনো অর্ডার নেই।</p>';
  return `<!doctype html><html lang="bn"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI Order Calling Agent</title><style>
body{font-family:system-ui;margin:0 auto;max-width:640px;padding:12px;background:#f6f7f9}
.card{background:#fff;border-radius:12px;padding:12px;margin:10px 0;box-shadow:0 1px 4px #0002}
button{min-height:44px;border:0;border-radius:8px;padding:8px 10px;margin:4px 4px 0 0;background:#e8eefc}
.pill{padding:2px 8px;border-radius:99px;background:#eee}.confirmed{background:#c8f2d0}.cancelled{background:#f6caca}
.no_response{background:#e3d7f7}.calling,.pending{background:#ffe9b8}input{width:100%;min-height:44px;margin:4px 0;box-sizing:border-box}
</style><h2>📞 AI Order Calling Agent</h2>
<p>অপেক্ষমাণ ${counts.pending || 0} · কল চলছে ${counts.calling || 0} · নিশ্চিত ${counts.confirmed || 0} · বাতিল ${counts.cancelled || 0} · সাড়া নেই ${counts.no_response || 0}</p>
<div class="card"><b>নতুন অর্ডার (manual test)</b>
<input id="n" placeholder="নাম"><input id="p" placeholder="01XXXXXXXXX"><input id="pr" placeholder="পণ্য"><input id="t" placeholder="মোট টাকা" type="number">
<button onclick="create()">অর্ডার + অটো কল</button></div>${rows}
<script>
const key=localStorage.getItem('apiKey')||'';
async function req(u,m,b){const r=await fetch(u,{method:m,headers:{'content-type':'application/json','x-api-key':key},body:b?JSON.stringify(b):undefined});if(r.status===401){const k=prompt('API key');if(k){localStorage.setItem('apiKey',k);location.reload();}}return r;}
async function act(id,a){await req('/api/orders/'+encodeURIComponent(id)+'/'+a,'POST',{});location.reload();}
async function create(){await req('/api/orders','POST',{customerName:n.value,phone:p.value,product:pr.value,total:Number(t.value)});location.reload();}
</script></html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const raw = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : Buffer.alloc(0);
    const body = raw.length ? JSON.parse(raw.toString() || '{}') : {};

    if (req.method === 'GET' && url.pathname === '/') {
      if (!authed(req, url)) return send(res, 401, '<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><p>API key দিন:</p><input id=k type=password><button onclick="location=\'/?key=\'+encodeURIComponent(k.value)">Login</button>', 'text/html');
      return send(res, 200, dashboard(), 'text/html');
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      const provider = callProvider(env);
      return send(res, 200, { ok: true, mockCall: provider === 'mock', callProvider: provider, talkifyWebhook: !!env.TALKIFY_WEBHOOK_SECRET, infobipWebhook: !!infobipSecret(env), infobipConfigured: infobipConfigured(env) });
    }

    if (req.method === 'POST' && url.pathname === '/webhook/talkify') {
      // Talkify signs the raw body: X-Talkify-Signature = HMAC-SHA256 hex.
      // No secret => refuse (503) rather than accept unsigned results
      // that could fake a confirm/Purchase. No fallback to other secrets.
      if (!env.TALKIFY_WEBHOOK_SECRET) return send(res, 503, { error: 'webhook_secret_not_configured' });
      const sig = req.headers['x-talkify-signature'];
      if (!verifySignature(env.TALKIFY_WEBHOOK_SECRET, raw, sig)) return send(res, 401, { error: 'bad_signature' });
      const result = mapTalkifyResult(body);
      if (!result) return send(res, 200, { ok: true, ignored: true }); // QUEUED/RINGING etc.
      const parsed = parseExternalId(body.externalId);
      if (!parsed) return send(res, 400, { error: 'bad_external_id' });
      const order = store.data.orders.find(o => String(o.id) === parsed.orderId);
      if (!order) return send(res, 404, { error: 'order_not_found' });
      // Attempt binding: a replayed/stale-attempt result must not confirm
      // during a later retry.
      if (parsed.attempt !== (order.attempts || 0)) return send(res, 200, { ok: true, stale: true });
      const eventId = String(body.eventId || body.id || req.headers['x-talkify-delivery'] || req.headers['x-delivery-id'] ||
        `talkify:${body.externalId}:${body.status || ''}:${body.dtmfPressed ?? ''}`);
      if (store.data.processedEvents.includes(eventId)) return send(res, 200, { ok: true, duplicate: true });
      const { changed, effects } = applyResult(order, result);
      store.data.processedEvents.push(eventId); store.save();
      if (changed) await runEffects(order, effects);
      return send(res, 200, { ok: true, status: order.status });
    }

    if (req.method === 'POST' && url.pathname === '/webhook/infobip') {
      // Infobip delivery reports are unsigned and notifyUrl is URL-only,
      // so each call carries a per-attempt HMAC token (never the secret).
      // No/weak/reused secret => refuse (503) rather than accept reports
      // that could fake a confirm/Purchase. Live regardless of
      // CALL_PROVIDER so rollback never orphans in-flight confirms.
      if (!infobipSecret(env)) return send(res, 503, { error: 'webhook_secret_not_configured' });
      const token = url.searchParams.get('token') || req.headers['x-infobip-token'];
      const reports = infobipReports(body);
      const summary = { ok: true, processed: 0, ignored: 0, duplicate: 0, stale: 0, unknown: 0, unauthorized: 0, truncated: Math.max(0, reports.length - 100) };
      for (const report of reports.slice(0, 100)) {
        const parsed = parseExternalId(report.callbackData);
        if (!parsed || !safeEqual(token, infobipToken(env, parsed.orderId, parsed.attempt))) {
          summary.unauthorized++; continue;
        }
        const result = mapInfobipResult(report);
        if (!result) { summary.ignored++; continue; } // intermediate: idempotency NOT consumed
        const order = store.data.orders.find(o => String(o.id) === parsed.orderId);
        if (!order) { summary.unknown++; continue; }
        // Attempt + state binding: a stale/late report must not flip an
        // order that already left 'calling' for this attempt.
        if (parsed.attempt !== (order.attempts || 0) || order.status !== 'calling') { summary.stale++; continue; }
        if (report.to && report.to !== String(order.phone).replace(/\D/g, '')) { summary.unauthorized++; continue; }
        if (report.messageId && order.providerCallId && order.providerCallId !== 'mock' &&
            String(report.messageId) !== String(order.providerCallId)) { summary.unauthorized++; continue; }
        const eventId = `infobip:${report.messageId || report.callbackData}:${report.statusName}:${report.dtmf}`;
        if (store.data.processedEvents.includes(eventId)) { summary.duplicate++; continue; }
        const { changed, effects } = applyResult(order, result);
        store.data.processedEvents.push(eventId); store.save();
        summary.processed++;
        if (changed) await runEffects(order, effects);
      }
      const nothingAccepted = !summary.processed && !summary.ignored && !summary.duplicate && !summary.stale && !summary.unknown;
      if (summary.unauthorized && nothingAccepted) return send(res, 401, { error: 'bad_token' });
      return send(res, 200, summary);
    }

    if (req.method === 'POST' && url.pathname === '/webhook/call-result') {
      if (!verifySignature(env.WEBHOOK_SECRET, raw, req.headers['x-signature'])) return send(res, 401, { error: 'bad_signature' });
      const order = store.data.orders.find(o => String(o.id) === String(body.orderId));
      if (!order) return send(res, 404, { error: 'order_not_found' });
      const eventId = body.eventId || `${body.orderId}:attempt${order.attempts || 0}:${body.result || body.digit || ''}`;
      if (store.data.processedEvents.includes(eventId)) return send(res, 200, { ok: true, duplicate: true });
      const digit = body.digit == null ? null : String(body.digit);
      const result = body.result || (digit === '1' ? 'confirmed' : digit === '2' ? 'cancelled' : 'no_input');
      if (!['confirmed','cancelled','no_answer','no_input','failed'].includes(result)) return send(res, 400, { error: 'unknown_result' });
      const { changed, effects } = applyResult(order, result);
      store.data.processedEvents.push(eventId); store.save();
      if (changed) await runEffects(order, effects);
      return send(res, 200, { ok: true, status: order.status });
    }

    if (url.pathname.startsWith('/api/')) {
      if (!authed(req, url)) return send(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && url.pathname === '/api/orders') {
        const s = url.searchParams.get('status');
        return send(res, 200, { orders: store.data.orders.filter(o => !s || o.status === s) });
      }
      if (req.method === 'POST' && url.pathname === '/api/orders') {
        if (!validPhone(body.phone)) return send(res, 400, { error: 'invalid_bd_phone' });
        const id = body.id ? String(body.id) : crypto.randomUUID().slice(0, 8);
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return send(res, 400, { error: 'invalid_order_id' });
        if (store.data.orders.some(o => String(o.id) === id)) return send(res, 409, { error: 'duplicate_order_id' });
        const order = {
          id, customerName: String(body.customerName || ''), phone: normalizePhone(body.phone),
          product: String(body.product || ''), address: String(body.address || ''),
          total: Number(body.total) || 0, status: 'pending', attempts: 0,
          whatsappSent: false, purchaseSent: false, createdAt: new Date().toISOString(),
        };
        store.data.orders.push(order); store.save();
        await startCall(order);
        return send(res, 201, { order });
      }
      const m = url.pathname.match(/^\/api\/orders\/([^/]+)\/(confirm|cancel|retry|resend-effects)$/);
      if (req.method === 'POST' && m) {
        const order = store.data.orders.find(o => String(o.id) === decodeURIComponent(m[1]));
        if (!order) return send(res, 404, { error: 'order_not_found' });
        if (m[2] === 'resend-effects') {
          if (order.status !== 'confirmed') return send(res, 409, { error: 'not_confirmed' });
          const fx = []; if (!order.whatsappSent) fx.push('whatsapp'); if (!order.purchaseSent) fx.push('purchase');
          await runEffects(order, fx);
        } else if (m[2] === 'retry') {
          if (order.status === 'calling' && !body.force) return send(res, 409, { error: 'call_in_progress' });
          if (['confirmed', 'cancelled'].includes(order.status)) return send(res, 409, { error: 'already_final' });
          if ((order.attempts || 0) >= MAX_ATTEMPTS && !body.force) return send(res, 409, { error: 'max_attempts', max: MAX_ATTEMPTS });
          await startCall(order);
        } else {
          const { changed, effects } = applyResult(order, m[2] === 'confirm' ? 'confirmed' : 'cancelled');
          store.save();
          if (changed) await runEffects(order, effects);
          else if (order.status === 'confirmed') { const fx=[]; if(!order.whatsappSent)fx.push('whatsapp'); if(!order.purchaseSent)fx.push('purchase'); await runEffects(order, fx); }
        }
        return send(res, 200, { order });
      }
    }
    return send(res, 404, { error: 'not_found' });
  } catch (e) { return send(res, 500, { error: e.message }); }
});

if (require.main === module) { for (const o of store.data.orders) if (o.status === 'confirmed' && (!o.whatsappSent || !o.purchaseSent)) { const fx=[]; if(!o.whatsappSent)fx.push('whatsapp'); if(!o.purchaseSent)fx.push('purchase'); runEffects(o, fx); } server.listen(Number(env.PORT || 3000), () => console.log(`listening on ${env.PORT || 3000}`)); }
module.exports = { server, store };
