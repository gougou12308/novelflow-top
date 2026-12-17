const assert = require('node:assert/strict');
const test = require('node:test');
const realNow = Date.now; let testClock = realNow();
test.beforeEach(() => { testClock += 6 * 60 * 1000; Date.now = () => testClock; });
test.after(() => { Date.now = realNow; });


process.env.JWT_SECRET = 'admin-registration-test-secret';
process.env.ADMIN_PASSWORD = 'admin-registration-test-password';
process.env.ADMIN_USER = 'test-admin';
process.env.KV_REST_API_URL = 'https://kv.test';
process.env.KV_REST_API_TOKEN = 'test-kv-token';
process.env.NOVELFLOW_ADMIN_TOKEN = 'test-novelflow-admin-token';

const { signJWT } = require('../api/_lib/auth');
const { _resetForTests } = require('../api/_lib/novelflow-member');
const handler = require('../api/admin-registrations');

const APPLICATION_ID = '642fc1ace309494378a774a6';
const APP_USER_ID = '67e519c3da10a5c772ca196e';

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

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function kvResponse(result, status = 200) {
  return jsonResponse({ result }, status);
}

function token() {
  return signJWT({ user: 'test-admin' }, 60);
}

function request(method, body) {
  return {
    method,
    headers: { authorization: `Bearer ${token()}` },
    body,
    query: {},
  };
}

function globMatch(value, pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

function createBackend({ values = {}, scanPages = {}, memberStatus = 200, memberBody, rateCount, expiredToken, refreshedToken, adData } = {}) {
  const strings = new Map(Object.entries(values).map(([key, value]) => [key, String(value)]));
  const sets = new Map();
  const events = new Map();
  const calls = [];
  let rate = Number(rateCount) || 0;

  async function fetchMock(url, options = {}) {
    const parsed = new URL(String(url));
    calls.push({ url: String(url), options });

    if (parsed.origin === 'https://raw.githubusercontent.com' && adData) return jsonResponse(adData);
    if (parsed.origin === 'https://sts.anystories.app') {
      assert.equal(parsed.pathname, '/connect/token');
      return jsonResponse({ access_token: refreshedToken || 'refreshed-admin-token', expires_in: 3600 });
    }
    if (parsed.origin === 'https://admin.novelflow.app') {
      assert.equal(parsed.pathname, '/api/v1/usermanage/userinfo/page');
      if (expiredToken && options.headers.Authorization === `Bearer ${expiredToken}`) return jsonResponse({}, 401);
      assert.equal(options.headers.Authorization, `Bearer ${refreshedToken || 'test-novelflow-admin-token'}`);
      const requested = parsed.searchParams.get('userId');
      const body = memberBody === undefined ? {
        code: 200,
        data: { data: [{
          userId: requested,
          applicationId: APPLICATION_ID,
          accountRegistTime: '2026-08-10T00:00:00Z',
          email: 'private@example.com',
          nickname: 'Private profile',
        }] },
      } : memberBody;
      return jsonResponse(body, memberStatus);
    }

    assert.equal(parsed.origin, 'https://kv.test');
    const parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parsed.pathname === '/' && options.method === 'POST') {
      const command = JSON.parse(String(options.body || '[]'));
      if (command[0] === 'HGETALL') return kvResponse([]);
      if (command[0] === 'MGET') return kvResponse(command.slice(1).map(key => strings.get(key) ?? null));
      if (command[0] === 'SCAN') return kvResponse(['0', [...strings.keys()].filter(key => globMatch(key, command[3]))]);
      assert.equal(command[0], 'EVAL');
      const script = String(command[1]);
      if (script.includes('NF_MEMBER_ID_ALLOCATE_V1')) {
        const [userKey, counterKey, username, start, prefix] = command.slice(3);
        if (strings.has(userKey)) return kvResponse(strings.get(userKey));
        let next = Math.max(Number(strings.get(counterKey)) || 0, Number(start) - 1) + 1;
        while (strings.has(prefix + next)) next++;
        strings.set(counterKey, String(next)); strings.set(userKey, String(next)); strings.set(prefix + next, username);
        return kvResponse(String(next));
      }
      if (script.includes('NF_ADMIN_APP_REFERRAL_RATE_V1')) {
        rate += 1;
        return kvResponse([rate, 60]);
      }
      if (script.includes('NF_ADMIN_REGISTRATION_RATE_V1')) {
        rate += 1;
        return kvResponse([rate, 3600]);
      }
      assert.match(script, /NF_ADMIN_APP_REFERRAL_IMPORT_V2/);
      const [ownerKey, indexKey, eventKey, inviter, appId, eventJson] = command.slice(3);
      const owner = strings.get(ownerKey);
      if (owner && owner !== inviter) return kvResponse([-1, 0]);
      const existingEvent = events.get(eventKey);
      if (existingEvent) {
        const parsedEvent = JSON.parse(existingEvent);
        if (parsedEvent.inviter !== inviter || parsedEvent.app_user_id !== appId) return kvResponse([-3, 0]);
      }
      const eventCreated = existingEvent ? 0 : 1;
      if (!existingEvent) events.set(eventKey, eventJson);
      if (!owner) strings.set(ownerKey, inviter);
      const set = sets.get(indexKey) || new Set();
      const before = set.size;
      set.add(appId);
      sets.set(indexKey, set);
      return kvResponse([eventCreated, set.size > before ? 1 : 0]);
    }
    if (parts[0] === 'get') {
      const key = parts.slice(1).join('/');
      return kvResponse(strings.get(key) ?? events.get(key) ?? null);
    }
    if (parts[0] === 'scard') return kvResponse(sets.get(parts[1])?.size || 0);
    if (parts[0] === 'sismember') {
      return kvResponse(sets.get(parts[1]) && sets.get(parts[1]).has(parts[2]) ? 1 : 0);
    }
    if (parts[0] === 'scan') {
      const cursor = parts[1] || '0';
      const pattern = parsed.searchParams.get('match') || '*';
      const configured = scanPages[pattern];
      if (configured) {
        const page = configured[cursor];
        if (!page) throw new Error(`Missing scan page ${pattern} ${cursor}`);
        return kvResponse(page);
      }
      const keys = [...strings.keys(), ...events.keys()].filter(key => globMatch(key, pattern));
      return kvResponse(['0', keys]);
    }
    if (parts[0] === 'mget') {
      return kvResponse(parts.slice(1).map(key => strings.get(key) ?? events.get(key) ?? null));
    }
    throw new Error(`Unexpected request ${String(url)} ${options.method || 'GET'}`);
  }

  return { calls, events, fetchMock, sets, strings };
}

