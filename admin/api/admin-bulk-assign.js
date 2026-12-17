const { setCORSHeaders, handlePreflight } = require("./_lib/cors");
const { requireAdminAuth } = require('./_lib/auth');


// Admin bulk assign anonymous records - proxy with auth

module.exports = async (req, res) => {
  setCORSHeaders(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (handlePreflight(req, res)) return;

  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { username, codes } = req.body || {};
  if (!username || !Array.isArray(codes) || !codes.length) {
    return res.status(400).json({ error: 'username and codes[] required' });
  }

  const KV_URL = process.env.KV_REST_API_URL;
  const KV_TOKEN = process.env.KV_REST_API_TOKEN;

  try {
    let assigned = 0;
    for (const code of codes) {
      // Get entry from KV
      const getResp = await fetch(`${KV_URL}/hget/nf_subs/${code}`, {
        headers: { Authorization: `Bearer ${KV_TOKEN}` }
      });
      const getData = await getResp.json();
      if (!getData.result) continue;

      const entry = typeof getData.result === 'string' ? JSON.parse(getData.result) : getData.result;

      // Only reassign if current user is Anonymous
      if ((entry.discordUsername || entry.username) !== 'Anonymous') continue;

      // Remove from Anonymous user set
      await fetch(`${KV_URL}/srem/nf_user_subs:Anonymous/${code}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${KV_TOKEN}` }
      });

      // Update entry username
      entry.discordUsername = username;
      entry.reassignedAt = new Date().toISOString();

      // Save back to KV
      await fetch(`${KV_URL}/hset/nf_subs/${code}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(JSON.stringify(entry))
      });

      // Add to new user set
      await fetch(`${KV_URL}/sadd/nf_user_subs:${username}/${code}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${KV_TOKEN}` }
      });

      assigned++;
    }

    return res.json({ assigned, total: codes.length });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
