const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ledgerFetch } = require('./helpers/ledger-fetch');
process.env.JWT_SECRET = 'unified-admin-test-secret';
process.env.ADMIN_PASSWORD = 'unified-admin-test-password';
process.env.ADMIN_USER = 'operator';
process.env.KV_REST_API_URL = 'https://kv.test';
process.env.KV_REST_API_TOKEN = 'test-only';
const { signJWT } = require('../api/_lib/auth');
const wallet = require('../api/admin-user-wallet');
const withdraw = require('../api/admin-withdrawals');
const stats = require('../api/_lib/stats-data');
const row = (amount, owner = null, channel = 'link') => ({ channel, media_source: channel, username: owner, username_canon: owner,
  stats: { dn_income: amount, pull_uv: 7, new_uv: 3 }, daily: [{ dt: '2026-11-08', dn_income: amount, pull_uv: 7, new_uv: 3 }] });
const snapshot = { date_range: { from: '2026-02-01', to: '2026-11-08' },
  by_promoter: { dras: { links: ['old'] } }, ad_ids: { old: row(1, 'dras'), link: row(89.59), '6065': row(0, null, 'code'), second: row(50) } };
function response() { return { statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; }, end() {} }; }
async function invoke(handler, method, username, body = {}) {
  const res = response();
  await handler({ method, query: { username }, body: { username, ...body }, headers: { authorization: `Bearer ${signJWT({ user: 'operator' }, 60)}` } }, res);
  return res;
}
let originalFetch, store;
test.beforeEach(() => {
  originalFetch = global.fetch;
  store = new Map([
    ['nf_user_data:dras', JSON.stringify({ bonus_balance: 0, withdrawals: [{ id: 'paid', amount: 35, status: 'approved' }, { id: 'pending', amount: 20, status: 'pending' }] })],
    ['nf_user_data:second', JSON.stringify({ bonus_balance: 0, withdrawals: [] })],
    ['nf_subs', { code: JSON.stringify({ discordUsername: 'dras', code: '6065', linkId: 'link', status: 'completed' }), other: JSON.stringify({ discordUsername: 'second', linkId: 'second' }) }],
    ['nf_recovered_income:dras', JSON.stringify({ total: 32.26, daily: { '2026-10-22': 32.26 }, assets: [{ ad_id: 'link', dn_income: 32.26 }] })],
  ]);
  global.fetch = ledgerFetch(async url => {
    const u = String(url);
    if (u.endsWith('/ad_id_details.json')) return { ok: true, json: async () => snapshot };
    assert.ok(!u.endsWith('/data.json'), 'Old aggregate source must not be used');
    const parts = new URL(u).pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] === 'get') return { ok: true, json: async () => ({ result: store.get(parts.slice(1).join('/')) ?? null }) };
    throw new Error(`Unexpected request: ${u}`);
  }, store);
});
test.afterEach(() => { global.fetch = originalFetch; });

test('admin wallet and attribution use the shared ledger for unrelated accounts and old recovery is not added', async () => {
  for (const [name, gross, earned] of [['dras', 90.59, 72.47], ['second', 50, 40]]) {
    const result = await invoke(wallet, 'GET', name);
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.equal(result.body.source_total_dn_income, gross);
    assert.equal(result.body.total_earned, earned);
    assert.equal(result.body.reconciliation_required, false);
  }
  const report = await stats.getAdIdDetails();
  assert.equal(report.by_promoter.dras.total_dn, 90.59);
  const profile = require('../api/_lib/commission-policy').buildIncomeProfile(await stats.getDashboardData(), 'dras');
  const merged = require('../api/_lib/recovered-income').applyRecoveredIncome(profile, { daily: { '2026-10-22': 32.26 }, total: 32.26, assets: [] });
  assert.equal(merged.grossTotal, 90.59);
});

