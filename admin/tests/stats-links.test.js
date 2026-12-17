const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('admin stats never fabricate a promotion URL from linkId', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../api/admin-my-stats.js'),
    'utf8',
  );
  assert.equal(
    source.includes('s.novelflow.top'),
    false,
    'admin-my-stats.js must return null when the real promotion link is missing',
  );
});

test('daily income keeps independent daily amounts and builds a display running total', () => {
  const { buildDailyIncome } = require('../api/_lib/stats-data');
  assert.deepEqual(buildDailyIncome({
    '2026-07-23': { income_dn: 10, visits: 4, new_users: 1 },
    '2026-07-24': { income_dn: 13.4, visits: 6, new_users: 2 },
    '2026-07-25': { income_dn: 13.4, visits: 0, new_users: 0 },
  }), [
    { date: '2026-07-23', income: 10, cumulative_income: 10, visits: 4, new_users: 1 },
    { date: '2026-07-24', income: 13.4, cumulative_income: 23.4, visits: 6, new_users: 2 },
    { date: '2026-07-25', income: 13.4, cumulative_income: 36.8, visits: 0, new_users: 0 },
  ]);
});

test('admin policy income applies 80 percent on and after 2026-08-10', () => {
  const { policyIncomeFromAggregate } = require('../api/_lib/stats-data');
  assert.deepEqual(policyIncomeFromAggregate({
    '2026-08-09': { income_dn: 100 },
    '2026-08-10': { income_dn: 10 },
    '2026-08-11': { income_dn: 20 },
  }), {
    gross: 130,
    credited: 124,
    historical_gross: 100,
    post_cutoff_gross: 30,
    post_cutoff_credited: 24,
    complete: true,
  });
});

test('admin aggregation deduplicates repeated submissions and includes invite assets', () => {
  const { buildAdminAggregation, buildAdIdLookupForUser } = require('../api/_lib/stats-data');
  const data = { by_promoter: { alice: { links: ['link', 'link'], codes: ['123'], invites: ['123'] } }, ad_ids: {
    link: { username_canon: 'alice', channel: 'link', stats: { new_uv: 2 } },
    '123': { username_canon: 'alice', channel: 'code', stats: { new_uv: 3 } },
    'invite:123': { username_canon: 'alice', channel: 'invite', stats: { new_uv: 5 } },
    orphan: { username_canon: 'alice', channel: 'link', stats: { new_uv: 7 } },
    other: { username_canon: 'bob', stats: { new_uv: 100 } },
  } };
  const subs = new Map([['alice', [{linkId:'link',code:'123',status:'completed'}, {linkId:'link',code:'123',status:'completed'}, {inviteCode:'123',code:'123',status:'completed'}]]]);
  const result = buildAdminAggregation(data, subs, {});
  assert.equal(result.users.alice.newUsers, 17);
  assert.equal(result.totals.newUsers, 17);
  assert.equal(result.users.alice.books.reduce((s,b)=>s+b.newUsers,0),17);
  assert.deepEqual(Object.keys(buildAdIdLookupForUser(data, 'new-account').byAdId), []);
  assert.ok(buildAdIdLookupForUser(data, 'alice').byAdId['invite:123']);
});

test('admin per-user detail deduplicates submissions and never includes another promoter', async () => {
  process.env.JWT_SECRET = 'count-scope-test';
  process.env.ADMIN_PASSWORD = 'count-scope-password';
  process.env.ADMIN_USER = 'operator';
  process.env.KV_REST_API_URL = 'https://count-kv.invalid';
  process.env.KV_REST_API_TOKEN = 'test';
  const stats = require('../api/_lib/stats-data');
  const original = stats.getAdIdDetails;
  const originalFetch = global.fetch;
  stats.getAdIdDetails = async () => ({ by_promoter: { alice: { links: ['a'], invites: ['123'] }, bob: { links: ['b'] } }, ad_ids: {
    a: { username_canon: 'alice', stats: { new_uv: 2 }, daily: [{dt:'2026-09-04',new_uv:2}] },
    b: { username_canon: 'bob', stats: { new_uv: 100 } },
    'invite:123': { username_canon: 'alice', channel:'invite', stats:{new_uv:3}, daily:[{dt:'2026-09-04',new_uv:3}] },
  } });
  global.fetch = async url => {
    const path = new URL(url).pathname;
    let result = null;
    if (path.includes('/smembers/')) result = ['one','two'];
    else if (path.includes('/hget/nf_subs/')) result = {linkId:'a',inviteCode:'123',code:'123'};
    return {ok:true,status:200,json:async()=>({result})};
  };
  const modulePath = require.resolve('../api/admin-my-stats');
  delete require.cache[modulePath];
  try {
    const handler = require(modulePath);
    const token = require('../api/_lib/auth').signJWT({user:'operator'},60);
    const res = {statusCode:200,setHeader(){},status(code){this.statusCode=code;return this;},json(body){this.body=body;return this;}};
    await handler({method:'GET',headers:{authorization:`Bearer ${token}`},query:{username:'alice'}},res);
    assert.equal(res.statusCode,200);
    assert.equal(res.body.total_new,5);
    assert.equal(res.body.books.reduce((sum,row)=>sum+row.new_users,0),5);
  } finally {
    stats.getAdIdDetails = original;
    global.fetch = originalFetch;
    delete require.cache[modulePath];
  }
});

