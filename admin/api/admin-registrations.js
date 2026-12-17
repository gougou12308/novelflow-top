const crypto = require('crypto');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { requireAdminAuth } = require('./_lib/auth');
const { fetchKvResult, scanJsonValues, scanKeys } = require('./_lib/kv-rest');
const { ensureMemberId, normalizeUsername } = require('./_lib/member-identity-rest');
const { getAdIdDetails, resolveCanon } = require('./_lib/stats-data');
const { grossIncomeSince, roundMoney } = require('./_lib/referral-commission');
const { resolveNovelFlowMember } = require('./_lib/novelflow-member');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const APP_REFERRAL_PREFIX = 'nf_app_referrals:v1:';
const APP_REFERRAL_OWNER_PREFIX = 'nf_app_referral_owner:v1:';
const APP_REFERRAL_EVENT_PREFIX = 'nf_app_referral_event:v1:';
const APP_USER_ID_RE = /^[a-f0-9]{24}$/i;
const USERNAME_RE = /^[\u4e00-\u9fff\u3400-\u4dbfa-zA-Z0-9_.@\- ]{1,50}$/;
const IMPORT_RATE_LIMIT = 20;
const IMPORT_RATE_WINDOW_SECONDS = 60;
const READ_RATE_LIMIT = 30;
const READ_RATE_WINDOW_SECONDS = 3600;

function parseJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_error) { return null; }
}

async function mget(keys) {
  if (!keys.length) return [];
  const values = await fetchKvResult(KV_URL, KV_TOKEN, `/mget/${keys.map(encodeURIComponent).join('/')}`);
  if (!Array.isArray(values) || values.length < keys.length) {
    const error = new Error('Redis mget returned an invalid result');
    error.code = 'KV_UPSTREAM';
    throw error;
  }
  return values;
}