async function invoke(fetchMock, req) {
  const originalFetch = global.fetch;
  global.fetch = fetchMock;
  try {
    const res = response();
    await handler(req, res);
    return res;
  } finally {
    global.fetch = originalFetch;
  }
}

test('App referral import requires exact admin identity and strict input', async () => {
  const anonymous = response();
  await handler({ method: 'POST', headers: {}, body: {}, query: {} }, anonymous);
  assert.equal(anonymous.statusCode, 401);

  const invalidToken = signJWT({ user: 'other-admin' }, 60);
  const wrongIdentity = response();
  await handler({ method: 'POST', headers: { authorization: `Bearer ${invalidToken}` }, body: {}, query: {} }, wrongIdentity);
  assert.equal(wrongIdentity.statusCode, 401);

  const backend = createBackend();
  const invalid = await invoke(backend.fetchMock, request('POST', { inviter: 'alice', app_user_id: '218672' }));
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.code, 'INVALID_APP_USER_ID');
  assert.equal(backend.calls.length, 0);

  const invalidNote = await invoke(backend.fetchMock, request('POST', {
    inviter: 'alice', app_user_id: APP_USER_ID, note: { unsafe: true },
  }));
  assert.equal(invalidNote.statusCode, 400);
  assert.equal(invalidNote.body.code, 'INVALID_NOTE');
  assert.equal(backend.calls.length, 0);
});

test('App referral import verifies the exact user and application through the real API contract', async () => {
  const backend = createBackend();
  const result = await invoke(backend.fetchMock, request('POST', {
    inviter: 'Alice', app_user_id: APP_USER_ID.toUpperCase(), note: 'Admin verified',
  }));
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.created, true);
  assert.equal(result.body.referral.inviter, 'alice');
  assert.equal(result.body.referral.app_user_id, APP_USER_ID);
  const lookup = backend.calls.find(call => call.url.startsWith('https://admin.novelflow.app/'));
  assert.ok(lookup);
  const lookupUrl = new URL(lookup.url);
  assert.equal(lookupUrl.searchParams.get('applicationId'), APPLICATION_ID);
  assert.equal(lookupUrl.searchParams.get('userId'), APP_USER_ID);
  assert.doesNotMatch(JSON.stringify(result.body), /test-novelflow-admin-token/);
  assert.doesNotMatch(JSON.stringify(result.body), /private@example\.com|Private profile/);
  assert.doesNotMatch(Array.from(backend.events.values()).join('\n'), /private@example\.com|Private profile/);
});

