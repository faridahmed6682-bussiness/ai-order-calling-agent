'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const vm = require('vm');
const os = require('os');
const fs = require('fs');
const path = require('path');

// Unique per run: a fixed file/order id made the suite fail on rerun.
process.env.DATA_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aoc-dash-')), 'orders.json');
process.env.API_KEY = 'dash-test-key';
process.env.WEBHOOK_SECRET = 'dash-test-secret';
process.env.CALL_PROVIDER = 'mock';
const { dashboard, server } = require('../server');

function scriptOf(html) {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'dashboard has a script block');
  return m[1];
}

// Run the dashboard script in a fake browser and return the handles.
function runDashboard({ search = '', stored = {}, fetchImpl, promptImpl = () => null }) {
  const storage = { ...stored };
  const calls = { fetch: [], alerts: [], replaced: [], reloads: 0, prompts: 0 };
  const fields = {
    n: { value: 'Test' }, p: { value: '01712345678' },
    pr: { value: 'Guard' }, t: { value: '500' },
    createBtn: { disabled: false },
  };
  const sandbox = {
    URLSearchParams,
    localStorage: {
      getItem: k => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: k => { delete storage[k]; },
    },
    location: { search, pathname: '/', reload: () => { calls.reloads++; } },
    history: { replaceState: (a, b, url) => { calls.replaced.push(url); } },
    document: { getElementById: id => fields[id] },
    fetch: async (u, opts) => { calls.fetch.push({ u, opts }); return fetchImpl(u, opts, calls.fetch.length); },
    prompt: () => { calls.prompts++; return promptImpl(); },
    alert: msg => { calls.alerts.push(String(msg)); },
    confirm: () => true,
  };
  vm.createContext(sandbox);
  vm.runInContext(scriptOf(dashboard()), sandbox);
  return { sandbox, storage, calls, fields };
}

const ok201 = () => ({ ok: true, status: 201, json: async () => ({}) });

test('dashboard HTML handles URL ?key= (login redirect) and strips it', () => {
  const html = dashboard();
  assert.match(html, /URLSearchParams\(location\.search\)\.get\('key'\)/);
  assert.match(html, /history\.replaceState/);
  assert.match(html, /localStorage\.setItem\('apiKey',key\)/);
});

test('key from URL is persisted and sent as x-api-key on create', async () => {
  const { sandbox, storage, calls } = runDashboard({
    search: '?key=url-key-123', fetchImpl: ok201,
  });
  assert.equal(storage.apiKey, 'url-key-123');
  assert.deepEqual(calls.replaced, ['/']); // key removed from address bar
  await sandbox.create();
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].opts.headers['x-api-key'], 'url-key-123');
  assert.equal(calls.reloads, 1);
});

test('401 prompts once, saves new key, retries same request (no reload-loss)', async () => {
  const { sandbox, storage, calls } = runDashboard({
    stored: { apiKey: 'wrong' },
    fetchImpl: (u, opts, n) => (n === 1
      ? { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) }
      : ok201()),
    promptImpl: () => 'right-key',
  });
  await sandbox.create();
  assert.equal(calls.prompts, 1);
  assert.equal(storage.apiKey, 'right-key');
  assert.equal(calls.fetch.length, 2);
  assert.equal(calls.fetch[1].opts.headers['x-api-key'], 'right-key');
  assert.equal(calls.reloads, 1); // only after success
});

test('failure surfaces error, keeps form, does not reload', async () => {
  const { sandbox, calls, fields } = runDashboard({
    stored: { apiKey: 'k' },
    fetchImpl: () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_bd_phone' }) }),
  });
  await sandbox.create();
  assert.equal(calls.reloads, 0);
  assert.equal(fields.p.value, '01712345678'); // form not cleared
  assert.ok(calls.alerts.some(a => a.includes('invalid_bd_phone')));
  assert.equal(fields.createBtn.disabled, false); // button usable again
});

test('401 with no key entered: no retry, no reload, clear alert', async () => {
  const { sandbox, calls } = runDashboard({
    fetchImpl: () => ({ ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) }),
    promptImpl: () => null,
  });
  await sandbox.create();
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.reloads, 0);
  assert.ok(calls.alerts.length >= 1);
});

