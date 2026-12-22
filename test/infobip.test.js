'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { callProvider, assertCallReady, infobipConfigured, infobipToken, infobipPayload, infobipReports, mapInfobipResult, parseExternalId } = require('../lib/adapters');
const { applyResult } = require('../lib/core');

const order = { id: 'abc123', customerName: 'রহিম <speak>evil</speak>', phone: '+8801712345678', product: 'Guard, Deluxe', total: 500, attempts: 2 };
const env = {
  SHOP_NAME: 'Munsi Store',
  INFOBIP_API_KEY: 'ib-test-key',
  INFOBIP_BASE_URL: 'https://xxxxx.api.infobip.com',
  INFOBIP_FROM_NUMBER: '+8809600000000',
  PUBLIC_URL: 'https://ai-order-calling-agent.onrender.com/',
  INFOBIP_WEBHOOK_SECRET: 'test-secret-value-at-least-32-chars!!',
};

test('infobip payload: advanced voice, dtmf capture, per-attempt token+callbackData', () => {
  const p = infobipPayload(order, env);
  assert.equal(p.messages.length, 1);
  const m = p.messages[0];
  assert.equal(m.from, '8809600000000');
  assert.deepEqual(m.destinations, [{ to: '8801712345678' }]);
  assert.equal(m.maxDtmf, 1);
  assert.equal(m.dtmfTimeout, 10);
  assert.equal(m.language, 'bn');
  assert.equal(m.validityPeriod, 30);
  assert.equal(m.notifyContentVersion, 1);
  assert.equal(m.retry, undefined, 'no provider-side retry');
  assert.match(m.text, /১ চাপুন/);
  assert.match(m.text, /২ চাপুন/);
  assert.ok(!m.text.includes('<'), 'SSML angle brackets stripped from order data');
  assert.ok(!m.text.includes('Guard,'), 'commas stripped (TTS pause injection)');
  assert.equal(m.callbackData, 'abc123:attempt2');
  assert.deepEqual(parseExternalId(m.callbackData), { orderId: 'abc123', attempt: 2 });
  assert.ok(m.notifyUrl.startsWith('https://ai-order-calling-agent.onrender.com/webhook/infobip?token='));
  assert.ok(!m.notifyUrl.includes(env.INFOBIP_WEBHOOK_SECRET), 'secret itself never in notifyUrl');
  assert.ok(m.notifyUrl.includes(infobipToken(env, 'abc123', 2)));
  assert.notEqual(infobipPayload({ ...order, attempts: 3 }, env).messages[0].callbackData, m.callbackData);
  assert.notEqual(infobipToken(env, 'abc123', 3), infobipToken(env, 'abc123', 2), 'token bound to attempt');
});

test('infobip config fails closed before dialling when anything is missing/weak/hostile', () => {
  for (const patch of [
    { INFOBIP_API_KEY: '' }, { INFOBIP_FROM_NUMBER: '' }, { PUBLIC_URL: '' },
    { INFOBIP_WEBHOOK_SECRET: '' }, { INFOBIP_WEBHOOK_SECRET: 'short' },
    { INFOBIP_BASE_URL: '' }, { INFOBIP_BASE_URL: 'https://evil.example.com' },
    { INFOBIP_BASE_URL: 'http://xxxxx.api.infobip.com' },
    { INFOBIP_LANGUAGE: 'not a language!' },
  ]) {
    assert.throws(() => infobipPayload(order, { ...env, ...patch }), /INFOBIP|PUBLIC_URL/, JSON.stringify(patch));
    assert.equal(infobipConfigured({ ...env, ...patch }), false, JSON.stringify(patch));
  }
  assert.equal(infobipConfigured(env), true);
  // secret reused as another credential is refused
  assert.equal(infobipConfigured({ ...env, API_KEY: env.INFOBIP_WEBHOOK_SECRET }), false);
});

