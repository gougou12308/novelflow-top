const { ledgerFetch } = require('./helpers/ledger-fetch');
const assert = require('node:assert/strict');
const test = require('node:test');

process.env.JWT_SECRET = 'admin-withdrawal-test-secret';
process.env.ADMIN_PASSWORD = 'admin-withdrawal-test-password';
process.env.ADMIN_USER = 'test-admin';
process.env.KV_REST_API_URL = 'https://kv.test';
process.env.KV_REST_API_TOKEN = 'test-kv-token';

const { signJWT } = require('../api/_lib/auth');
const handler = require('../api/admin-withdrawals');

function response() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    end() {},
  };
}

function jsonResponse(result, ok = true, status = 200) {
  return { ok, status, json: async () => ({ result }) };
}

function incomeSource() {
  return {
    users: {
      cons_espher: {
        name: 'Cons Espher',
        subscription_revenue_dn: 46.07,
        subscription_revenue_dn_daily: { '2026-08-09': 46.07 },
      },
      migrated_user: {
        name: 'Migrated User',
        subscription_revenue_dn: 130,
        subscription_revenue_dn_daily: {
          '2026-08-08': 100,
          '2026-08-10': 10,
          '2026-08-11': 20,
        },
      },
      _unmapped: {
        name: '_unmapped',
        subscription_revenue_dn: 9999,
        subscription_revenue_dn_daily: { '2026-08-09': 9999 },
      },
    },
  };
}