test('create sends a stable idempotency id; 409 = already created, no error alert loop', async () => {
  const { sandbox, calls } = runDashboard({
    stored: { apiKey: 'k' },
    fetchImpl: () => ({ ok: false, status: 409, json: async () => ({ error: 'duplicate_order_id' }) }),
  });
  await sandbox.create();
  const body = JSON.parse(calls.fetch[0].opts.body);
  assert.match(body.id, /^web-/);
  assert.equal(calls.reloads, 1);
  assert.ok(calls.alerts.some(a => a.includes('আগেই তৈরি')));
});

test('network throw: honest wording, no reload, form kept, same id on retry', async () => {
  let n = 0;
  const { sandbox, calls, fields } = runDashboard({
    stored: { apiKey: 'k' },
    fetchImpl: () => { n++; if (n === 1) throw new Error('down'); return ok201(); },
  });
  await sandbox.create();
  assert.equal(calls.reloads, 0);
  assert.equal(fields.p.value, '01712345678');
  assert.ok(calls.alerts.some(a => a.includes('হয়ে থাকতেও পারে')));
  await sandbox.create();
  const ids = calls.fetch.map(c => JSON.parse(c.opts.body).id);
  assert.equal(ids[0], ids[1]); // retry cannot duplicate the order/call
});

test('HTTP: ?key= login sets cookie, reload GET / stays in, /api/ stays header-only', async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const login = await fetch(base + '/?key=dash-test-key');
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^dash=\d+\.[a-f0-9]+$/);
    assert.ok(!cookie.includes('dash-test-key')); // HMAC, not the key
    assert.equal(login.headers.get('referrer-policy'), 'no-referrer');
    await login.text();

    const reload = await fetch(base + '/', { headers: { cookie } });
    assert.equal(reload.status, 200); // stripped-URL reload keeps dashboard
    assert.match(await reload.text(), /AI Order Calling Agent/);

    const anon = await fetch(base + '/');
    assert.equal(anon.status, 401);
    await anon.text();

    const forged = await fetch(base + '/', { headers: { cookie: 'dash=9999999999999.' + 'a'.repeat(64) } });
    assert.equal(forged.status, 401);
    await forged.text();
    const expired = await fetch(base + '/', { headers: { cookie: 'dash=1.' + 'a'.repeat(64) } });
    assert.equal(expired.status, 401);
    await expired.text();

    // Cookie alone must NOT authorize the API (CSRF guard).
    const apiCookieOnly = await fetch(base + '/api/orders', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ phone: '01712345678' }),
    });
    assert.equal(apiCookieOnly.status, 401);
    await apiCookieOnly.text();

    // Query key must NOT authorize the API either.
    const apiQuery = await fetch(base + '/api/orders?key=dash-test-key', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '01712345678' }),
    });
    assert.equal(apiQuery.status, 401);
    await apiQuery.text();

    // Header key + idempotency id: first creates, second 409s.
    const mk = () => fetch(base + '/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'dash-test-key' },
      body: JSON.stringify({ id: 'web-http-test-1', customerName: 'T', phone: '01712345678', product: 'G', total: 1 }),
    });
    const first = await mk(); assert.equal(first.status, 201); await first.text();
    const second = await mk(); assert.equal(second.status, 409); await second.text();
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('edited form after ambiguous network failure asks, then mints a new id', async () => {
  let n = 0;
  const { sandbox, calls, fields } = runDashboard({
    stored: { apiKey: 'k' },
    fetchImpl: () => { n++; if (n === 1) throw new Error('down'); return ok201(); },
  });
  await sandbox.create(); // network drop: order may exist server-side
  fields.p.value = '01812345678'; // operator edits the form
  await sandbox.create(); // confirm() stub says yes -> new id, not swallowed
  const ids = calls.fetch.map(c => JSON.parse(c.opts.body).id);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(JSON.parse(calls.fetch[1].opts.body).phone, '01812345678');
});
