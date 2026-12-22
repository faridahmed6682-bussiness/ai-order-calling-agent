'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { applyResult, validPhone, normalizePhone, verifySignature, callScript } = require('../lib/core');

const base = () => ({ id: '1', status: 'calling', attempts: 1, total: 500, whatsappSent: false, purchaseSent: false });

test('confirm (1) => confirmed + whatsapp + purchase effects', () => {
  const o = base(); const r = applyResult(o, '1');
  assert.equal(o.status, 'confirmed'); assert.deepEqual(r.effects, ['whatsapp', 'purchase']);
});
test('cancel (2) => cancelled, NO purchase effect', () => {
  const o = base(); const r = applyResult(o, '2');
  assert.equal(o.status, 'cancelled'); assert.deepEqual(r.effects, []);
});
test('no answer / no input => no_response with retry time', () => {
  for (const x of ['no_answer', 'no_input']) { const o = base(); applyResult(o, x); assert.equal(o.status, 'no_response'); assert.ok(o.nextRetryAt); }
});
test('final order cannot change again (duplicate webhook safe)', () => {
  const o = base(); applyResult(o, 'confirmed');
  const r = applyResult(o, 'cancelled');
  assert.equal(o.status, 'confirmed'); assert.equal(r.changed, false);
});
test('purchase/whatsapp not re-sent if already sent', () => {
  const o = { ...base(), whatsappSent: true, purchaseSent: true };
  assert.deepEqual(applyResult(o, 'confirmed').effects, []);
});
test('BD phone validation/normalization', () => {
  assert.equal(normalizePhone('01712345678'), '+8801712345678');
  assert.ok(validPhone('01812345678')); assert.ok(!validPhone('01212345678')); assert.ok(!validPhone('123'));
});
test('webhook HMAC signature', () => {
  const raw = Buffer.from('{"a":1}');
  const sig = crypto.createHmac('sha256', 's').update(raw).digest('hex');
  assert.ok(verifySignature('s', raw, 'sha256=' + sig));
  assert.ok(!verifySignature('s', raw, 'sha256=deadbeef'));
  assert.ok(!verifySignature('s', raw, undefined));
});
test('script says press 1 confirm, 2 cancel in Bengali', () => {
  const s = callScript({ product: 'x', total: 100 }, 'Munsi Store');
  assert.match(s, /১ চাপুন/); assert.match(s, /২ চাপুন/);
});
