// Read-only: compare the wallet bind_id with the binding pair in Redis.
//
// The dashboard stores `nf_app_binding:v1:user:<username>` and
// `nf_app_binding:v1:member:<memberId>`. When those drift from the wallet's
// bind_id the member can no longer bind a different ID (the bind script reports
// "already bound"), so this lists every mismatch.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { scanKeys, getJson, fetchKvResult } = require('./_lib/kv-rest');

const USER_PREFIX = 'nf_app_binding:v1:user:';
const MEMBER_PREFIX = 'nf_app_binding:v1:member:';

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  try {
    const walletKeys = await scanKeys(baseUrl, token, 'nf_user_data:*');
    const rows = [];
    const ownerCache = new Map();
    for (const key of walletKeys) {
      const username = key.slice('nf_user_data:'.length);
      const record = (await getJson(baseUrl, token, key)) || {};
      const bindId = record.bind_id ? String(record.bind_id).toLowerCase() : null;
      const userBindingRaw = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`${USER_PREFIX}${username.toLowerCase()}`)}`);
      let userBinding = userBindingRaw;
      if (typeof userBindingRaw === 'string') {
        try { userBinding = JSON.parse(userBindingRaw); } catch (_error) { userBinding = null; }
      }
      let userBindingId = null;
      if (userBinding && typeof userBinding === 'object') {
        userBindingId = String(userBinding.user_id || '').trim().toLowerCase() || null;
      } else if (userBindingRaw) {
        userBindingId = String(userBindingRaw).trim().toLowerCase();
      }
      let memberOwner = null;
      if (bindId) {
        if (!ownerCache.has(bindId)) {
          ownerCache.set(bindId, await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`${MEMBER_PREFIX}${bindId}`)}`));
        }
        const owner = ownerCache.get(bindId);
        memberOwner = owner ? String(owner).trim().toLowerCase() : null;
      }
      const problems = [];
      if (bindId && !userBinding) problems.push('binding_record_missing');
      if (bindId && userBindingId && userBindingId !== bindId) problems.push('binding_record_differs');
      if (bindId && memberOwner && memberOwner !== username.toLowerCase()) problems.push('member_owned_by_other');
      if (!bindId && userBindingId) problems.push('wallet_missing_bind_id');
      if (!problems.length) continue;
      rows.push({
        username,
        wallet_bind_id: bindId,
        verified_at: record.bind_id_verified_at || null,
        binding_record_user_id: userBindingId,
        member_owner: memberOwner,
        problems,
      });
    }
    return res.status(200).json({ success: true, wallet_keys: walletKeys.length, broken: rows.length, rows });
  } catch (error) {
    console.error('[admin-binding-audit] error:', error && error.message);
    return res.status(503).json({ error: 'Binding audit unavailable', detail: error && error.message });
  }
};