test('missing or unavailable NovelFlow users never create attribution records', async () => {
  for (const scenario of [
    { memberBody: { code: 200, data: { data: [] } }, expectedStatus: 400, expectedCode: 'NOVELFLOW_USER_NOT_FOUND' },
    {
      memberBody: { code: 200, data: { data: [{ userId: APP_USER_ID, applicationId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }] } },
      expectedStatus: 400,
      expectedCode: 'NOVELFLOW_USER_NOT_FOUND',
    },
    { memberStatus: 500, memberBody: { code: 500, message: 'internal secret detail' }, expectedStatus: 503, expectedCode: 'NOVELFLOW_VERIFICATION_UNAVAILABLE' },
  ]) {
    const backend = createBackend(scenario);
    const result = await invoke(backend.fetchMock, request('POST', { inviter: 'alice', app_user_id: APP_USER_ID }));
    assert.equal(result.statusCode, scenario.expectedStatus);
    assert.equal(result.body.code, scenario.expectedCode);
    assert.equal(backend.events.size, 0);
    assert.equal([...backend.strings.keys()].filter(key => key.startsWith('nf_app_referral_owner:')).length, 0);
    assert.doesNotMatch(JSON.stringify(result.body), /internal secret detail/);
  }
});

test('an expired environment token refreshes once through OIDC and stays out of subsequent lookups', async () => {
  const saved = {
    token: process.env.NOVELFLOW_ADMIN_TOKEN,
    username: process.env.OIDC_USERNAME,
    password: process.env.OIDC_PASSWORD,
  };
  process.env.NOVELFLOW_ADMIN_TOKEN = 'expired-admin-token';
  process.env.OIDC_USERNAME = 'oidc-user';
  process.env.OIDC_PASSWORD = 'oidc-password';
  _resetForTests();
  const backend = createBackend({ expiredToken: 'expired-admin-token', refreshedToken: 'refreshed-admin-token' });
  const originalFetch = global.fetch;
  global.fetch = backend.fetchMock;
  try {
    for (const appId of [APP_USER_ID, '67e519c3da10a5c772ca196f']) {
      const result = response();
      await handler(request('POST', { inviter: 'alice', app_user_id: appId }), result);
      assert.equal(result.statusCode, 200);
    }
    assert.equal(backend.calls.filter(call => call.url.startsWith('https://sts.anystories.app/')).length, 1);
    assert.equal(backend.calls.filter(call => call.options.headers && call.options.headers.Authorization === 'Bearer expired-admin-token').length, 1);
    assert.equal(backend.calls.filter(call => call.options.headers && call.options.headers.Authorization === 'Bearer refreshed-admin-token').length, 2);
  } finally {
    global.fetch = originalFetch;
    if (saved.token === undefined) delete process.env.NOVELFLOW_ADMIN_TOKEN; else process.env.NOVELFLOW_ADMIN_TOKEN = saved.token;
    if (saved.username === undefined) delete process.env.OIDC_USERNAME; else process.env.OIDC_USERNAME = saved.username;
    if (saved.password === undefined) delete process.env.OIDC_PASSWORD; else process.env.OIDC_PASSWORD = saved.password;
    _resetForTests();
  }
});

