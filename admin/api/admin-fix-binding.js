// Repair one account's NovelFlow app binding.
//
// The reward pipeline needs the verified pair nf_app_binding:v1:user:<username>
// and nf_app_binding:v1:member:<userId> next to the stored bind_id. Historical
// values were sometimes saved with the profile label ("ID: 69aa…") and never
// verified, which silently blocks every VIP reward.
//
// POST { username, raw_id, dry_run? } with an admin JWT. The ID is verified
// against the NovelFlow app before anything is written.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult, executeKvCommand } = require('./_lib/kv-rest');

const APPLICATION_ID = '642fc1ace309494378a774a6';
const OIDC_TOKEN_URL = 'https://sts.anystories.app/connect/token';
const USER_API = 'https://admin.novelflow.app/api/v1/usermanage/userinfo/page';
const BIND_USER_PREFIX = 'nf_app_binding:v1:user:';
const BIND_MEMBER_PREFIX = 'nf_app_binding:v1:member:';

function normalizeId(value) {
  const raw = String(value || '').trim();
  if (/^[a-f0-9]{24}$/i.test(raw)) return raw.toLowerCase();
  const match = raw.match(/(?:^|[^0-9a-f])([0-9a-f]{24})(?![0-9a-f])/i);
  return match ? match[1].toLowerCase() : null;
}

function normalizeUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return /^[\u4e00-\u9fff\u3400-\u4dbfa-z0-9_.@\- ]{1,50}$/.test(username) ? username : null;
}

async function getAccessToken(baseUrl, token) {
  let username = await fetchKvResult(baseUrl, token, '/get/oidc:username');
  let password = await fetchKvResult(baseUrl, token, '/get/oidc:password');
  username = String(username || '').trim();
  password = String(password || '').trim();
  if (!username || !password) {
    username = String(process.env.OIDC_USERNAME || '').trim();
    password = String(process.env.OIDC_PASSWORD || '').trim();
  }
  if (!username || !password) return null;
  const response = await fetch(OIDC_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'AuthClient',
      username,
      password,
      scope: 'openid profile roles email offline_access',
    }),
  });
  if (!response.ok) return null;
  const data = await response.json().catch(() => ({}));
  return typeof data.access_token === 'string' ? data.access_token : null;
}

