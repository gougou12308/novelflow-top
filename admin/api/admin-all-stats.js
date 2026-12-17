// admin-all-stats.js - Returns aggregated stats for ALL KOC promoters.
// Primary source: ad_id_details.json (pipeline pre-aggregated, refreshed every 2h).
// Redis provides submission metadata (linkId/code/bookId/cover).
// Output schema matches frontend expectations:
//   { users: { username: { income, visits, unique, newUsers, totalLinks, completedLinks,
//                           books: [{code,bookId,title,cover,linkId,status,income,visits,unique,newUsers}] } },
//     totals: { income, visits, unique, newUsers, totalLinks, totalUsers },
//     last_updated }

const {
  getAdIdDetails,
  loadAllSubmissions,
  buildAdminAggregation,
  resolveCanon,
} = require('./_lib/stats-data');
const { requireAdminAuth } = require('./_lib/auth');
const { adjustmentKey } = require('./_lib/admin-adjustments');
const { fetchKvResult, kvUpstreamError, scanKeys } = require('./_lib/kv-rest');


const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');

// Legacy `constance.espher` credentials can leave an empty wallet metadata row.
// Keep the verified Cons promotion row as the sole visible KOC entry while
// preserving any alias that carries real financial or activity data.
const DISPLAY_ALIAS_TARGETS = new Map([['constance_espher', 'cons_espher']]);

function isEmptyWalletOnlyAlias(user) {
  if (!user || !user.wallet_only) return false;
  const wallet = user.wallet || user;
  const numericFields = ['total_earned', 'available_balance', 'frozen_total', 'withdrawn_total', 'bonus_balance', 'user_promotion_income', 'income_adjustment'];
  if (numericFields.some(field => Math.abs(Number(wallet[field]) || 0) > 0)) return false;
  return !(Array.isArray(user.books) && user.books.length) &&
    !(Number(user.visits) || Number(user.unique) || Number(user.newUsers));
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET, OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'private, no-store');

  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });

  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });

  try {
    const adData = await getAdIdDetails();
    if (!adData) return res.status(503).json({ error: 'Data pipeline unavailable' });

    // Load all submissions from Redis (nf_subs hash)
    const { subsByUser } = await loadAllSubmissions(KV_URL, KV_TOKEN);

    // Load covers map
    const coversMap = {};
    try {
      const coversArr = await fetchKvResult(KV_URL, KV_TOKEN, '/hgetall/nf_book_covers');
      if (!Array.isArray(coversArr) || coversArr.length % 2 !== 0) {
        throw kvUpstreamError('Redis covers response is invalid');
      }
      for (let i = 0; i < coversArr.length; i += 2) {
        coversMap[coversArr[i]] = coversArr[i + 1];
      }
    } catch (error) {
      // Covers are decorative metadata. A legacy cache type must not hide
      // wallet, attribution, or registration data from the admin table.
      console.warn('[admin-all-stats] cover cache unavailable:', error && error.message);
    }

    // Also load nf_user_data per canon to capture CloudSync books not in nf_subs
    // (For simplicity, we don't load per-user nf_user_data for ALL users in this endpoint;
    //  pipeline's by_promoter already maps most users. Orphan sync handles the rest.)

    // Build admin aggregation keyed by canonical username
    const agg = buildAdminAggregation(adData, subsByUser, coversMap);

    // Referral registrations are stored as distinct child usernames in Redis.
    // Read the set cardinality instead of counting events so retries cannot
    // inflate the per-promoter registration total.
    const referralCounts = {};
    let referralStatsAvailable = true;
    try {
      const referralKeys = await scanKeys(KV_URL, KV_TOKEN, 'nf_referrals:v1:*');
      await Promise.all(referralKeys.map(async key => {
        const parent = key.slice('nf_referrals:v1:'.length);
        if (!parent) return;
        const count = await fetchKvResult(KV_URL, KV_TOKEN, `/scard/${encodeURIComponent(key)}`);
        referralCounts[resolveCanon(parent)] = Math.max(0, Number(count) || 0);
      }));
    } catch (error) {
      referralStatsAvailable = false;
      console.warn('[admin-all-stats] referral index unavailable:', error && error.message);
    }

    // Re-key users by displayName (frontend uses display names in the table),
    // but keep canonical for stability if displayName collides.
    const usersOut = {};
    for (const [canon, u] of Object.entries(agg.users)) {
      const targetCanon = DISPLAY_ALIAS_TARGETS.get(resolveCanon(canon));
      if (targetCanon && agg.users[targetCanon] && isEmptyWalletOnlyAlias(u)) continue;
      // Use displayName as the key (matching frontend expectation of seeing user-friendly name)
      const key = u.displayName || canon;
      // If displayName collides, suffix with canon
      if (usersOut[key]) {
        usersOut[`${key} (${canon})`] = u;
      } else {
        usersOut[key] = u;
      }
      // Keep displayName field as actual display, and add 'username' field for sorting
    }

    // Attach referral counts to the existing KOC rows. App downloads are the
    // existing newUsers metric from the attribution pipeline.
    for (const [key, user] of Object.entries(usersOut)) {
      const canon = resolveCanon(user.username || key);
      user.siteRegistrations = referralStatsAvailable ? (referralCounts[canon] || 0) : null;
      user.appDownloads = Number(user.newUsers) || 0;
    }

    const userKeys = Object.keys(usersOut);
    if (userKeys.length) {
      const keys = userKeys.map(user => adjustmentKey(usersOut[user].username || user));
      const values = await fetchKvResult(
        KV_URL,
        KV_TOKEN,
        `/mget/${keys.map(encodeURIComponent).join('/')}`,
      );
      if (!Array.isArray(values) || values.length < keys.length) {
        throw kvUpstreamError('Redis adjustments response is invalid');
      }
      userKeys.forEach((user, i) => {
        let adjustment = null;
        try { adjustment = values[i] ? (typeof values[i] === 'string' ? JSON.parse(values[i]) : values[i]) : null; } catch (_) {}
        const d = usersOut[user];
        const sourceIncome = Number(d.income) || 0;
        const amount = Number(adjustment && adjustment.amount) || 0;
        d.source_income = Number(sourceIncome.toFixed(2));
        d.gross_promotion_income = d.source_income;
        d.income_adjustment = Number(amount.toFixed(2));
        d.income = Number((sourceIncome + amount).toFixed(2));
        if (adjustment) d.income_adjustment_updated_at = adjustment.updated_at || null;
      });
    }

    const totalsOut = {
      ...agg.totals,
      income: Number(Object.values(usersOut).reduce((sum, user) => sum + (Number(user.income) || 0), 0).toFixed(2)),
      siteRegistrations: referralStatsAvailable
        ? Object.values(referralCounts).reduce((sum, count) => sum + (Number(count) || 0), 0)
        : null,
      appDownloads: Object.values(usersOut).reduce((sum, user) => sum + (Number(user.appDownloads) || 0), 0),
      referralStatsAvailable,
      gross_promotion_income: Number(Object.values(usersOut)
        .reduce((sum, user) => sum + (Number(user.gross_promotion_income) || 0), 0).toFixed(2)),
    };

    return res.json({
      users: usersOut,
      totals: totalsOut,
      last_updated: agg.last_updated,
    });
  } catch (e) {
    console.error('[admin-all-stats] error:', e);
    if (e && e.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'Admin data storage is temporarily unavailable' });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};

module.exports._isEmptyWalletOnlyAlias = isEmptyWalletOnlyAlias;
