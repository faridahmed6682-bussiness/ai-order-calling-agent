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
function send(res, code, body, type = 'application/json', extraHeaders = {}) {
  const b = type === 'application/json' ? JSON.stringify(body) : body;
  const headers = { 'content-type': type + '; charset=utf-8', 'x-content-type-options': 'nosniff', ...extraHeaders };
  if (type === 'text/html') { // dashboard/login carry PII and the key flow
    headers['cache-control'] = 'no-store';
    headers['referrer-policy'] = 'no-referrer';
  }
  res.writeHead(code, headers);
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
function authed(req, url, allowQueryKey = false) {
  if (!env.API_KEY) return env.NODE_ENV !== 'production'; // fail-closed in production
  if (safeEqual(req.headers['x-api-key'], env.API_KEY)) return true;
  // Query-string key only for the dashboard login navigation (GET /),
  // never for /api/ — URLs end up in logs/history.
  return allowQueryKey && !!url && safeEqual(url.searchParams.get('key'), env.API_KEY);
}
// After a correct ?key= login the dashboard strips the key from the URL,
// so a plain reload (GET /, no header possible) needs another credential:
// an HttpOnly cookie holding an HMAC of the API key (never the key itself),
// accepted ONLY for GET / — /api/ stays header-only, so no CSRF surface.
function dashCookieValue(expiresAt) {
  if (!env.API_KEY) return '';
  const mac = crypto.createHmac('sha256', env.WEBHOOK_SECRET || env.API_KEY)
    .update('dashboard:' + expiresAt + ':' + env.API_KEY).digest('hex');
  return expiresAt + '.' + mac;
}
function dashCookieAuthed(req) {
  if (!env.API_KEY) return false;
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)dash=(\d+)\.([a-f0-9]+)/);
  if (!m) return false;
  const expiresAt = Number(m[1]);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;
  return safeEqual(m[1] + '.' + m[2], dashCookieValue(expiresAt));
}
function dashCookieHeader(req) {
  const secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : '';
  return `dash=${dashCookieValue(Date.now() + 30 * 24 * 3600 * 1000)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}`;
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
      <button onclick="act('${esc(o.id)}','confirm',this)">✓ নিশ্চিত Confirm</button>
      <button onclick="act('${esc(o.id)}','cancel',this)">✕ বাতিল Cancel</button>
      <button onclick="act('${esc(o.id)}','retry',this)">↻ আবার কল Retry</button>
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
<button id="createBtn" onclick="create()">অর্ডার + অটো কল</button></div>${rows}
<script>
// Login redirects here as /?key=API_KEY. Take the key from the URL,
// persist it for API calls, then strip it from the address bar so it
// does not linger in history/screenshots.
let key='';
try{
  const q=new URLSearchParams(location.search).get('key');
  if(q&&q.trim()){
    key=q.trim();
    try{localStorage.setItem('apiKey',key);}catch(e){}
    // Strip even if storage failed (private mode): key must not stay
    // in the address bar/history.
    try{history.replaceState(null,'',location.pathname);}catch(e){}
  }
}catch(e){}
if(!key){try{key=localStorage.getItem('apiKey')||'';}catch(e){}}
async function req(u,m,b,retried,quiet409,netMsg){
  let r;
  try{
    r=await fetch(u,{method:m,headers:{'content-type':'application/json','x-api-key':key},body:b?JSON.stringify(b):undefined});
  }catch(e){
    alert(netMsg||'Network সমস্যা — অর্ডার তৈরি হয়ে থাকতেও পারে। আবার চাপার আগে তালিকায় দেখুন; একই ফর্ম আবার চাপলে duplicate হবে না।');
    return null;
  }
  if(r.status===401&&!retried){
    // Safe to retry the same request once: a 401 was rejected before
    // any order/call was created, so this cannot duplicate anything.
    const k=prompt('API key ভুল বা নেই। সঠিক API key দিন:');
    if(k&&k.trim()){
      key=k.trim();
      try{localStorage.setItem('apiKey',key);}catch(e){}
      return req(u,m,b,true,quiet409,netMsg);
    }
    alert('API key ছাড়া হবে না। সঠিক key দিয়ে আবার বাটনে চাপুন — ফর্মের লেখা মুছবে না।');
    return r;
  }
  if(r.status===401&&retried){
    // Prompted key was also wrong: drop it so it is not reused silently.
    key='';try{localStorage.removeItem('apiKey');}catch(e){}
  }
  if(!r.ok&&!(quiet409&&r.status===409)){
    let msg='';
    try{const j=await r.json();msg=j.error||'';}catch(e){}
    alert('হয়নি ('+r.status+(msg?' '+msg:'')+')। ফর্মের লেখা আছে — ঠিক করে আবার চাপুন।');
  }
  return r;
}
async function act(id,a,btn){
  if(btn)btn.disabled=true;
  const r=await req('/api/orders/'+encodeURIComponent(id)+'/'+a,'POST',{},false,false,
    'Network সমস্যা — কাজটা হয়ে থাকতেও পারে। পেজ refresh করে অবস্থা দেখুন, তারপর দরকার হলে আবার চাপুন।');
  if(r&&r.ok){location.reload();return;}
  if(btn)btn.disabled=false;
}
// One idempotency id per form attempt: kept across 401/network retries
// so the server 409s a duplicate instead of placing a second call.
let pendingId=null,pendingFp=null,pendingAmbiguous=false;
async function create(){
  const btn=document.getElementById('createBtn');
  const phone=document.getElementById('p').value.trim();
  if(!phone){alert('ফোন নম্বর দিন (01XXXXXXXXX)।');return;}
  const payload={
    customerName:document.getElementById('n').value.trim(),
    phone:phone,
    product:document.getElementById('pr').value.trim(),
    total:Number(document.getElementById('t').value)||0
  };
  const fp=JSON.stringify(payload);
  if(pendingId&&fp!==pendingFp&&pendingAmbiguous){
    // Previous attempt may already have created an order with the old
    // details; silently reusing its id would swallow this edited order.
    if(!confirm('আগের চেষ্টায় অর্ডার তৈরি হয়ে থাকতে পারে, আর ফর্ম বদলেছেন। বদলানো তথ্য দিয়ে নতুন অর্ডার পাঠাবেন?'))return;
    pendingId=null;pendingAmbiguous=false;
  }
  if(!pendingId)pendingId='web-'+Date.now().toString(36)+Math.random().toString(36).slice(2,10);
  pendingFp=fp;
  btn.disabled=true;
  let done=false;
  try{
    const r=await req('/api/orders','POST',{id:pendingId,...payload},false,true);
    if(!r||r.status>=500)pendingAmbiguous=true;
    if(r&&(r.ok||r.status===409)){
      done=true;pendingId=null;pendingFp=null;pendingAmbiguous=false;
      if(r.status===409){
        alert('এই অর্ডার আগেই তৈরি হয়েছে — duplicate কল যাবে না। তালিকা দেখুন।');
      }else{
        let note='অর্ডার তৈরি হয়েছে — কল যাচ্ছে। ফোনে ১=confirm, ২=cancel।';
        try{
          const j=await r.json();
          const o=j.order||{};
          const errs=o.effectErrors||[];
          if(o.status==='no_response'||errs.length)
            note='অর্ডার তৈরি হয়েছে, কিন্তু কল যায়নি ('+(errs[errs.length-1]||o.status)+')। তালিকায় error দেখুন।';
        }catch(e){}
        alert(note);
      }
      location.reload();
    }
  }finally{if(!done)btn.disabled=false;}
}
</script></html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const raw = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : Buffer.alloc(0);
    const body = raw.length ? JSON.parse(raw.toString() || '{}') : {};

    if (req.method === 'GET' && url.pathname === '/') {
      if (!authed(req, url, true) && !dashCookieAuthed(req)) return send(res, 401, '<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><p>API key দিন:</p><input id=k type=password onkeydown="if(event.key===\'Enter\')document.getElementById(\'b\').click()"><button id=b onclick="location=\'/?key=\'+encodeURIComponent(k.value.trim())">Login</button>', 'text/html');
      // Refresh the dashboard cookie so reloads after the key is
      // stripped from the URL stay logged in.
      const headers = env.API_KEY ? { 'set-cookie': dashCookieHeader(req) } : {};
      return send(res, 200, dashboard(), 'text/html', headers);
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
module.exports = { server, store, dashboard };