test('atomic import is idempotent and concurrent inviters cannot leave an orphan binding', async () => {
  const backend = createBackend();
  const originalFetch = global.fetch;
  global.fetch = backend.fetchMock;
  try {
    const [alice, bob] = await Promise.all(['alice', 'bob'].map(async inviter => {
      const res = response();
      await handler(request('POST', { inviter, app_user_id: APP_USER_ID, note: `${inviter} verified` }), res);
      return res;
    }));
    assert.deepEqual([alice.statusCode, bob.statusCode].sort(), [200, 409]);
    const winner = alice.statusCode === 200 ? 'alice' : 'bob';
    const loser = winner === 'alice' ? 'bob' : 'alice';
    assert.equal(backend.strings.get(`nf_app_referral_owner:v1:${APP_USER_ID}`), winner);
    assert.deepEqual(Array.from(backend.sets.get(`nf_app_referrals:v1:${winner}`) || []), [APP_USER_ID]);
    assert.equal(backend.sets.has(`nf_app_referrals:v1:${loser}`), false);
    assert.equal(backend.events.size, 1);

    const retry = response();
    await handler(request('POST', { inviter: winner, app_user_id: APP_USER_ID }), retry);
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.created, false);
    assert.equal(backend.events.size, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('import rate limit fails closed before NovelFlow lookup and mutation', async () => {
  const backend = createBackend({ rateCount: 20 });
  const result = await invoke(backend.fetchMock, request('POST', { inviter: 'alice', app_user_id: APP_USER_ID }));
  assert.equal(result.statusCode, 429);
  assert.equal(result.body.code, 'RATE_LIMITED');
  assert.equal(backend.calls.filter(call => call.url.startsWith('https://admin.novelflow.app/')).length, 0);
  assert.equal(backend.events.size, 0);
});

test('registration list includes natural registrations from all member identity indexes', async () => {
  const metaNatural = JSON.stringify({ username: 'natural-meta', source: 'local', created_at: '2026-08-12T00:00:00Z' });
  const metaReferred = JSON.stringify({ username: 'referred-user', source: 'discord', created_at: '2026-08-11T00:00:00Z' });
  const relationship = JSON.stringify({
    child: 'referred-user', parent: 'inviter', referral_code: 'nfref_inviter1', bound_at: '2026-08-11T00:01:00Z',
  });
  const values = {
    'nf_member_meta:v1:natural-meta': metaNatural,
    'nf_member_meta:v1:referred-user': metaReferred,
    'nf_member_id:v1:user:natural-meta': '100',
    'nf_member_id:v1:user:referred-user': '101',
    'nf_member_id:v1:user:id-only-user': '102',
    'nf_member_id:v1:id:103': 'reverse-only-user',
    'nf_referrer_of:v1:referred-user': relationship,
  };
  const backend = createBackend({
    values,
    scanPages: {
      'nf_member_id:v1:user:*': {
        0: ['7', ['nf_member_id:v1:user:natural-meta']],
        7: ['0', ['nf_member_id:v1:user:referred-user', 'nf_member_id:v1:user:id-only-user']],
      },
    },
  });
  const result = await invoke(backend.fetchMock, request('GET'));
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.summary.website_registrations, 4);
  assert.equal(result.body.summary.referred_website_registrations, 1);
  assert.deepEqual(result.body.website_registrations.map(row => row.username).sort(), [
    'id-only-user', 'natural-meta', 'referred-user', 'reverse-only-user',
  ]);
  const natural = result.body.website_registrations.find(row => row.username === 'natural-meta');
  assert.equal(natural.member_id, 100);
  assert.equal(natural.inviter, null);
  assert.equal(natural.source, 'local');
  const reverseOnly = result.body.website_registrations.find(row => row.username === 'reverse-only-user');
  assert.equal(reverseOnly.member_id, 103);
  const referred = result.body.website_registrations.find(row => row.username === 'referred-user');
  assert.equal(referred.inviter, 'inviter');
  assert.equal(result.body.by_inviter.inviter.website_registrations, 1);
  assert.equal(result.body.derived_data_status, 'unavailable');
  assert.equal(result.body.direct_referrals, 1);
  assert.equal(result.body.premium_recommenders, null);
  assert.equal(result.body.users[0].promotion_income, null);
  assert.equal(result.body.users[0].app_new_users, null);
  assert.ok(result.body.users.every(row => Number.isInteger(row.direct_site_invites)));
});

test('registration list rate limit fails closed before scanning user data', async () => {
  const backend = createBackend({ rateCount: 30 });
  const result = await invoke(backend.fetchMock, request('GET'));
  assert.equal(result.statusCode, 429);
  assert.equal(result.body.code, 'RATE_LIMITED');
  assert.equal(backend.calls.filter(call => new URL(call.url).pathname.startsWith('/scan/')).length, 0);
});

test('registration UI keeps website and App attribution separate', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.match(source, /openRegistrations\(\)/);
  assert.match(source, /网站注册由专属链接自动归因/);
  assert.match(source, /App 注册必须核验真实 24 位 NovelFlow App User ID 后手动导入/);
  assert.match(source, /pattern="\[A-Fa-f0-9\]\{24\}"/);
  assert.match(source, /Number\(registrationData\.direct_referrals\|\|0\)\.toLocaleString/);
  assert.match(source, /function registrationMoney\(value\)/);
});


test('registration users show pipeline new readers separately from manual App verifications', async () => {
  const backend = createBackend({
    adData: { last_updated: '2026-09-06T00:14:46Z', ad_ids: { a: { username_canon: 'alice', channel: 'link', stats: { dn_income: 10, new_uv: 23 }, daily: [{ dt: '2026-09-05', dn_income: 10, new_uv: 23 }] } }, by_promoter: { alice: { links: ['a'], total_new: 23, total_dn: 10 } } },
    values: { 'nf_member_id:v1:user:alice': '100', 'nf_member_meta:v1:alice': JSON.stringify({ created_at: '2026-08-10', source: 'local' }) },
  });
  const result = await invoke(backend.fetchMock, request('GET'));
  assert.equal(result.statusCode, 200);
  const alice = result.body.users.find(row => row.username === 'alice');
  assert.equal(alice.app_new_users, 23);
  assert.equal(alice.verified_app_registrations, 0);
  assert.equal(result.body.summary.verified_app_registrations, 0);
});