test('approval consumes the existing hold once and repeated manual payout is idempotent', async () => {
  const approved = await invoke(withdraw, 'POST', 'dras', { action: 'approve', request_id: 'pending' });
  assert.equal(approved.statusCode, 200, JSON.stringify(approved.body));
  assert.equal((await invoke(wallet, 'GET', 'dras')).body.available_balance, 17.47);
  const body = { action: 'manual_approve', amount: 10, idempotency_key: 'unified-admin-manual-payout-001' };
  assert.equal((await invoke(withdraw, 'POST', 'dras', body)).statusCode, 201);
  const repeat = await invoke(withdraw, 'POST', 'dras', body);
  assert.equal(repeat.statusCode, 200); assert.equal(repeat.body.idempotent, true);
  assert.equal((await invoke(wallet, 'GET', 'dras')).body.available_balance, 7.47);
  assert.equal(JSON.parse(store.get('nf_user_data:dras')).withdrawals.length, 3);
});

test('another account claiming the asset blocks approval and never restores a stale recovery amount', async () => {
  store.get('nf_subs').rival = JSON.stringify({ discordUsername: 'rival', linkId: 'link' });
  const before = store.get('nf_user_data:dras');
  const result = await invoke(withdraw, 'POST', 'dras', { action: 'approve', request_id: 'pending' });
  assert.equal(result.statusCode, 409);
  assert.equal(result.body.code, 'INCOME_RECONCILIATION_REQUIRED');
  assert.ok(result.body.reconciliation_reasons.includes('asset_conflict:link'));
  assert.equal(store.get('nf_user_data:dras'), before);
});

test('a dashboard wallet lock blocks admin changes, and a lost lock cannot commit', async () => {
  const before = store.get('nf_user_data:dras');
  store.set('nf_user_data_lock:v2:dras', 'dashboard-held-lock');
  const busy = await invoke(withdraw, 'POST', 'dras', { action: 'approve', request_id: 'pending' });
  assert.equal(busy.statusCode, 409); assert.equal(busy.body.code, 'WALLET_BUSY');
  assert.equal(store.get('nf_user_data:dras'), before);
  store.delete('nf_user_data_lock:v2:dras');
  const normal = global.fetch;
  global.fetch = async (url, options = {}) => {
    if (String(options.body || '').includes('NF_USER_DATA_LOCKED_COMMIT_V1')) store.set('nf_user_data_lock:v2:dras', 'replacement-lock');
    return normal(url, options);
  };
  const lost = await invoke(withdraw, 'POST', 'dras', { action: 'approve', request_id: 'pending' });
  assert.equal(lost.statusCode, 409); assert.equal(lost.body.code, 'USER_DATA_LOCK_LOST');
  assert.equal(store.get('nf_user_data:dras'), before);
});

test('corrupt withdrawal history is never replaced with an empty list', async () => {
  const before = JSON.stringify({ withdrawals: 'broken', bonus_balance: 100 }); store.set('nf_user_data:dras', before);
  assert.equal((await invoke(withdraw, 'POST', 'dras', { action: 'manual_approve', amount: 10, idempotency_key: 'corrupt-withdrawal-test-001' })).statusCode, 502);
  assert.equal(store.get('nf_user_data:dras'), before);
});

test('shared financial and identity files match the recorded dashboard module hashes', () => {
  const root = path.resolve(__dirname, '../api/_lib/dashboard-shared');
  for (const [file, hash] of Object.entries(require(path.join(root, 'manifest.json')))) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex'), hash, file);
  }
});

test('legacy spelling review does not switch healthy commission income from 80 percent to gross', async () => {
  store.set('nf_user_data:DRAS', JSON.stringify({ bonus_balance: 0, withdrawals: [] }));
  const result = await invoke(wallet, 'GET', 'dras');
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.total_earned, 72.47);
  assert.equal(result.body.available_balance, 17.47);
  assert.equal(result.body.review_required, true);
  assert.ok(result.body.review_reasons.includes('wallet_identity_conflict'));
});

test('an unrelated spelling cannot display or settle another account income', async () => {
  store.set('nf_user_data:dr.as', JSON.stringify({ bonus_balance: 0, withdrawals: [] }));
  // The trusted source remains dras; a separate credential is not merged into it.
  store.get('nf_subs').other = JSON.stringify({ discordUsername: 'dr.as', linkId: 'second' });
  const own = await invoke(wallet, 'GET', 'dr.as');
  assert.equal(own.statusCode, 200);
  assert.equal(own.body.source_total_dn_income, 50);
  assert.equal(own.body.total_earned, 40);
  assert.equal((await invoke(wallet, 'GET', 'dras')).body.total_earned, 72.47);
});
