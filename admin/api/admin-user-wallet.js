/**
 * admin-user-wallet.js — Per-user wallet info for admin panel
 * GET /api/admin-user-wallet?username=xxx
 *
 * Uses the same commission_80_v1 balance policy as the user dashboard.
 *   frozen = pendingTotal
 *
 * Sources:
 *  - Redis (nf_user_data:{username}): bonus_balance, withdrawals[]
 *  - Dashboard data.json (via _lib/stats-data): lifetime and true daily DN income
 */
const { getDashboardData } = require('./_lib/stats-data');
const { requireAdminAuth } = require('./_lib/auth');
const { getJson } = require('./_lib/kv-rest');
const { computeWalletBalances } = require('./_lib/commission-policy');
const { isSystemStatsBucket } = require('./_lib/promoter-access');
const { loadMemberWalletContext } = require('./_lib/member-wallet-key');


const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');

function canonUser(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.length > 50) return null;
  if (!/^[\u4e00-\u9fff\u3400-\u4dbfa-zA-Z0-9_.@\- ]{1,50}$/.test(s)) return null;
  return s.toLowerCase();
}

async function kvGet(key) { return getJson(KV_URL, KV_TOKEN, key); }

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });

  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });

  const rawUser = req.query.username;
  const username = canonUser(rawUser);
  if (!username) return res.status(400).json({ error: 'username required' });
  if (isSystemStatsBucket(username)) {
    return res.status(400).json({ error: 'System statistics buckets do not have wallets' });
  }

  try {
    const dashboardData = await getDashboardData();
    if (!dashboardData || !dashboardData.users) {
      return res.status(503).json({ error: 'Income source unavailable' });
    }
    // Same record and same recovered income as the member's own page.
    const context = await loadMemberWalletContext(KV_URL, KV_TOKEN, dashboardData, username);
    const redisKey = context.ledgerKey;
    const userData = context.userData;
    const incomeProfile = context.incomeProfile;
    const adjustment = await kvGet(`nf_admin_income_adjustment:${context.sourceKey || username}`);
    const balances = computeWalletBalances(userData, incomeProfile, adjustment && adjustment.amount);
    return res.status(200).json({
      success: true,
      username,
      wallet_key: redisKey,
      wallet_spellings: context.records,
      formula: 'withdrawable_balance = max(0, reward_income_total + legacy_earnings_carryover + promotion_income_total + income_adjustment - withdrawn_total - pending_withdrawal_total)',
      recovered_income: Number(incomeProfile?.recoveredIncome) || 0,
      ...balances,
      review_required: context.reviewReasons.length > 0,
      review_reasons: context.reviewReasons,
    });
  } catch (err) {
    console.error('[admin-user-wallet] error:', err);
    if (err && err.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'Wallet storage is temporarily unavailable' });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};