async function mapWithConcurrency(values, concurrency, worker) {
  const results = new Array(values.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      results[index] = await worker(values[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function canonicalUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return USERNAME_RE.test(username) ? username : null;
}

function appUserId(value) {
  const id = String(value || '').trim().toLowerCase();
  return APP_USER_ID_RE.test(id) ? id : null;
}

function publicId(username, appId) {
  return `appref_${crypto.createHash('sha256').update(`${username}:${appId}`).digest('hex').slice(0, 24)}`;
}

function parseString(value) {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : String(value);
}

async function getValue(key) {
  return fetchKvResult(KV_URL, KV_TOKEN, `/get/${encodeURIComponent(key)}`);
}

async function scanStringValues(match, count = 300) {
  const rows = [];
  let cursor = '0';
  let iterations = 0;
  do {
    if (++iterations > 10000) {
      const error = new Error('Registration index scan did not terminate');
      error.code = 'KV_UPSTREAM';
      throw error;
    }
    const result = await fetchKvResult(
      KV_URL,
      KV_TOKEN,
      `/scan/${encodeURIComponent(cursor)}?match=${encodeURIComponent(match)}&count=${count}`,
    );
    if (!Array.isArray(result) || result.length < 2 || !Array.isArray(result[1])) {
      const error = new Error('Registration index scan returned invalid data');
      error.code = 'KV_UPSTREAM';
      throw error;
    }
    cursor = String(result[0]);
    const keys = result[1].map(String);
    if (!keys.length) continue;
    const values = await fetchKvResult(
      KV_URL,
      KV_TOKEN,
      `/mget/${keys.map(encodeURIComponent).join('/')}`,
    );
    if (!Array.isArray(values) || values.length < keys.length) {
      const error = new Error('Registration index values returned invalid data');
      error.code = 'KV_UPSTREAM';
      throw error;
    }
    keys.forEach((key, index) => {
      const value = values[index];
      if (typeof value === 'string' || typeof value === 'number') rows.push({ key, value: String(value) });
    });
  } while (cursor !== '0');
  return rows;
}

function validMemberId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id >= 100 ? id : null;
}

async function loadWebReferrals() {
  const [relationshipRows, memberMetaRows, memberIdRows, reverseMemberIdRows] = await Promise.all([
    scanJsonValues(KV_URL, KV_TOKEN, 'nf_referrer_of:v1:*'),
    scanJsonValues(KV_URL, KV_TOKEN, 'nf_member_meta:v1:*'),
    scanStringValues('nf_member_id:v1:user:*'),
    scanStringValues('nf_member_id:v1:id:*'),
  ]);
  const memberIdMap = new Map();
  for (const row of memberIdRows) {
    const username = canonicalUsername(String(row.key).replace(/^nf_member_id:v1:user:/, ''));
    const id = validMemberId(row.value);
    if (username && id) memberIdMap.set(username, id);
  }
  for (const row of reverseMemberIdRows) {
    const username = canonicalUsername(row.value);
    const id = validMemberId(String(row.key).replace(/^nf_member_id:v1:id:/, ''));
    if (username && id && !memberIdMap.has(username)) memberIdMap.set(username, id);
  }

  const metaMap = new Map();
  for (const row of memberMetaRows) {
    const username = canonicalUsername(String(row.key).replace(/^nf_member_meta:v1:/, ''));
    if (username) metaMap.set(username, row.data || {});
  }
  const relationshipMap = new Map();
  for (const row of relationshipRows) {
    const relationship = row.data || {};
    const child = canonicalUsername(relationship.child || String(row.key).replace(/^nf_referrer_of:v1:/, ''));
    if (child) relationshipMap.set(child, relationship);
  }

  const usernames = new Set([...metaMap.keys(), ...memberIdMap.keys(), ...relationshipMap.keys()]);
  return Array.from(usernames).map(username => {
    const relationship = relationshipMap.get(username) || {};
    const meta = metaMap.get(username) || {};
    return {
      username,
      member_id: memberIdMap.get(username) || null,
      registered_at: meta.created_at || meta.first_seen_at || relationship.bound_at || null,
      source: meta.source || 'legacy',
      inviter: canonicalUsername(relationship.parent),
      referral_code: String(relationship.referral_code || ''),
      relationship_bound_at: relationship.bound_at || null,
    };
  });
}

async function loadAppReferrals() {
  const eventRows = await scanJsonValues(KV_URL, KV_TOKEN, `${APP_REFERRAL_EVENT_PREFIX}*`);
  return eventRows.map(row => {
    const event = row.data || {};
    return {
      event_id: event.event_id || String(row.key).replace(APP_REFERRAL_EVENT_PREFIX, ''),
      inviter: canonicalUsername(event.inviter),
      app_user_id: appUserId(event.app_user_id),
      verified_at: event.verified_at || null,
      verified_by: String(event.verified_by || ''),
      source: String(event.source || 'admin_verified'),
      note: String(event.note || ''),
      status: String(event.status || 'verified'),
    };
  }).filter(row => row.inviter && row.app_user_id);
}

async function collectKnownUsers() {
  const users = new Set();
  const patterns = [
    ['nf_user_pass:*', 'nf_user_pass:'],
    ['nf_identity_owner:*', 'nf_identity_owner:'],
    ['nf_user_data:*', 'nf_user_data:'],
    ['nf_member_id:v1:user:*', 'nf_member_id:v1:user:'],
    ['nf_referrer_of:v1:*', 'nf_referrer_of:v1:'],
    ['nf_member_meta:v1:*', 'nf_member_meta:v1:'],
  ];
  const keyGroups = await Promise.all(patterns.map(([match]) => scanKeys(KV_URL, KV_TOKEN, match)));
  keyGroups.forEach((keys, index) => {
    const prefix = patterns[index][1];
    keys.forEach(key => {
      const username = normalizeUsername(key.slice(prefix.length));
      if (username) users.add(username);
    });
  });

  const discordKeys = await scanKeys(KV_URL, KV_TOKEN, 'nf_discord_username:*');
  for (let offset = 0; offset < discordKeys.length; offset += 200) {
    const values = await mget(discordKeys.slice(offset, offset + 200));
    values.forEach(value => {
      const username = normalizeUsername(value);
      if (username) users.add(username);
    });
  }
  return Array.from(users).sort();
}

async function buildRegistrationDashboard(webRegistrations, appReferrals) {
  const adData = await getAdIdDetails();
  if (!adData || !adData.by_promoter || !Object.keys(adData.by_promoter).length) {
    const error = new Error('Promotion data is temporarily unavailable');
    error.code = 'PROMOTION_DATA_UNAVAILABLE';
    throw error;
  }
  const knownUsers = await collectKnownUsers();
  const memberIds = new Map();
  const webByUsername = new Map(webRegistrations.map(row => [row.username, row]));
  for (const row of webRegistrations) {
    if (Number.isSafeInteger(Number(row.member_id))) memberIds.set(row.username, Number(row.member_id));
    if (row.inviter && !knownUsers.includes(row.inviter)) knownUsers.push(row.inviter);
    if (!knownUsers.includes(row.username)) knownUsers.push(row.username);
  }
  knownUsers.sort();

  const ids = await mapWithConcurrency(knownUsers, 8, async username => {
    if (memberIds.has(username)) return memberIds.get(username);
    return ensureMemberId(KV_URL, KV_TOKEN, username);
  });
  const keySets = knownUsers.flatMap(username => [
    `nf_member_meta:v1:${username}`,
    `nf_identity_owner:${username}`,
    `nf_recommender:v1:application:${username}`,
  ]);
  const values = [];
  for (let offset = 0; offset < keySets.length; offset += 300) {
    values.push(...await mget(keySets.slice(offset, offset + 300)));
  }

  const records = new Map();
  knownUsers.forEach((username, index) => {
    const meta = parseJson(values[index * 3]);
    const principal = String(values[index * 3 + 1] || '');
    const application = parseJson(values[index * 3 + 2]);
    const web = webByUsername.get(username) || {};
    const promoter = adData.by_promoter[resolveCanon(username)] || null;
    records.set(username, {
      member_id: ids[index],
      username,
      source: meta && meta.source || web.source || (principal.startsWith('discord:') ? 'discord' : (principal.startsWith('local:') ? 'local' : 'legacy')),
      registered_at: meta && (meta.created_at || meta.first_seen_at) || web.registered_at || null,
      invited_by: web.inviter || null,
      referral_code: web.referral_code || null,
      direct_site_invites: 0,
      campaign_invites: 0,
      recommender_tier: application && application.status === 'active' ? 'premium' : 'none',
      recommender_slot: application && application.status === 'active' ? Number(application.slot) || null : null,
      promotion_income: promoter ? roundMoney(promoter.total_dn) : 0,
      app_new_users: Math.max(0, Number(promoter && promoter.total_new) || 0),
      verified_app_registrations: 0,
      commission_accrued: application && application.status === 'active' ? 0 : null,
      referrals: [],
      _application: application && application.status === 'active' ? application : null,
    });
  });

  await mapWithConcurrency(knownUsers, 12, async username => {
    const record = records.get(username);
    const [direct, campaign] = await Promise.all([
      fetchKvResult(KV_URL, KV_TOKEN, `/scard/${encodeURIComponent(`nf_referrals:v1:${username}`)}`),
      fetchKvResult(KV_URL, KV_TOKEN, `/scard/${encodeURIComponent(`nf_activity_referrals:v1:${username}`)}`),
    ]);
    record.direct_site_invites = Math.max(0, Number(direct) || 0);
    record.campaign_invites = Math.max(0, Number(campaign) || 0);
    record.verified_app_registrations = appReferrals.filter(row => row.inviter === username).length;
    if (!record._application && record.direct_site_invites > 0) record.recommender_tier = 'standard';
  });

  for (const child of records.values()) {
    if (!child.invited_by) continue;
    const parent = records.get(child.invited_by);
    if (!parent) continue;
    let commission = null;
    if (parent._application) {
      const effectiveAt = [child.registered_at, parent._application.created_at].filter(Boolean).sort().at(-1);
      if (effectiveAt) {
        const income = grossIncomeSince(adData, resolveCanon(child.username), String(effectiveAt).slice(0, 10));
        commission = roundMoney(income.gross * 0.05);
        parent.commission_accrued = roundMoney((parent.commission_accrued || 0) + commission);
      }
    }
    parent.referrals.push({
      member_id: child.member_id,
      username: child.username,
      registered_at: child.registered_at,
      promotion_income: child.promotion_income,
      app_new_users: child.app_new_users,
      commission_accrued: commission,
    });
  }

  const users = Array.from(records.values()).map(record => {
    delete record._application;
    record.referrals.sort((a, b) => a.member_id - b.member_id);
    return record;
  }).sort((a, b) => a.member_id - b.member_id);
  return { users, last_updated: adData.last_updated || null, data_through: adData.date_range?.to || adData.date_range?.end || null };
}

async function enforceAdminRateLimit(actor, operation, limit, windowSeconds) {
  const actorHash = crypto.createHash('sha256').update(String(actor || 'admin')).digest('hex').slice(0, 24);
  const rateKey = `nf_admin_rate:${operation}:v1:${actorHash}`;
  const rateScript = [
    '-- NF_ADMIN_REGISTRATION_RATE_V1',
    "local count = redis.call('incr', KEYS[1])",
    "if count == 1 then redis.call('expire', KEYS[1], ARGV[1]) end",
    "local ttl = redis.call('ttl', KEYS[1])",
    'return {count, ttl}',
  ].join('\n');
  const result = await fetchKvResult(KV_URL, KV_TOKEN, '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(['EVAL', rateScript, 1, rateKey, String(windowSeconds)]),
  });
  const count = Array.isArray(result) ? Number(result[0]) : Number(result);
  const retryAfter = Array.isArray(result)
    ? Math.max(1, Number(result[1]) || windowSeconds)
    : windowSeconds;
  if (!Number.isFinite(count)) {
    const error = new Error('Registration rate limit could not be verified');
    error.code = 'RATE_LIMIT_UNAVAILABLE';
    throw error;
  }
  return { allowed: count <= limit, retryAfter };
}

async function importAppReferral(payload, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, body: { error: 'Invalid request body', code: 'INVALID_REQUEST_BODY' } };
  }
  if (typeof body.inviter !== 'string') {
    return { status: 400, body: { error: 'Valid inviter username is required', code: 'INVALID_INVITER' } };
  }
  if (typeof body.app_user_id !== 'string') {
    return { status: 400, body: { error: 'A 24-character NovelFlow App user ID is required', code: 'INVALID_APP_USER_ID' } };
  }
  if (body.note !== undefined && typeof body.note !== 'string') {
    return { status: 400, body: { error: 'Note must be a string', code: 'INVALID_NOTE' } };
  }
  if (typeof body.note === 'string' && body.note.length > 500) {
    return { status: 400, body: { error: 'Note must be 500 characters or fewer', code: 'INVALID_NOTE' } };
  }
  const inviter = canonicalUsername(body.inviter);
  const appId = appUserId(body.app_user_id);
  const note = String(body.note || '').trim();
  if (!inviter) return { status: 400, body: { error: 'Valid inviter username is required', code: 'INVALID_INVITER' } };
  if (!appId) return { status: 400, body: { error: 'A 24-character NovelFlow App user ID is required', code: 'INVALID_APP_USER_ID' } };

  const actorHash = crypto.createHash('sha256').update(String(payload.user || 'admin')).digest('hex').slice(0, 24);
  const rateKey = `nf_admin_rate:app_referral_import:v1:${actorHash}`;
  const rateScript = [
    '-- NF_ADMIN_APP_REFERRAL_RATE_V1',
    "local count = redis.call('incr', KEYS[1])",
    "if count == 1 then redis.call('expire', KEYS[1], ARGV[1]) end",
    "local ttl = redis.call('ttl', KEYS[1])",
    'return {count, ttl}',
  ].join('\n');
  const rateResult = await fetchKvResult(KV_URL, KV_TOKEN, '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(['EVAL', rateScript, 1, rateKey, String(IMPORT_RATE_WINDOW_SECONDS)]),
  });
  const rateCount = Array.isArray(rateResult) ? Number(rateResult[0]) : Number(rateResult);
  const retryAfter = Array.isArray(rateResult) ? Math.max(1, Number(rateResult[1]) || IMPORT_RATE_WINDOW_SECONDS) : IMPORT_RATE_WINDOW_SECONDS;
  if (!Number.isFinite(rateCount)) {
    return { status: 503, body: { error: 'Import rate limit could not be verified', code: 'RATE_LIMIT_UNAVAILABLE' } };
  }
  if (rateCount > IMPORT_RATE_LIMIT) {
    return { status: 429, body: { error: 'Too many App referral imports', code: 'RATE_LIMITED', retry_after: retryAfter } };
  }

  try {
    await resolveNovelFlowMember(appId);
  } catch (error) {
    const code = String(error && error.code || 'NOVELFLOW_LOOKUP_FAILED');
    if (code === 'NOVELFLOW_USER_NOT_FOUND' || code === 'INVALID_NOVELFLOW_USER_ID') {
      return { status: 400, body: { error: 'NovelFlow App user was not found', code } };
    }
    if (code === 'NOVELFLOW_USER_AMBIGUOUS') {
      return { status: 409, body: { error: 'NovelFlow App user could not be uniquely verified', code } };
    }
    return { status: 503, body: { error: 'NovelFlow App verification is temporarily unavailable', code: 'NOVELFLOW_VERIFICATION_UNAVAILABLE' } };
  }

  const ownerKey = `${APP_REFERRAL_OWNER_PREFIX}${appId}`;
  const indexKey = `${APP_REFERRAL_PREFIX}${inviter}`;
  const eventId = publicId(inviter, appId);
  const eventKey = `${APP_REFERRAL_EVENT_PREFIX}${eventId}`;
  const event = {
    version: 1,
    event_id: eventId,
    inviter,
    app_user_id: appId,
    status: 'verified',
    source: 'admin_verified',
    note,
    verified_at: new Date().toISOString(),
    verified_by: String(payload.user || 'admin'),
  };
  const script = [
    '-- NF_ADMIN_APP_REFERRAL_IMPORT_V2',
    "local owner_type = redis.call('type', KEYS[1])['ok']",
    "local index_type = redis.call('type', KEYS[2])['ok']",
    "local event_type = redis.call('type', KEYS[3])['ok']",
    "if (owner_type ~= 'none' and owner_type ~= 'string') or (index_type ~= 'none' and index_type ~= 'set') or (event_type ~= 'none' and event_type ~= 'string') then return {-2, 0} end",
    "local owner = redis.call('get', KEYS[1])",
    "if owner and owner ~= ARGV[1] then return {-1, 0} end",
    "local existing_event = redis.call('get', KEYS[3])",
    "if existing_event then",
    "  local ok, decoded = pcall(cjson.decode, existing_event)",
    "  if not ok or type(decoded) ~= 'table' or decoded.inviter ~= ARGV[1] or decoded.app_user_id ~= ARGV[2] then return {-3, 0} end",
    "end",
    "local event_created = 0",
    "if not existing_event then redis.call('set', KEYS[3], ARGV[3]); event_created = 1 end",
    "if not owner then redis.call('set', KEYS[1], ARGV[1]) end",
    "local added = redis.call('sadd', KEYS[2], ARGV[2])",
    'return {event_created, added}',
  ].join('\n');
  const result = await fetchKvResult(KV_URL, KV_TOKEN, '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(['EVAL', script, 3, ownerKey, indexKey, eventKey, inviter, appId, JSON.stringify(event)]),
  });
  const resultCode = Array.isArray(result) ? Number(result[0]) : Number(result);
  if (resultCode === -1) {
    return { status: 409, body: { error: 'This App user is already attributed to another inviter', code: 'APP_USER_ALREADY_ATTRIBUTED' } };
  }
  if (resultCode === -2 || resultCode === -3) {
    return { status: 503, body: { error: 'App referral storage requires manual review', code: 'APP_REFERRAL_STORAGE_CONFLICT' } };
  }
  if (![0, 1].includes(resultCode)) {
    return { status: 503, body: { error: 'App referral write returned an invalid result', code: 'APP_REFERRAL_WRITE_UNCONFIRMED' } };
  }
  const owner = canonicalUsername(parseString(await getValue(ownerKey)));
  const isMember = Number(await fetchKvResult(KV_URL, KV_TOKEN, `/sismember/${encodeURIComponent(indexKey)}/${encodeURIComponent(appId)}`)) === 1;
  const savedEventRaw = await getValue(eventKey);
  let savedEvent = null;
  try { savedEvent = typeof savedEventRaw === 'string' ? JSON.parse(savedEventRaw) : savedEventRaw; } catch (_error) { savedEvent = null; }
  if (owner !== inviter || !isMember || !savedEvent || savedEvent.inviter !== inviter || savedEvent.app_user_id !== appId) {
    return { status: 503, body: { error: 'App referral verification could not be confirmed', code: 'APP_REFERRAL_WRITE_UNCONFIRMED' } };
  }
  return { status: 200, body: { success: true, created: resultCode === 1, referral: savedEvent } };
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });
  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });

  try {
    if (req.method === 'POST') {
      const result = await importAppReferral(payload, req.body || {});
      return res.status(result.status).json(result.body);
    }
    const readLimit = await enforceAdminRateLimit(
      payload.user,
      'registration_read',
      READ_RATE_LIMIT,
      READ_RATE_WINDOW_SECONDS,
    );
    if (!readLimit.allowed) {
      return res.status(429).json({
        error: 'Too many registration data requests',
        code: 'RATE_LIMITED',
        retry_after: readLimit.retryAfter,
      });
    }
    const [webRegistrations, appReferrals] = await Promise.all([loadWebReferrals(), loadAppReferrals()]);
    const byInviter = {};
    for (const row of webRegistrations) {
      if (!row.inviter) continue;
      if (!byInviter[row.inviter]) byInviter[row.inviter] = { website_registrations: 0, app_registrations: 0 };
      byInviter[row.inviter].website_registrations += 1;
    }
    for (const row of appReferrals) {
      if (!byInviter[row.inviter]) byInviter[row.inviter] = { website_registrations: 0, app_registrations: 0 };
      byInviter[row.inviter].app_registrations += 1;
    }
    let users;
    let statsSnapshot = { last_updated: null, data_through: null };
    let derivedDataStatus = 'available';
    try {
      const dashboard = await buildRegistrationDashboard(webRegistrations, appReferrals);
      users = dashboard.users;
      statsSnapshot = { last_updated: dashboard.last_updated, data_through: dashboard.data_through };
    } catch (error) {
      // A read-only registration view remains useful during a promotion-pipeline
      // outage; retain verified identity rows and mark every derived metric as
      // unavailable instead of fabricating a zero.
      if (error && error.code !== 'PROMOTION_DATA_UNAVAILABLE') throw error;
      derivedDataStatus = 'unavailable';
      const directCounts = new Map();
      for (const item of webRegistrations) {
        if (item.inviter) directCounts.set(item.inviter, (directCounts.get(item.inviter) || 0) + 1);
      }
      users = webRegistrations.map(row => ({
        member_id: row.member_id,
        username: row.username,
        source: row.source,
        registered_at: row.registered_at,
        invited_by: row.inviter,
        referral_code: row.referral_code,
        direct_site_invites: directCounts.get(row.username) || 0,
        campaign_invites: null,
        recommender_tier: null,
        promotion_income: null,
        app_new_users: null,
        verified_app_registrations: appReferrals.filter(item => item.inviter === row.username).length,
        commission_accrued: null,
        derived_data_status: 'unavailable',
        referrals: [],
      }));
    }
    return res.status(200).json({
      success: true,
      total: users.length,
      assigned_ids: users.filter(row => Number.isInteger(row.member_id)).length,
      direct_referrals: webRegistrations.filter(row => row.inviter).length,
      premium_recommenders: derivedDataStatus === 'available'
        ? users.filter(row => row.recommender_tier === 'premium').length
        : null,
      derived_data_status: derivedDataStatus,
      ...statsSnapshot,
      users,
      website_registrations: webRegistrations.sort((a, b) => String(b.registered_at || '').localeCompare(String(a.registered_at || ''))),
      app_referrals: appReferrals.sort((a, b) => String(b.verified_at || '').localeCompare(String(a.verified_at || ''))),
      by_inviter: byInviter,
      summary: {
        website_registrations: webRegistrations.length,
        referred_website_registrations: webRegistrations.filter(row => row.inviter).length,
        verified_app_registrations: appReferrals.length,
      },
    });
  } catch (error) {
    console.error('[admin-registrations]', error);
    if (error && error.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'Registration storage is temporarily unavailable' });
    }
    if (error && error.code === 'RATE_LIMIT_UNAVAILABLE') {
      return res.status(503).json({ error: 'Registration rate limit is temporarily unavailable', code: error.code });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};
