const { requireAdminAuth } = require('./_lib/auth');
const { executeKvCommand, getJson } = require('./_lib/kv-rest');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');

function normalizeUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return /^[\u4e00-\u9fff\u3400-\u4dbfa-z0-9_.@\- ]{1,50}$/.test(username) ? username : null;
}

function normalizeAsset(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const code = value.code == null ? '' : String(value.code).trim().slice(0, 64);
  const linkId = value.linkId == null ? '' : String(value.linkId).trim().slice(0, 128);
  if (!code && !linkId) return null;
  return {
    code: code || null,
    linkId: linkId || null,
    link: value.link ? String(value.link).trim().slice(0, 500) : null,
    bookId: value.bookId ? String(value.bookId).trim().slice(0, 128) : null,
    title: String(value.title || value.bookName || 'Unknown').trim().slice(0, 300) || 'Unknown',
    submittedAt: value.submittedAt ? String(value.submittedAt).slice(0, 64) : null,
  };
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  const username = normalizeUsername(req.body && req.body.username);
  const assets = Array.isArray(req.body && req.body.assets) ? req.body.assets.map(normalizeAsset).filter(Boolean) : [];
  if (!username || !assets.length || assets.length > 100) return res.status(400).json({ error: 'Valid username and assets are required' });
  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });
  const key = `nf_user_data:${username}`;
  const lockKey = `nf_user_data_lock:admin-restore:${username}`;
  try {
    const lock = await executeKvCommand(baseUrl, token, ['SET', lockKey, '1', 'NX', 'EX', '30']);
    if (lock !== 'OK') return res.status(409).json({ error: 'Wallet is busy' });
    try {
      const current = (await getJson(baseUrl, token, key)) || {};
      const existing = Array.isArray(current.myBooks) ? current.myBooks : [];
      const seen = new Set(existing.flatMap(item => [item && item.linkId, item && item.code].filter(Boolean).map(String)));
      const additions = [];
      for (const asset of assets) {
        const ids = [asset.linkId, asset.code].filter(Boolean).map(String);
        if (ids.some(id => seen.has(id))) continue;
        ids.forEach(id => seen.add(id));
        additions.push({ ...asset, createdAt: asset.submittedAt || new Date().toISOString() });
      }
      const next = { ...current, myBooks: existing.concat(additions) };
      await executeKvCommand(baseUrl, token, ['SET', key, JSON.stringify(next)]);
      return res.status(200).json({ success: true, username, added: additions.length, total: next.myBooks.length });
    } finally {
      await executeKvCommand(baseUrl, token, ['DEL', lockKey]).catch(() => {});
    }
  } catch (error) {
    console.error('[admin-restore-promotion-assets] error:', error);
    return res.status(503).json({ error: 'Asset restore unavailable' });
  }
};
