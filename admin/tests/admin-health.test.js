const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');

test('admin API responses are private and security headers are configured', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const apiRule = (vercel.headers || []).find(rule => rule.source === '/api/(.*)');
  const securityRule = (vercel.headers || []).find(rule => rule.source === '/(.*)');
  assert.ok(apiRule);
  assert.ok(apiRule.headers.some(header => header.key === 'Cache-Control' && header.value === 'private, no-store'));
  assert.ok(securityRule.headers.some(header => header.key === 'Strict-Transport-Security'));

  for (const file of ['api/admin-all-stats.js', 'api/admin-my-stats.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.match(source, /private, no-store/);
    assert.doesNotMatch(source, /s-maxage/);
  }
});

test('admin UI does not synthesize trends or embed external values in inline handlers', () => {
  const source = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.doesNotMatch(source, /map\(\(_,i\)=>i\+1\)/);
  assert.doesNotMatch(source, /onclick=['"]openDetail\(/);
  assert.doesNotMatch(source, /onclick=['"]wdAction\(/);
  assert.match(source, /data-wd-action=/);
  assert.match(source, /response\.ok/);
  assert.match(source, /toggleAdminMenu/);
  assert.doesNotMatch(source, /populateAnonDropdown/);
  assert.match(source, /closeAdminMenu\(\);exportCSV\(\)/);
  assert.match(source, /d\.wallet_status='unavailable'/);
  assert.match(source, /monitorData=null/);
});

test('admin and user wallet mutations share one distributed lock namespace', () => {
  const source = fs.readFileSync(path.join(ROOT, 'api/admin-withdrawals.js'), 'utf8');
  assert.match(source, /acquireWalletDataLock/);
  assert.match(source, /commitUserDataUnderLock/);
  assert.doesNotMatch(source, /nf_admin_withdrawal_lock/);
});

test('admin wallet labels separate cumulative rewards from withdrawals', () => {
  const apiSource = fs.readFileSync(path.join(ROOT, 'api/admin-user-wallet.js'), 'utf8');
  const uiSource = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(apiSource, /computeWallet/);
  const policySource = fs.readFileSync(path.join(ROOT, 'api/_lib/wallet-policy.js'), 'utf8');
  assert.match(policySource, /reward_income_total/);
  assert.match(policySource, /withdrawn_total/);
  assert.match(policySource, /withdrawable_balance/);
  assert.match(uiSource, /🎁 额外奖励/);
  assert.match(uiSource, /✅ 已提现/);
  assert.match(uiSource, /签到、活动等奖励余额，不含推广收益/);
  assert.match(uiSource, /历史结转/);
});

test('admin list and exports use settled earnings while exposing gross attribution separately', () => {
  const apiSource = fs.readFileSync(path.join(ROOT, 'api/admin-all-stats.js'), 'utf8');
  const uiSource = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(apiSource, /gross_promotion_income/);
  assert.match(uiSource, /settled_promotion_income/);
  assert.match(uiSource, /wallet\.promotion_income_total/);
  assert.match(uiSource, /Gross Attributed Earnings/);
  assert.match(uiSource, /带来总价值（100%）/);
  // The operator panel must not publish the historical payout rate.
  assert.doesNotMatch(uiSource, /100%[^\n]{0,40}80%/);
});

test('pipeline cache expires after the maximum stale window', async () => {
  const modulePath = require.resolve('../api/_lib/stats-data');
  delete require.cache[modulePath];
  const originalFetch = global.fetch;
  const originalNow = Date.now;
  let now = 1_000_000;
  let shouldFail = false;
  Date.now = () => now;
  global.fetch = async () => {
    if (shouldFail) throw new Error('upstream unavailable');
    return {
      ok: true,
      json: async () => ({ ad_ids: {}, by_promoter: {}, last_updated: '2026-07-27T00:00:00Z' }),
    };
  };

  try {
    const { getRawAdIdDetails: getAdIdDetails } = require('../api/_lib/stats-data');
    const fresh = await getAdIdDetails();
    assert.equal(fresh.last_updated, '2026-07-27T00:00:00Z');

    shouldFail = true;
    now += 6 * 60 * 1000;
    assert.equal((await getAdIdDetails()).last_updated, fresh.last_updated);

    now += 2 * 60 * 60 * 1000 + 1;
    assert.equal(await getAdIdDetails(), null);
  } finally {
    global.fetch = originalFetch;
    Date.now = originalNow;
    delete require.cache[modulePath];
  }
});

test('Redis helper rejects HTTP failures and malformed responses', async () => {
  const { fetchKvResult } = require('../api/_lib/kv-rest');
  const originalFetch = global.fetch;
  try {
    global.fetch = async () => ({ ok: false, status: 503, json: async () => ({ result: null }) });
    await assert.rejects(
      fetchKvResult('https://kv.test', 'token', '/get/test'),
      error => error && error.code === 'KV_UPSTREAM',
    );

    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
    await assert.rejects(
      fetchKvResult('https://kv.test', 'token', '/get/test'),
      error => error && error.code === 'KV_UPSTREAM',
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('core admin reads use fail-closed Redis paths', () => {
  const files = [
    'api/admin-all-stats.js',
    'api/admin-monitoring.js',
    'api/admin-equity-codes.js',
    'api/admin-user-wallet.js',
    'api/admin-withdrawals.js',
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.match(source, /KV_UPSTREAM|scanJsonValues|getJson|fetchKvResult/);
  }
  const detailSource = fs.readFileSync(path.join(ROOT, 'api/admin-my-stats.js'), 'utf8');
  assert.doesNotMatch(detailSource, /return res\.status\(200\)\.json\(\{[\s\S]*FATAL:/);
});
