const { ledgerFetch } = require('./helpers/ledger-fetch');
const assert = require('node:assert/strict');
const test = require('node:test');

process.env.JWT_SECRET = 'admin-wallet-test-secret';
process.env.ADMIN_PASSWORD = 'admin-wallet-test-password';
process.env.ADMIN_USER = 'test-admin';
process.env.KV_REST_API_URL = 'https://kv.test';
process.env.KV_REST_API_TOKEN = 'test-kv-token';

const { signJWT } = require('../api/_lib/auth');
const handler = require('../api/admin-user-wallet');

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

const source = {
  users: {
    legacy_user: {
      name: 'Legacy User',
      subscription_revenue_dn: 130,
      subscription_revenue_dn_daily: {
        '2026-08-08': 100,
        '2026-08-10': 10,
        '2026-08-11': 20,
      },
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
    _unmapped: { subscription_revenue_dn: 9999 },
  },
};

test('admin wallet shows unmigrated and migrated commission balances from daily data', async () => {
  const originalFetch = global.fetch;
  const store = new Map([
    ['nf_user_data:legacy_user', JSON.stringify({
      bonus_balance: 5,
      withdrawals: [{ amount: 20, status: 'approved' }, { amount: 10, status: 'pending' }],
    })],
    ['nf_user_data:migrated_user', JSON.stringify({
      bonus_balance: 105,
      balance_migrations: {
        commission_80_v1: {
          status: 'applied', effective_date: '2026-08-10', commission_rate: 0.8,
          historical_gross_income: 100,
        },
      },
      withdrawals: [{ amount: 20, status: 'approved' }, { amount: 10, status: 'pending' }],
    })],
    ['nf_admin_income_adjustment:legacy_user', JSON.stringify({ amount: -2 })],
    ['nf_admin_income_adjustment:migrated_user', JSON.stringify({ amount: -2 })],
  ]);
  let rawFetches = 0;
  global.fetch = async url => {
    const stringUrl = String(url);
    if (stringUrl.endsWith('/data.json')) {
      rawFetches += 1;
      return { ok: true, status: 200, json: async () => source };
    }
    const parsed = new URL(stringUrl);
    const path = decodeURIComponent(parsed.pathname);
    if (path.startsWith('/get/')) {
      return { ok: true, status: 200, json: async () => ({ result: store.get(path.slice(5)) ?? null }) };
    }
    throw new Error(`Unexpected request ${stringUrl}`);
  };
  global.fetch = ledgerFetch(global.fetch, typeof store !== 'undefined' ? store : new Map(), source);

  const token = signJWT({ user: 'test-admin' }, 60);
  const request = username => ({
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    query: { username },
  });

  try {
    const legacy = response();
    await handler(request('legacy_user'), legacy);
    assert.equal(legacy.statusCode, 200);
    assert.equal(legacy.body.commission_mode, 'commission_80_v1_daily');
    assert.equal(legacy.body.commission_income, 130);
    assert.equal(legacy.body.total_earned, 133);
    assert.equal(legacy.body.available_balance, 103);

    const migrated = response();
    await handler(request('migrated_user'), migrated);
    assert.equal(migrated.statusCode, 200);
    assert.equal(migrated.body.commission_mode, 'commission_80_v1');
    assert.equal(migrated.body.commission_income, 24);
    assert.equal(migrated.body.total_earned, 127);
    assert.equal(migrated.body.available_balance, 97);
    assert.equal(rawFetches, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('admin wallet refuses the system statistics bucket', async () => {
  const token = signJWT({ user: 'test-admin' }, 60);
  const res = response();
  await handler({
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    query: { username: '_unmapped' },
  }, res);
  assert.equal(res.statusCode, 400);
});