test('per-user lookup credits assets the member recorded but the pipeline left unattributed', () => {
  const { buildAdIdLookupForUser } = require('../api/_lib/stats-data');
  const data = { by_promoter: { alice: { links: ['owned-link'], codes: [], invites: [] } }, ad_ids: {
    'owned-link': { username_canon: 'alice', channel: 'link', stats: { dn_income: 5 } },
    '4712': { username_canon: null, channel: 'code', stats: { dn_income: 48.99 } },
    '6a12ba805b1eb5ac331b6922': { username_canon: null, channel: 'link', stats: { dn_income: 267.56 } },
    'bob-only': { username_canon: 'bob', channel: 'code', stats: { dn_income: 900 } },
  } };

  const withoutSubmissions = buildAdIdLookupForUser(data, 'alice');
  assert.deepEqual(Object.keys(withoutSubmissions.byAdId), ['owned-link']);

  const withSubmissions = buildAdIdLookupForUser(data, 'alice', [
    { linkId: '6a12ba805b1eb5ac331b6922', code: '4712', status: 'completed' },
  ]);
  assert.deepEqual(
    Object.keys(withSubmissions.byAdId).sort(),
    ['4712', '6a12ba805b1eb5ac331b6922', 'owned-link'],
  );
  assert.equal(withSubmissions.byAdId['4712'].dn_income, 48.99);
});

test('cloud sync wallet books never grant ownership of unattributed assets', () => {
  const { buildAdIdLookupForUser } = require('../api/_lib/stats-data');
  const data = { by_promoter: { alice: { links: [], codes: [], invites: [] } }, ad_ids: {
    '6a12ba805b1eb5ac331b6922': { username_canon: null, channel: 'link', stats: { dn_income: 267.56 } },
  } };

  const fromWalletRow = buildAdIdLookupForUser(data, 'alice', [
    { linkId: '6a12ba805b1eb5ac331b6922', code: null, __verifiedAssetIds: [], status: 'completed' },
  ]);
  assert.deepEqual(Object.keys(fromWalletRow.byAdId), []);

  const fromSubmissionRow = buildAdIdLookupForUser(data, 'alice', [
    { linkId: '6a12ba805b1eb5ac331b6922', code: null, status: 'completed' },
  ]);
  assert.deepEqual(Object.keys(fromSubmissionRow.byAdId), ['6a12ba805b1eb5ac331b6922']);
});

test('admin aggregation lists promoters the pipeline never mapped', () => {
  const { buildAdminAggregation } = require('../api/_lib/stats-data');
  const data = { by_promoter: { alice: { links: [], codes: [], invites: [] } }, ad_ids: {
    '4712': { username_canon: null, channel: 'code', stats: { dn_income: 48.99, pull_uv: 316, new_uv: 1 } },
    unrelated: { username_canon: 'bob', channel: 'link', stats: { dn_income: 5, pull_uv: 1 } },
  } };
  const subs = new Map([['carol', [{ linkId: '4712', code: '4712', status: 'completed' }]]]);
  const result = buildAdminAggregation(data, subs, {});
  assert.ok(result.users.carol, 'a promoter with only Redis records is still listed');
  assert.equal(result.users.carol.income, 48.99);
  assert.equal(result.users.carol.visits, 316);
  assert.equal(result.users.alice.income, 0);
});

test('admin aggregation hides promoters whose records match no known asset', () => {
  const { buildAdminAggregation } = require('../api/_lib/stats-data');
  const data = { by_promoter: {}, ad_ids: {} };
  const subs = new Map([['ghost', [{ linkId: 'missing', code: 'missing', status: 'completed' }]]]);
  const result = buildAdminAggregation(data, subs, {});
  assert.equal(result.users.ghost, undefined);
});

test('admin per-user totals include the operator income adjustment', async () => {
  process.env.JWT_SECRET = 'adjustment-test';
  process.env.ADMIN_PASSWORD = 'adjustment-password';
  process.env.ADMIN_USER = 'operator';
  process.env.KV_REST_API_URL = 'https://adjustment-kv.invalid';
  process.env.KV_REST_API_TOKEN = 'test';
  const stats = require('../api/_lib/stats-data');
  const original = stats.getAdIdDetails;
  stats.getAdIdDetails = async () => ({
    last_updated: '2026-09-14T00:00:00Z',
    by_promoter: { alice: { links: ['link'], codes: [], invites: [] } },
    ad_ids: { link: { channel: 'link', stats: { dn_income: 10, pull_uv: 5, new_uv: 1 } } },
  });
  const originalFetch = global.fetch;
  global.fetch = async url => {
    const target = String(url);
    let result = null;
    if (target.includes('nf_admin_income_adjustment')) result = { amount: 58.41 };
    else if (target.includes('/smembers/')) result = ['k1'];
    else if (target.includes('/hget/nf_subs/')) result = { linkId: 'link', code: 'link', status: 'completed' };
    return { ok: true, status: 200, json: async () => ({ result }) };
  };
  const modulePath = require.resolve('../api/admin-my-stats');
  delete require.cache[modulePath];
  try {
    const handler = require(modulePath);
    const token = require('../api/_lib/auth').signJWT({ user: 'operator' }, 60);
    const res = { statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ method: 'GET', headers: { authorization: `Bearer ${token}` }, query: { username: 'alice' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.income_adjustment, 58.41);
    assert.equal(res.body.total_income, 68.41);
  } finally {
    stats.getAdIdDetails = original;
    global.fetch = originalFetch;
    delete require.cache[modulePath];
  }
});
