const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { canonUser, kvGet, kvSet, adjustmentKeysResolved, readAdjustment } = require('./_lib/admin-adjustments');
const { requireAdminAuth } = require('./_lib/auth');
const { fetchKvResult } = require('./_lib/kv-rest');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });
  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });

  const username = canonUser(req.query.username || (req.body && req.body.username));
  if (!username) return res.status(400).json({ error: 'username required' });

  try {
    if (req.method === 'GET') {
      const found = await readAdjustment(KV_URL, KV_TOKEN, username);
      return res.json({ success: true, username, ...(found ? { key: found.key } : {}), adjustment: (found && found.value) || { amount: 0 } });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    // Removing a correction is a real operation: once the underlying data is
    // recovered the hand-entered amount must go away instead of lingering.
    if (req.body && (req.body.delete === true || req.body.delete === '1')) {
      const keys = await adjustmentKeysResolved(username);
      const deleted = [];
      for (const key of keys) {
        const result = await fetchKvResult(KV_URL, KV_TOKEN, `/del/${encodeURIComponent(key)}`);
        deleted.push({ key, result });
      }
      return res.json({ success: true, username, deleted });
    }
    const amount = Number(req.body && req.body.amount);
    if (!Number.isFinite(amount) || amount < -100000000 || amount > 100000000) {
      return res.status(400).json({ error: 'amount must be a valid number' });
    }
    const adjustment = {
      amount: Number(amount.toFixed(2)),
      note: String((req.body && req.body.note) || '').slice(0, 500),
      updated_at: new Date().toISOString(),
      updated_by: payload.user || payload.username || 'admin',
    };
    // Write under the canonical reporting identity the dashboard reads.
    const keys = await adjustmentKeysResolved(username);
    const writeKey = keys[keys.length - 1];
    await kvSet(KV_URL, KV_TOKEN, writeKey, adjustment);
    return res.json({ success: true, username, key: writeKey, adjustment });
  } catch (err) {
    console.error('[admin-adjustments]', err);
    if (err && err.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'Income adjustment storage is temporarily unavailable' });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};
