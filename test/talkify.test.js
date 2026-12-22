'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { talkifyKey, callProvider, talkifyPayload, mapTalkifyResult, orderIdFromExternalId, parseExternalId } = require('../lib/adapters');

const order = { id: 'abc123', customerName: 'রহিম {{evil}}', phone: '+8801712345678', product: 'Guard', total: 500, attempts: 2 };

test('talkify payload: phone without +, dtmf 1/2, per-attempt externalId', () => {
  const p = talkifyPayload(order, { SHOP_NAME: 'Munsi Store' });
  assert.equal(p.phone, '8801712345678');
  assert.deepEqual(p.dtmfOptions, { '1': 'Confirm', '2': 'Cancel' });
  assert.equal(p.externalId, 'abc123:attempt2');
  assert.equal(p.variables.amount, '500');
  assert.equal(p.variables.shop, 'Munsi Store');
  assert.ok(!p.variables.name.includes('{'), 'template braces stripped from variables');
  // retry must dial again, not dedupe to the original call
  assert.notEqual(talkifyPayload({ ...order, attempts: 3 }, {}).externalId, p.externalId);
});

test('key resolution: TALKIFY_API_KEY > CALL_PROVIDER_KEY > tk_ API_KEY', () => {
  assert.equal(talkifyKey({ TALKIFY_API_KEY: 'a', CALL_PROVIDER_KEY: 'b' }), 'a');
  assert.equal(talkifyKey({ CALL_PROVIDER_KEY: 'b' }), 'b');
  assert.equal(talkifyKey({ API_KEY: 'tk_live_x' }), 'tk_live_x');
  assert.equal(talkifyKey({ API_KEY: 'plain-dashboard-key' }), '');
  assert.equal(callProvider({}), 'mock');
  assert.equal(callProvider({ TALKIFY_API_KEY: 'a' }), 'talkify');
  assert.equal(callProvider({ CALL_PROVIDER_URL: 'https://x' }), 'generic');
});

test('webhook mapping: 1 confirm, 2 cancel, no-answer/no-key => no_response path', () => {
  assert.equal(mapTalkifyResult({ status: 'COMPLETED', dtmfPressed: '1' }), 'confirmed');
  assert.equal(mapTalkifyResult({ status: 'COMPLETED', dtmfPressed: '2' }), 'cancelled');
  assert.equal(mapTalkifyResult({ status: 'COMPLETED', dtmfPressed: null }), 'no_answer');
  assert.equal(mapTalkifyResult({ status: 'NO_ANSWER' }), 'no_answer');
  assert.equal(mapTalkifyResult({ status: 'BUSY' }), 'no_answer');
  assert.equal(mapTalkifyResult({ status: 'FAILED', dtmfPressed: '1' }), 'no_answer');
  assert.equal(mapTalkifyResult({ status: 'QUEUED' }), null);
  assert.equal(mapTalkifyResult({ status: 'RINGING' }), null);
});

test('externalId -> order id', () => {
  assert.equal(orderIdFromExternalId('abc123:attempt2'), 'abc123');
  assert.equal(orderIdFromExternalId('abc123'), 'abc123');
});

test('externalId strict parse (attempt binding)', () => {
  assert.deepEqual(parseExternalId('abc123:attempt2'), { orderId: 'abc123', attempt: 2 });
  assert.equal(parseExternalId('abc123'), null);
  assert.equal(parseExternalId('abc123:attempt01'), null);
  assert.equal(parseExternalId('abc123:attempt1:extra'), null);
});
