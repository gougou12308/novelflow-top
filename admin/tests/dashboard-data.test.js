const assert = require('node:assert/strict');
const test = require('node:test');
const { ledgerFetch } = require('./helpers/ledger-fetch');
process.env.KV_REST_API_URL = 'https://kv.test';
process.env.KV_REST_API_TOKEN = 'test-only';
test('report snapshot is cached while server ownership is refreshed on each wallet request', async () => {
  const modulePath = require.resolve('../api/_lib/stats-data'); delete require.cache[modulePath];
  const original = global.fetch, store = new Map(); let calls = 0;
  global.fetch = ledgerFetch(async url => {
    assert.match(String(url), /ad_id_details.json$/); calls++;
    return { ok: true, status: 200, json: async () => ({
      date_range: { from: '2026-02-01', to: '2026-11-08' }, by_promoter: {}, ad_ids: { link: { channel: 'link', stats: { dn_income: 10 }, daily: [{ dt: '2026-11-08', dn_income: 10 }] } },
    }) };
  }, store);
  try {
    const { getDashboardData } = require('../api/_lib/stats-data');
    assert.deepEqual((await getDashboardData()).users, {});
    store.set('nf_subs', { code: JSON.stringify({ discordUsername: 'member', linkId: 'link' }) });
    const next = await getDashboardData();
    assert.equal(next.users.member.subscription_revenue_dn, 10);
    assert.equal(calls, 1);
  } finally { global.fetch = original; delete require.cache[modulePath]; }
});
