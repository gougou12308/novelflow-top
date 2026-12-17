/**
 * Read or flip a runtime feature switch.
 *
 * GET  /api/admin-feature-flag?name=video_generation
 * POST /api/admin-feature-flag { name: 'video_generation', enabled: false }
 *
 * The dashboard reads the same key, so a flip takes effect immediately without
 * a deployment.
 */
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult } = require('./_lib/kv-rest');

const ALLOWED_FLAGS = new Map([
  ['video_generation', 'nf_feature:video_generation'],
]);

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });

  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  const body = req.body || {};
  const name = String(body.name || req.query.name || '').trim().toLowerCase();
  const key = ALLOWED_FLAGS.get(name);
  if (!key) return res.status(400).json({ error: 'Unknown flag', allowed: Array.from(ALLOWED_FLAGS.keys()) });

  try {
    if (req.method === 'GET') {
      const raw = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
      return res.status(200).json({ success: true, name, key, value: raw === null || raw === undefined ? null : String(raw) });
    }
    const enabled = body.enabled === true || body.enabled === '1' || body.enabled === 1
      ? true
      : (body.enabled === false || body.enabled === '0' || body.enabled === 0 ? false : null);
    if (enabled === null) return res.status(400).json({ error: 'enabled must be true or false' });
    const value = enabled ? 'on' : 'off';
    await fetchKvResult(baseUrl, token, `/set/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: value,
    });
    const saved = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
    return res.status(200).json({
      success: true,
      name,
      key,
      value: saved === null || saved === undefined ? value : String(saved),
      updated_by: payload.user || 'admin',
      updated_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-feature-flag] error:', error && error.message);
    return res.status(503).json({ error: 'Feature flag storage unavailable' });
  }
};
