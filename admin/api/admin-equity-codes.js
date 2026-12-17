const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { requireAdminAuth } = require('./_lib/auth');
const { getAdIdDetails } = require('./_lib/stats-data');
const { scanJsonValues } = require('./_lib/kv-rest');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

async function scanEquity() {
  return (await scanJsonValues(KV_URL, KV_TOKEN, 'nf_equity_code:*'))
    .map(row => row.data)
    .filter(data => data && typeof data === 'object');
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });
  try {
    const [records, adData] = await Promise.all([scanEquity(), getAdIdDetails()]);
    if (!adData) return res.status(503).json({ error: 'Data pipeline unavailable' });
    const byId = (adData && adData.ad_ids) || {};
    const now = Date.now();
    const codes = records.map(record => {
      const code = String(record.code || '');
      const stat = byId[code] || byId[`invite:${code}`] || {};
      const stats = stat.stats || {};
      const status = record.status === 'unbound' ? 'unbound' : (Number(record.endTime) && Number(record.endTime) <= now ? 'expired' : (record.status || 'active'));
      return {
        ...record,
        status,
        usage: { visits: Number(stats.pull_uv) || 0, new_users: Number(stats.new_uv) || 0, income: Number(stats.dn_income) || 0 },
      };
    });
    codes.sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
    const summary = codes.reduce((s, c) => { s.total += 1; s[c.status] = (s[c.status] || 0) + 1; s.visits += c.usage.visits; s.income += c.usage.income; return s; }, { total: 0, active: 0, expired: 0, unbound: 0, visits: 0, income: 0 });
    summary.income = Number(summary.income.toFixed(2));
    return res.json({ success: true, codes, summary, last_updated: new Date().toISOString() });
  } catch (err) {
    console.error('[admin-equity-codes]', err);
    if (err && err.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'Equity code storage is temporarily unavailable' });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};