test('provider selection: explicit wins, unset keeps old behaviour, typo refuses', () => {
  // Both keys present (the live Render shape): unset must stay Talkify.
  assert.equal(callProvider({ API_KEY: 'tk_live_x', INFOBIP_API_KEY: 'ib' }), 'talkify');
  // Only an Infobip key: still NOT infobip until explicitly chosen.
  assert.equal(callProvider({ INFOBIP_API_KEY: 'ib' }), 'mock');
  assert.equal(callProvider({ CALL_PROVIDER: 'infobip', API_KEY: 'tk_live_x', INFOBIP_API_KEY: 'ib' }), 'infobip');
  assert.equal(callProvider({ CALL_PROVIDER: ' Infobip ' }), 'infobip');
  assert.equal(callProvider({ CALL_PROVIDER: 'talkify', INFOBIP_API_KEY: 'ib' }), 'talkify');
  assert.equal(callProvider({ CALL_PROVIDER: 'mock', INFOBIP_API_KEY: 'ib' }), 'mock');
  assert.equal(callProvider({ CALL_PROVIDER: 'infobp' }), 'invalid');
  assert.throws(() => assertCallReady({ CALL_PROVIDER: 'infobp' }), /CALL_PROVIDER invalid/);
  assert.throws(() => assertCallReady({ CALL_PROVIDER: 'talkify', INFOBIP_API_KEY: 'ib' }), /TALKIFY_API_KEY/);
  assert.throws(() => assertCallReady({ CALL_PROVIDER: 'infobip', API_KEY: 'tk_live_x' }), /INFOBIP/);
});

test('delivery report mapping: only final handset DTMF confirms/cancels', () => {
  const final = { groupName: 'DELIVERED', statusName: 'DELIVERED_TO_HANDSET', errorName: 'VOICE_ANSWERED' };
  assert.equal(mapInfobipResult({ ...final, dtmf: '1' }), 'confirmed');
  assert.equal(mapInfobipResult({ ...final, dtmf: '2' }), 'cancelled');
  assert.equal(mapInfobipResult({ ...final, dtmf: '' }), 'no_answer');
  assert.equal(mapInfobipResult({ ...final, dtmf: '9' }), 'no_answer');
  assert.equal(mapInfobipResult({ ...final, dtmf: '12' }), 'no_answer');
  assert.equal(mapInfobipResult({ ...final, dtmf: '1', dtmfConflict: true }), 'no_answer');
  // Intermediate reports are ignored, never consume the result.
  assert.equal(mapInfobipResult({ groupName: 'PENDING', statusName: 'PENDING_ENROUTE', dtmf: '' }), null);
  assert.equal(mapInfobipResult({ groupName: 'DELIVERED', statusName: 'DELIVERED_TO_OPERATOR', dtmf: '' }), null);
  assert.equal(mapInfobipResult({ groupName: 'DELIVERED', statusName: 'DELIVERED_TO_OPERATOR', dtmf: '1' }), null);
  // Terminal failure wins over any digit; call-CANCELLED is not customer-cancel.
  assert.equal(mapInfobipResult({ groupName: 'UNDELIVERABLE', statusName: 'UNDELIVERABLE', dtmf: '1' }), 'no_answer');
  assert.equal(mapInfobipResult({ groupName: 'EXPIRED', statusName: 'EXPIRED', dtmf: '1' }), 'no_answer');
  assert.equal(mapInfobipResult({ groupName: 'REJECTED', statusName: 'REJECTED', dtmf: '2' }), 'no_answer');
  assert.equal(mapInfobipResult({ groupName: 'UNDELIVERABLE', statusName: 'CANCELLED', dtmf: '' }), 'no_answer');
  assert.equal(mapInfobipResult({ groupName: '', statusName: '', dtmf: '1' }), null);
});

test('report normalisation: results[], nested voiceCall, conflicting digits', () => {
  const [a] = infobipReports({ results: [{
    bulkId: 'b1', messageId: 'm1', to: '8801712345678', callbackData: 'abc123:attempt2', dtmfCodes: '1',
    status: { groupName: 'DELIVERED', name: 'DELIVERED_TO_HANDSET' },
    error: { name: 'VOICE_ANSWERED' },
  }] });
  assert.equal(a.to, '8801712345678');
  assert.equal(mapInfobipResult(a), 'confirmed');
  const [b] = infobipReports({ callbackData: 'abc123:attempt2', dtmfCodes: '1', dtmf: '2',
    status: { groupName: 'DELIVERED', name: 'DELIVERED_TO_HANDSET' } });
  assert.equal(b.dtmfConflict, true);
  assert.equal(mapInfobipResult(b), 'no_answer');
});

test('infobip cancel path produces NO purchase effect', () => {
  const o = { id: 'abc123', status: 'calling', attempts: 2, total: 500, whatsappSent: false, purchaseSent: false };
  const result = mapInfobipResult({ statusName: 'DELIVERED_TO_HANDSET', dtmf: '2' });
  const r = applyResult(o, result);
  assert.equal(o.status, 'cancelled');
  assert.deepEqual(r.effects, []);
});
