const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { requireAdminAuth } = require('./_lib/auth');
const { getAdIdDetails } = require('./_lib/stats-data');
const { scanJsonValues } = require('./_lib/kv-rest');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

async function scanValues(match) { return scanJsonValues(KV_URL, KV_TOKEN, match); }

function dailyObject(entry) {
  if (Array.isArray(entry)) return entry.reduce((out, item) => {
    if (item && item.dt) out[item.dt] = item;
    return out;
  }, {});
  return entry && typeof entry === 'object' ? entry : {};
}

function ageHours(value) {
  const time = value ? new Date(value).getTime() : 0;
  return time ? Math.max(0, (Date.now() - time) / 3600000) : null;
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });

  try {
    const days = Math.min(30, Math.max(7, Number(req.query.days) || 14));
    const [adData, userRows, equityRows] = await Promise.all([
      getAdIdDetails(),
      scanValues('nf_user_data:*'),
      scanValues('nf_equity_code:*'),
    ]);
    if (!adData) return res.status(503).json({ error: 'Data pipeline unavailable' });

    const daily = {};
    const assets = Object.values(adData.ad_ids || {});
    for (const asset of assets) {
      const rows = dailyObject(asset && asset.daily);
      for (const [date, value] of Object.entries(rows)) {
        if (!daily[date]) daily[date] = { date, income: 0, visits: 0, new_users: 0, assets: 0 };
        daily[date].income += Number(value && value.dn_income) || 0;
        daily[date].visits += Number(value && value.pull_uv) || 0;
        daily[date].new_users += Number(value && value.new_uv) || 0;
        daily[date].assets += 1;
      }
    }
    const trend = Object.values(daily).sort((a, b) => a.date.localeCompare(b.date)).slice(-days).map(item => ({
      date: item.date,
      income: Number(item.income.toFixed(2)),
      visits: Math.round(item.visits),
      new_users: Math.round(item.new_users),
      assets: item.assets,
    }));

    const withdrawals = userRows.flatMap(row => Array.isArray(row.data && row.data.withdrawals)
      ? row.data.withdrawals.map(item => ({ ...item, username: String(row.key).replace(/^nf_user_data:/, '') }))
      : []);
    const pending = withdrawals.filter(item => String(item.status || 'pending').toLowerCase() === 'pending');
    const approved = withdrawals.filter(item => String(item.status || '').toLowerCase() === 'approved');
    const now = Date.now();
    const equity = equityRows.map(row => row.data || {}).filter(Boolean);
    const activeEquity = equity.filter(item => item.status !== 'unbound' && (!Number(item.endTime) || Number(item.endTime) > now));
    const expiredEquity = equity.filter(item => item.status === 'unbound' || (Number(item.endTime) > 0 && Number(item.endTime) <= now));
    const pipelineLastUpdated = adData.last_updated || null;
    const pipelineAgeHours = ageHours(pipelineLastUpdated);
    const alerts = [];
    if (pipelineAgeHours === null || pipelineAgeHours > 6) alerts.push({ level: 'critical', code: 'pipeline_stale', title: '数据管道超过 6 小时未更新', value: pipelineLastUpdated || '未知' });
    if (pending.length) alerts.push({ level: 'warning', code: 'withdrawals_pending', title: '有提现申请待处理', value: `${pending.length} 笔 / $${pending.reduce((sum, item) => sum + (Number(item.amount) || 0), 0).toFixed(2)}` });
    if (expiredEquity.length) alerts.push({ level: 'info', code: 'equity_expired', title: '权益码需要关注有效期', value: `${expiredEquity.length} 个已过期或已解绑` });
    if (!alerts.length) alerts.push({ level: 'ok', code: 'all_clear', title: '当前没有需要处理的告警', value: '系统运行正常' });

    return res.json({
      success: true,
      trend,
      summary: {
        pipeline_last_updated: pipelineLastUpdated,
        pipeline_age_hours: pipelineAgeHours === null ? null : Number(pipelineAgeHours.toFixed(1)),
        asset_count: assets.length,
        user_count: userRows.length,
        pending_withdrawals: pending.length,
        pending_withdrawal_amount: Number(pending.reduce((sum, item) => sum + (Number(item.amount) || 0), 0).toFixed(2)),
        approved_withdrawal_amount: Number(approved.reduce((sum, item) => sum + (Number(item.amount) || 0), 0).toFixed(2)),
        equity_active: activeEquity.length,
        equity_expired: expiredEquity.length,
      },
      alerts,
      last_updated: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[admin-monitoring]', err);
    if (err && err.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'Monitoring storage is temporarily unavailable' });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};
