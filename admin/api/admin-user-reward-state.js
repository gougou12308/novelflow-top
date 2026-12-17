const { requireAdminAuth } = require('./_lib/auth');
const { getJson, fetchKvResult } = require('./_lib/kv-rest');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');

function normalizeUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return /^[\u4e00-\u9fff\u3400-\u4dbfa-z0-9_.@\- ]{1,50}$/.test(username) ? username : null;
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  const username = normalizeUsername(req.query && req.query.username);
  if (!username) return res.status(400).json({ error: 'username required' });
  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });
  try {
    const data = (await getJson(baseUrl, token, `nf_user_data:${username}`)) || {};
    const bindId = typeof data.bind_id === 'string' && data.bind_id ? data.bind_id : null;
    // Support diagnostic: the reward claim path needs the verified NovelFlow
    // binding pair, so surface it next to the stored bind_id instead of making
    // the operator guess why a claim is rejected.
    let binding = null;
    let bindingOwner = null;
    let entitlement = null;
    let firstBindMarker = null;
    // Each lookup is isolated: the member key holds a plain username, so a
    // JSON parse failure there must not skip the remaining diagnostics.
    async function readJson(key) {
      try { return await getJson(baseUrl, token, key); } catch (_error) { return null; }
    }
    async function readRaw(key) {
      try { return await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`); } catch (_error) { return null; }
    }
    if (bindId) {
      binding = await readJson(`nf_app_binding:v1:user:${username}`);
      bindingOwner = await readRaw(`nf_app_binding:v1:member:${String(bindId).toLowerCase()}`);
      entitlement = await readJson(`nf_vip_event:v1:${username}`);
      firstBindMarker = await readRaw(`nf_first_bind_vip:v1:${bindId}`);
    }
    return res.status(200).json({
      username,
      bind_id: bindId,
      bind_id_verified_at: data.bind_id_verified_at || null,
      vip_days: Number(data.vip_days) || 0,
      points: Number(data.points) || 0,
      checkin: data.checkin || null,
      claimed: data.claimed || null,
      streak_grand_claimed: data.streak_grand_claimed || null,
      streak_grand_vip_pending: data.streak_grand_vip_pending || null,
      streak_grand_sequence: Number(data.streak_grand_sequence) || 0,
      first_bind_vip_at: data.first_bind_vip_at || null,
      first_bind_marker: firstBindMarker || null,
      vip_exchange_sequence: Number(data.vip_exchange_sequence) || 0,
      binding,
      binding_owner: bindingOwner,
      vip_event_totals: entitlement && typeof entitlement === 'object'
        ? {
            total_days: Number(entitlement.total_days) || 0,
            granted_days: Number(entitlement.granted_days) || 0,
            last_source: entitlement.last_source || null,
          }
        : null,
    });
  } catch (error) {
    console.error('[admin-user-reward-state] error:', error);
    return res.status(503).json({ error: 'Reward state unavailable' });
  }
};
