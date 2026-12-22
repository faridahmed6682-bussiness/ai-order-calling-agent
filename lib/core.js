'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATUSES = ['pending', 'calling', 'confirmed', 'cancelled', 'no_response'];

function createStore(file) {
  let data = { orders: [], processedEvents: [] };
  if (file && fs.existsSync(file)) {
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = { orders: [], processedEvents: [] }; }
  }
  if (!Array.isArray(data.orders)) data.orders = [];
  if (!Array.isArray(data.processedEvents)) data.processedEvents = [];
  function save() {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }
  return { data, save };
}

function normalizePhone(p) {
  const d = String(p || '').replace(/[^\d+]/g, '');
  if (/^01[3-9]\d{8}$/.test(d)) return '+88' + d;
  if (/^8801[3-9]\d{8}$/.test(d)) return '+' + d;
  if (/^\+8801[3-9]\d{8}$/.test(d)) return d;
  return d;
}
function validPhone(p) { return /^\+8801[3-9]\d{8}$/.test(normalizePhone(p)); }

function callScript(order, shop) {
  return `আসসালামু আলাইকুম, ${shop || 'আমাদের দোকান'} থেকে বলছি। আপনার অর্ডার ${order.product || ''} মোট ${order.total} টাকা। অর্ডার কনফার্ম করতে ১ চাপুন, বাতিল করতে ২ চাপুন।`;
}

// Pure state transition. Returns {changed, effects:[...]} effects executed by caller once.
function applyResult(order, result) {
  const effects = [];
  if (['confirmed', 'cancelled'].includes(order.status)) return { changed: false, effects, reason: 'already_final' };
  if (result === 'confirmed' || result === '1') {
    order.status = 'confirmed'; order.confirmedAt = new Date().toISOString();
    if (!order.whatsappSent) effects.push('whatsapp');
    if (!order.purchaseSent) effects.push('purchase');
  } else if (result === 'cancelled' || result === '2') {
    order.status = 'cancelled'; order.cancelledAt = new Date().toISOString();
    // Deliberately NO purchase effect on cancel.
  } else if (result === 'no_answer' || result === 'no_input' || result === 'failed') {
    order.status = 'no_response';
    order.nextRetryAt = new Date(Date.now() + Math.min(60, 5 * 2 ** Math.min(order.attempts || 0, 4)) * 60000).toISOString();
  } else return { changed: false, effects, reason: 'unknown_result' };
  order.updatedAt = new Date().toISOString();
  return { changed: true, effects };
}

function verifySignature(secret, rawBody, header) {
  if (!secret) return true; // dev/mock mode; README says set WEBHOOK_SECRET in production
  if (!header) return false;
  const given = String(header).replace(/^sha256=/, '');
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

module.exports = { STATUSES, createStore, normalizePhone, validPhone, callScript, applyResult, verifySignature, safeEqual };
