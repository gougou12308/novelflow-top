const { setCORSHeaders, handlePreflight } = require("./_lib/cors");
const { requireAdminAuth } = require('./_lib/auth');


// Admin KV Dump - proxy to dashboard's KV, with admin auth

module.exports = async (req, res) => {
  setCORSHeaders(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (handlePreflight(req, res)) return;

  // Auth check
  const payload = requireAdminAuth(req);
  if (!payload) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const KV_URL = process.env.KV_REST_API_URL;
  const KV_TOKEN = process.env.KV_REST_API_TOKEN;
  if (!KV_URL || !KV_TOKEN) {
    return res.status(500).json({ error: 'KV not configured' });
  }

  try {
    // Get all submissions
    const subsResp = await fetch(`${KV_URL}/hgetall/nf_subs`, {
      headers: { Authorization: `Bearer ${KV_TOKEN}` }
    });
    const subsData = await subsResp.json();
    
    // Parse hgetall result: ["field1","val1","field2","val2",...]
    const submissions = {};
    if (Array.isArray(subsData.result)) {
      for (let i = 0; i < subsData.result.length; i += 2) {
        const key = subsData.result[i];
        const val = subsData.result[i + 1];
        try {
          const parsed = JSON.parse(val);
          parsed._key = key;
          submissions[key] = parsed;
        } catch {
          submissions[key] = val;
        }
      }
    }

    // Get all user sets
    // Scan for nf_user_subs:* keys
    const keysResp = await fetch(`${KV_URL}/keys/nf_user_subs:*`, {
      headers: { Authorization: `Bearer ${KV_TOKEN}` }
    });
    const keysData = await keysResp.json();
    const users = {};
    if (Array.isArray(keysData.result)) {
      for (const key of keysData.result) {
        const username = key.replace('nf_user_subs:', '');
        const setResp = await fetch(`${KV_URL}/smembers/${key}`, {
          headers: { Authorization: `Bearer ${KV_TOKEN}` }
        });
        const setData = await setResp.json();
        users[username] = setData.result || [];
      }
    }

    // Get next code
    const ncResp = await fetch(`${KV_URL}/get/nf_next_code`, {
      headers: { Authorization: `Bearer ${KV_TOKEN}` }
    });
    const ncData = await ncResp.json();
    const nextCode = ncData.result || '?';

    return res.json({ submissions, users, nextCode, totalSubs: Object.keys(submissions).length });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
