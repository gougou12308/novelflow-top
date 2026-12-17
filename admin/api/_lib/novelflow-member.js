const APPLICATION_ID = '642fc1ace309494378a774a6';
const USER_API = 'https://admin.novelflow.app/api/v1/usermanage/userinfo/page';
const OIDC_TOKEN_URL = 'https://sts.anystories.app/connect/token';
const OIDC_CLIENT_ID = 'AuthClient';
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const REQUEST_TIMEOUT_MS = 7000;

let cachedToken = null;
let cachedTokenExpiresAt = 0;
let refreshPromise = null;
let rejectedEnvironmentToken = null;

function memberError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizePublicId(value) {
  const id = String(value || '').trim().toLowerCase();
  return OBJECT_ID_RE.test(id) ? id : null;
}

function tokenFromEnvironment() {
  const token = String(process.env.NOVELFLOW_ADMIN_TOKEN || '').trim();
  return token && token !== rejectedEnvironmentToken ? token : null;
}

function tokenExpiry(token, expiresIn) {
  const now = Date.now();
  const ttlExpiry = Number.isFinite(Number(expiresIn)) ? now + Number(expiresIn) * 1000 : null;
  let jwtExpiry = null;
  try {
    const parts = String(token || '').split('.');
    if (parts.length === 3) {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (Number.isFinite(Number(payload.exp))) jwtExpiry = Number(payload.exp) * 1000;
    }
  } catch (_error) {
    jwtExpiry = null;
  }
  const candidates = [ttlExpiry, jwtExpiry].filter(value => Number.isFinite(value));
  if (!candidates.length) return now + 5 * 60 * 1000;
  return Math.min(...candidates) - 60 * 1000;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (cause) {
    throw memberError(
      controller.signal.aborted ? 'NovelFlow request timed out' : 'NovelFlow request failed',
      controller.signal.aborted ? 'NOVELFLOW_LOOKUP_TIMEOUT' : 'NOVELFLOW_LOOKUP_FAILED',
    );
  } finally {
    clearTimeout(timer);
  }
}

async function requestOidcToken() {
  const username = String(process.env.OIDC_USERNAME || '').trim();
  const password = String(process.env.OIDC_PASSWORD || '');
  if (!username || !password) return null;

  const response = await fetchWithTimeout(OIDC_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0',
    },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC_CLIENT_ID,
      username,
      password,
      scope: 'openid profile roles email offline_access',
    }),
  });
  if (!response.ok) throw memberError('NovelFlow authentication failed', 'UPSTREAM_AUTH_UNAVAILABLE');

  let body;
  try {
    body = await response.json();
  } catch (_error) {
    throw memberError('NovelFlow authentication returned invalid data', 'UPSTREAM_AUTH_UNAVAILABLE');
  }
  if (!body || typeof body.access_token !== 'string' || !body.access_token.trim()) {
    throw memberError('NovelFlow authentication returned no token', 'UPSTREAM_AUTH_UNAVAILABLE');
  }
  cachedToken = body.access_token.trim();
  cachedTokenExpiresAt = tokenExpiry(cachedToken, body.expires_in);
  return cachedToken;
}

async function oidcToken({ forceRefresh = false } = {}) {
  if (forceRefresh) {
    cachedToken = null;
    cachedTokenExpiresAt = 0;
  }
  if (cachedToken && cachedTokenExpiresAt > Date.now()) return cachedToken;
  if (!refreshPromise) {
    const active = requestOidcToken();
    refreshPromise = active;
    active.finally(() => {
      if (refreshPromise === active) refreshPromise = null;
    }).catch(() => {});
  }
  return refreshPromise;
}

async function authorizationToken({ forceRefresh = false } = {}) {
  if (!forceRefresh) {
    const configured = tokenFromEnvironment();
    if (configured) return configured;
  }
  const refreshed = await oidcToken({ forceRefresh });
  if (refreshed) return refreshed;
  throw memberError('NovelFlow authentication is not configured', 'UPSTREAM_AUTH_UNAVAILABLE');
}

function extractRows(payload) {
  const candidates = [
    payload && payload.data && payload.data.data,
    payload && payload.data && payload.data.items,
    payload && payload.data,
    payload && payload.items,
  ];
  return candidates.find(Array.isArray) || [];
}

function sanitizeMember(row) {
  const userId = normalizePublicId(row && row.userId);
  if (!userId) return null;
  return {
    user_id: userId,
    application_id: String(row.applicationId || ''),
    registered_at: row.accountRegistTime || row.createTime || null,
  };
}

async function authenticatedLookup(url) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await authorizationToken({ forceRefresh: attempt > 0 });
    const response = await fetchWithTimeout(url, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
    if ([401, 403].includes(response.status) && attempt === 0 && process.env.OIDC_USERNAME && process.env.OIDC_PASSWORD) {
      const configured = String(process.env.NOVELFLOW_ADMIN_TOKEN || '').trim();
      if (configured && configured === token) rejectedEnvironmentToken = configured;
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      throw memberError('NovelFlow authentication failed', 'UPSTREAM_AUTH_UNAVAILABLE');
    }
    return response;
  }
  throw memberError('NovelFlow authentication failed', 'UPSTREAM_AUTH_UNAVAILABLE');
}

async function resolveNovelFlowMember(value) {
  const userId = normalizePublicId(value);
  if (!userId) throw memberError('A 24-character NovelFlow App user ID is required', 'INVALID_NOVELFLOW_USER_ID');

  const query = new URLSearchParams({
    pageIndex: '1',
    pageSize: '2',
    current: '1',
    applicationId: APPLICATION_ID,
    userId,
  });
  const response = await authenticatedLookup(`${USER_API}?${query}`);
  let body;
  try {
    body = await response.json();
  } catch (_error) {
    throw memberError('NovelFlow lookup returned invalid data', 'NOVELFLOW_LOOKUP_FAILED');
  }
  if (!response.ok || Number(body && body.code) !== 200) {
    throw memberError('NovelFlow user lookup failed', 'NOVELFLOW_LOOKUP_FAILED');
  }

  const matches = extractRows(body)
    .map(sanitizeMember)
    .filter(member => member && member.user_id === userId && member.application_id === APPLICATION_ID);
  if (matches.length !== 1) {
    throw memberError(
      matches.length ? 'NovelFlow user lookup was ambiguous' : 'NovelFlow user was not found',
      matches.length ? 'NOVELFLOW_USER_AMBIGUOUS' : 'NOVELFLOW_USER_NOT_FOUND',
    );
  }
  return matches[0];
}

function _resetForTests() {
  cachedToken = null;
  cachedTokenExpiresAt = 0;
  refreshPromise = null;
  rejectedEnvironmentToken = null;
}

module.exports = {
  APPLICATION_ID,
  OBJECT_ID_RE,
  normalizePublicId,
  resolveNovelFlowMember,
  _resetForTests,
};