test('manual payout is authenticated, preserves user data, and is idempotent', async () => {
  const originalFetch = global.fetch;
  const store = new Map([
    ['nf_user_data:cons_espher', JSON.stringify({ profile: { locale: 'es' }, withdrawals: [] })],
  ]);

  global.fetch = async (url, options = {}) => {
    const stringUrl = String(url);
    if (stringUrl.endsWith('/data.json')) {
      return { ok: true, status: 200, json: async () => incomeSource() };
    }
    const parsed = new URL(stringUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parsed.pathname === '/' && options.method === 'POST') {
      const command = JSON.parse(String(options.body || '[]'));
      if (command[0] === 'SET') {
        const [, key, value, nx, ex, seconds] = command;
        assert.equal(nx, 'NX');
        assert.equal(ex, 'EX');
        assert.equal(seconds, 60);
        if (store.has(key)) return jsonResponse(null);
        store.set(key, value);
        return jsonResponse('OK');
      }
      if (command[0] === 'EVAL') {
        const key = command[3];
        const token = command[4];
        if (store.get(key) === token) store.delete(key);
        return jsonResponse(1);
      }
      throw new Error(`Unexpected command ${command[0]}`);
    }
    const command = parts[0];
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (command === 'get') return jsonResponse(store.get(key) ?? null);
    if (command === 'set') {
      if (parsed.searchParams.get('NX') === 'true' && store.has(key)) return jsonResponse(null);
      store.set(key, String(options.body ?? ''));
      return jsonResponse('OK');
    }
    if (command === 'del') {
      store.delete(key);
      return jsonResponse(1);
    }
    throw new Error(`Unexpected request ${stringUrl}`);
  };
  global.fetch = ledgerFetch(global.fetch, typeof store !== 'undefined' ? store : new Map(), incomeSource());

  const token = signJWT({ user: 'test-admin' }, 60);
  const request = {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: {
      action: 'manual_approve',
      username: 'cons_espher',
      amount: 20,
      note: 'Payout sent',
      idempotency_key: 'cons-espher-payout-20260724',
    },
    query: {},
  };

  try {
    const first = response();
    await handler(request, first);
    assert.equal(first.statusCode, 201);
    assert.equal(first.body.request.amount, 20);
    assert.equal(first.body.request.fee, 0);
    assert.equal(first.body.request.net_amount, 20);
    assert.equal(first.body.request.status, 'approved');
    assert.equal(first.body.balances.available_balance, 26.07);

    const saved = JSON.parse(store.get('nf_user_data:cons_espher'));
    assert.deepEqual(saved.profile, { locale: 'es' });
    assert.equal(saved.withdrawals.length, 1);

    const retry = response();
    await handler(request, retry);
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.idempotent, true);
    assert.equal(JSON.parse(store.get('nf_user_data:cons_espher')).withdrawals.length, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('manual payout applies the 80 percent rule for migrated wallets', async () => {
  const originalFetch = global.fetch;
  const migrated = {
    bonus_balance: 100,
    balance_migrations: {
      commission_80_v1: {
        status: 'applied',
        effective_date: '2026-08-10',
        commission_rate: 0.8,
        historical_gross_income: 100,
      },
    },
    withdrawals: [],
  };
  const store = new Map([
    ['nf_user_data:migrated_user', JSON.stringify(migrated)],
  ]);

  global.fetch = async (url, options = {}) => {
    const stringUrl = String(url);
    if (stringUrl.endsWith('/data.json')) {
      return { ok: true, status: 200, json: async () => incomeSource() };
    }
    const parsed = new URL(stringUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parsed.pathname === '/' && options.method === 'POST') {
      const command = JSON.parse(String(options.body || '[]'));
      if (command[0] === 'SET') {
        const [, key, value] = command;
        if (store.has(key)) return jsonResponse(null);
        store.set(key, value);
        return jsonResponse('OK');
      }
      if (command[0] === 'EVAL') return jsonResponse(1);
    }
    const command = parts[0];
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (command === 'get') return jsonResponse(store.get(key) ?? null);
    if (command === 'set') {
      store.set(key, String(options.body ?? ''));
      return jsonResponse('OK');
    }
    throw new Error(`Unexpected request ${stringUrl}`);
  };
  global.fetch = ledgerFetch(global.fetch, typeof store !== 'undefined' ? store : new Map(), incomeSource());

  const token = signJWT({ user: 'test-admin' }, 60);
  try {
    const res = response();
    await handler({
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: {
        action: 'manual_approve',
        username: 'migrated_user',
        amount: 125,
        idempotency_key: 'migrated-user-payout-20260810',
      },
      query: {},
    }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.available_balance, 124);
    assert.equal(JSON.parse(store.get('nf_user_data:migrated_user')).withdrawals.length, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('editing an approved withdrawal cannot exceed the verified wallet balance', async () => {
  const originalFetch = global.fetch;
  const store = new Map([
    ['nf_user_data:cons_espher', JSON.stringify({
      profile: { locale: 'es' },
      withdrawals: [{ id: 'wd_existing', amount: 20, status: 'approved', fee: 1, net_amount: 19 }],
    })],
  ]);

  global.fetch = async (url, options = {}) => {
    const stringUrl = String(url);
    if (stringUrl.endsWith('/data.json')) {
      return { ok: true, status: 200, json: async () => incomeSource() };
    }
    const parsed = new URL(stringUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parsed.pathname === '/' && options.method === 'POST') {
      const command = JSON.parse(String(options.body || '[]'));
      if (command[0] === 'SET') {
        const [, key, value, nx] = command;
        if (nx === 'NX' && store.has(key)) return jsonResponse(null);
        store.set(key, value);
        return jsonResponse('OK');
      }
      if (command[0] === 'EVAL') return jsonResponse(1);
    }
    const command = parts[0];
    const key = decodeURIComponent(parts.slice(1).join('/'));
    if (command === 'get') return jsonResponse(store.get(key) ?? null);
    if (command === 'set') {
      store.set(key, String(options.body ?? ''));
      return jsonResponse('OK');
    }
    throw new Error(`Unexpected request ${stringUrl}`);
  };
  global.fetch = ledgerFetch(global.fetch, typeof store !== 'undefined' ? store : new Map(), incomeSource());

  const token = signJWT({ user: 'test-admin' }, 60);
  try {
    const res = response();
    await handler({
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: { action: 'update', username: 'cons_espher', request_id: 'wd_existing', amount: 46.08 },
      query: {},
    }, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.max_editable_amount, 46.07);
    assert.equal(JSON.parse(store.get('nf_user_data:cons_espher')).withdrawals[0].amount, 20);
  } finally {
    global.fetch = originalFetch;
  }
});

test('manual payout rejects a signed non-admin token', async () => {
  const token = signJWT({ user: 'ordinary-user' }, 60);
  const res = response();
  await handler({ method: 'POST', headers: { authorization: `Bearer ${token}` }, body: {}, query: {} }, res);
  assert.equal(res.statusCode, 401);
});

test('manual payout refuses the system statistics bucket', async () => {
  const token = signJWT({ user: 'test-admin' }, 60);
  const res = response();
  await handler({
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: {
      action: 'manual_approve',
      username: '_unmapped',
      amount: 10,
      idempotency_key: 'unmapped-payout-20260810',
    },
    query: {},
  }, res);
  assert.equal(res.statusCode, 400);
});

test('manual payout never overwrites a wallet after a Redis read failure', async () => {
  const originalFetch = global.fetch;
  let walletWriteAttempted = false;
  global.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url));
    const pathname = decodeURIComponent(parsed.pathname);
    if (parsed.pathname === '/' && options.method === 'POST') {
      const command = JSON.parse(String(options.body || '[]'));
      if (command[0] === 'SET') return jsonResponse('OK');
      if (command[0] === 'EVAL') return jsonResponse(1);
    }
    if (pathname.startsWith('/get/nf_user_data:')) {
      return jsonResponse(null, false, 503);
    }
    if (pathname.startsWith('/set/nf_user_data:')) {
      walletWriteAttempted = true;
      return jsonResponse('OK');
    }
    throw new Error(`Unexpected request ${String(url)}`);
  };
  global.fetch = ledgerFetch(global.fetch, typeof store !== 'undefined' ? store : new Map(), incomeSource());

  const token = signJWT({ user: 'test-admin' }, 60);
  try {
    const res = response();
    await handler({
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: {
        action: 'manual_approve',
        username: 'cons_espher',
        amount: 20,
        idempotency_key: 'read-failure-payout-20260727',
      },
      query: {},
    }, res);
    assert.equal(res.statusCode, 502);
    assert.equal(walletWriteAttempted, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('manual payout reports failure when Redis does not acknowledge the write', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    const stringUrl = String(url);
    if (stringUrl.endsWith('/data.json')) {
      return { ok: true, status: 200, json: async () => incomeSource() };
    }
    const parsed = new URL(stringUrl);
    const pathname = decodeURIComponent(parsed.pathname);
    if (parsed.pathname === '/' && options.method === 'POST') {
      const command = JSON.parse(String(options.body || '[]'));
      if (command[0] === 'SET') return jsonResponse('OK');
      if (command[0] === 'EVAL') return jsonResponse(1);
    }
    if (pathname.startsWith('/get/nf_user_data:')) {
      return jsonResponse(JSON.stringify({ profile: { locale: 'es' }, withdrawals: [] }));
    }
    if (pathname.startsWith('/get/nf_admin_income_adjustment:')) return jsonResponse(null);
    if (pathname.startsWith('/set/nf_user_data:')) return jsonResponse(null, false, 503);
    throw new Error(`Unexpected request ${stringUrl}`);
  };
  global.fetch = ledgerFetch(global.fetch, typeof store !== 'undefined' ? store : new Map(), incomeSource());
  const normalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    if (String(options.body || '').includes('NF_USER_DATA_LOCKED_COMMIT_V1')) return jsonResponse(null, false, 503);
    return normalFetch(url, options);
  };

  const token = signJWT({ user: 'test-admin' }, 60);
  try {
    const res = response();
    await handler({
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: {
        action: 'manual_approve',
        username: 'cons_espher',
        amount: 20,
        idempotency_key: 'write-failure-payout-20260727',
      },
      query: {},
    }, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.error, 'Wallet storage is temporarily unavailable');
  } finally {
    global.fetch = originalFetch;
  }
});