async function lookupMember(accessToken, userId) {
  const query = new URLSearchParams({
    pageIndex: '1', pageSize: '2', current: '1', applicationId: APPLICATION_ID, userId,
  });
  const response = await fetch(`${USER_API}?${query}`, {
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || Number(body && body.code) !== 200) {
    return { ok: false, reason: `lookup_http_${response.status}` };
  }
  const rows = [body && body.data && body.data && body.data.data, body && body.data, body && body.items]
    .find(Array.isArray) || [];
  const match = rows.find(row => row && String(row.userId || '').toLowerCase() === userId);
  return match ? { ok: true, member: match } : { ok: false, reason: 'not_found' };
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });

  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  const body = req.body || {};
  const username = normalizeUsername(body.username);
  const action = body.action === 'unbind' ? 'unbind' : 'bind';
  const userId = normalizeId(body.raw_id || body.user_id);
  const dryRun = body.dry_run !== false;
  if (!username || (action === 'bind' && !userId)) {
    return res.status(400).json({ error: 'username and a 24-character id are required' });
  }

  if (action === 'unbind') {
    try {
      const userKey = `${BIND_USER_PREFIX}${username}`;
      const userDataKey = `nf_user_data:${username}`;
      const [bindingRaw, userDataRaw] = await Promise.all([
        fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(userKey)}`),
        fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(userDataKey)}`),
      ]);
      let binding = bindingRaw;
      if (typeof bindingRaw === 'string') {
        try { binding = JSON.parse(bindingRaw); } catch (_error) { binding = null; }
      }
      const memberId = normalizeId(binding && binding.user_id);
      let userData = null;
      try { userData = typeof userDataRaw === 'string' ? JSON.parse(userDataRaw) : userDataRaw; } catch (_error) { userData = null; }

      if (!dryRun) {
        if (binding && String(binding.username || '').toLowerCase() === username) {
          await executeKvCommand(baseUrl, token, ['DEL', userKey]);
          if (memberId) await executeKvCommand(baseUrl, token, ['DEL', `${BIND_MEMBER_PREFIX}${memberId}`]);
        }
        if (userData && typeof userData === 'object' && !Array.isArray(userData)) {
          delete userData.bind_id;
          delete userData.bind_id_verified_at;
          await executeKvCommand(baseUrl, token, ['SET', userDataKey, JSON.stringify(userData)]);
        }
      }
      return res.status(200).json({
        success: true,
        action: 'unbind',
        dry_run: dryRun,
        username,
        released_member_id: memberId,
        had_binding: Boolean(binding),
        user_data_cleared: Boolean(userData),
      });
    } catch (error) {
      console.error('[admin-fix-binding] unbind error:', error && error.message);
      return res.status(503).json({ error: 'Unbind unavailable' });
    }
  }

  try {
    const accessToken = await getAccessToken(baseUrl, token);
    if (!accessToken) return res.status(503).json({ error: 'Upstream authentication unavailable' });

    const lookup = await lookupMember(accessToken, userId);
    if (!lookup.ok) {
      return res.status(404).json({ success: false, verified: false, reason: lookup.reason, username, user_id: userId });
    }

    const userKey = `${BIND_USER_PREFIX}${username}`;
    const memberKey = `${BIND_MEMBER_PREFIX}${userId}`;
    const [existingUser, existingMember, userDataRaw] = await Promise.all([
      fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(userKey)}`),
      fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(memberKey)}`),
      fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`nf_user_data:${username}`)}`),
    ]);

    let existingUserBinding = null;
    try { existingUserBinding = typeof existingUser === 'string' ? JSON.parse(existingUser) : existingUser; } catch (_error) { existingUserBinding = null; }
    const memberOwner = String(existingMember || '').trim().toLowerCase();
    const conflicts = {
      account_already_bound_to: existingUserBinding && existingUserBinding.user_id && existingUserBinding.user_id !== userId
        ? existingUserBinding.user_id : null,
      id_already_bound_to: memberOwner && memberOwner !== username ? memberOwner : null,
    };

    if (!dryRun && (conflicts.account_already_bound_to || conflicts.id_already_bound_to)) {
      return res.status(409).json({ success: false, verified: true, conflicts, username, user_id: userId });
    }

    const binding = {
      version: 1,
      username,
      user_id: userId,
      source: 'admin_repair',
      created_at: new Date().toISOString(),
    };

    let userData = null;
    try { userData = typeof userDataRaw === 'string' ? JSON.parse(userDataRaw) : userDataRaw; } catch (_error) { userData = null; }
    const before = userData && typeof userData === 'object' ? {
      bind_id: userData.bind_id || null,
      bind_id_verified_at: userData.bind_id_verified_at || null,
    } : null;

    if (!dryRun) {
      await executeKvCommand(baseUrl, token, ['SET', userKey, JSON.stringify(binding)]);
      await executeKvCommand(baseUrl, token, ['SET', memberKey, username]);
      if (userData && typeof userData === 'object' && !Array.isArray(userData)) {
        userData.bind_id = userId;
        userData.bind_id_verified_at = new Date().toISOString();
        await executeKvCommand(baseUrl, token, ['SET', `nf_user_data:${username}`, JSON.stringify(userData)]);
      }
    }

    return res.status(200).json({
      success: true,
      dry_run: dryRun,
      verified: true,
      username,
      user_id: userId,
      member: {
        application_id: String(lookup.member.applicationId || ''),
        registered_at: lookup.member.accountRegistTime || lookup.member.createTime || null,
        member_end_time: lookup.member.memberEndTime || null,
      },
      conflicts,
      before,
      wrote: dryRun ? null : { binding: true, member_key: true, user_data: Boolean(userData) },
    });
  } catch (error) {
    console.error('[admin-fix-binding] error:', error && error.message);
    return res.status(503).json({ error: 'Binding repair unavailable' });
  }
};
