const { requireAdminAuth } = require('./_lib/auth');
const { executeKvCommand, getJson } = require('./_lib/kv-rest');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');

function normalizeUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return /^[\u4e00-\u9fff\u3400-\u4dbfa-z0-9_.@\- ]{1,50}$/.test(username) ? username : null;
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  const username = normalizeUsername(req.body && req.body.username);
  const ids = Array.isArray(req.body && req.body.ids) ? new Set(req.body.ids.map(String)) : new Set();
  if (!username || !ids.size || ids.size > 200) return res.status(400).json({ error: 'Valid username and ids are required' });
  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });
  const key = `nf_user_data:${username}`;
  try {
    const current = (await getJson(baseUrl, token, key)) || {};
    const existing = Array.isArray(current.myBooks) ? current.myBooks : [];
    const kept = existing.filter(item => ![item && item.linkId, item && item.code].filter(Boolean).some(id => ids.has(String(id))));
    const removed = existing.length - kept.length;
    if (removed) await executeKvCommand(baseUrl, token, ['SET', key, JSON.stringify({ ...current, myBooks: kept })]);
    return res.status(200).json({ success: true, username, removed, total: kept.length });
  } catch (error) {
    console.error('[admin-remove-promotion-assets] error:', error);
    return res.status(503).json({ error: 'Asset removal unavailable' });
  }
};
