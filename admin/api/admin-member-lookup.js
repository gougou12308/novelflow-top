// Read-only: show the member-registry rows that match a username, email or
// member id, plus the local credential keys stored for them.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { scanKeys, fetchKvResult } = require('./_lib/kv-rest');

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  const query = String(req.query.username || '').trim().toLowerCase();
  if (!query) return res.status(400).json({ error: 'username required' });

  try {
    const memberKeys = await scanKeys(baseUrl, token, 'nf_member*');
    const members = [];
    for (const key of memberKeys) {
      const value = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
      if (value === null || value === undefined) continue;
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      if (!text.toLowerCase().includes(query)) continue;
      members.push({ key, value: typeof value === 'string' ? value.slice(0, 400) : value });
    }
    const passKeys = (await scanKeys(baseUrl, token, 'nf_user_pass:*'))
      .filter(key => key.slice('nf_user_pass:'.length).toLowerCase().includes(query));
    const passOwners = [];
    for (const key of passKeys) {
      const owner = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`nf_user_pass_owner:${key.slice('nf_user_pass:'.length)}`)}`);
      passOwners.push({ key, owner: owner || null });
    }
    const identityOwners = await scanKeys(baseUrl, token, 'nf_identity_owner:*');
    const identity = [];
    for (const key of identityOwners) {
      if (!key.slice('nf_identity_owner:'.length).toLowerCase().includes(query)) continue;
      identity.push({ key, value: await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`) });
    }
    return res.status(200).json({ success: true, query, members, pass_owners: passOwners, identity_owners: identity });
  } catch (error) {
    return res.status(503).json({ error: 'Lookup unavailable', detail: error && error.message });
  }
};
