// Read-only: which commission mode each wallet actually runs today?
//
// Reports, per account, the mode the payout code will use:
//   active_80        - migrated marker at 80%, or income that starts after the cutoff
//   legacy_carryover - account keeps its historical calculation (no migration marker)
//   review_required  - income source does not reconcile; the amount is unsettled
//   no_income_record - no reporting record, so nothing is credited from CPS
//
// Writes nothing.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { scanKeys, fetchKvResult } = require('./_lib/kv-rest');
const { getDashboardData } = require('./_lib/stats-data');
const {
  buildIncomeProfile,
  creditedIncome,
  getCommissionMigration,
  COMMISSION_EFFECTIVE_DATE,
  COMMISSION_RATE,
  roundMoney,
} = require('./_lib/commission-policy');

const MAX_WALLET_KEYS = 400;

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });

  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  try {
    const dashboardData = await getDashboardData();
    if (!dashboardData) return res.status(503).json({ error: 'Reporting data unavailable' });

    const walletKeys = (await scanKeys(baseUrl, token, 'nf_user_data:*')).slice(0, MAX_WALLET_KEYS);
    const byMode = {};
    const accounts = [];

    for (const key of walletKeys) {
      const username = key.slice('nf_user_data:'.length);
      const raw = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
      let record = raw;
      if (typeof record === 'string') { try { record = JSON.parse(record); } catch (_error) { continue; } }
      if (!record || typeof record !== 'object' || record.disabled) continue;

      const profile = buildIncomeProfile(dashboardData, username);
      const income = creditedIncome(profile, record);
      const migration = getCommissionMigration(record);
      let mode = income.mode;
      if (!profile.found && !migration) mode = 'no_income_record';

      byMode[mode] = (byMode[mode] || 0) + 1;
      if (mode === 'active_80' && income.commissionRate === COMMISSION_RATE && !income.reconciliationRequired) continue;

      const dailyDates = Object.keys(profile.daily || {}).sort();
      accounts.push({
        username,
        mode,
        commission_rate: income.commissionRate,
        effective_date: income.effectiveDate,
        reconciliation_required: income.reconciliationRequired,
        reconciliation_reasons: income.reconciliationReasons,
        credited_income: roundMoney(income.creditedIncome),
        gross_total: roundMoney(profile.grossTotal),
        first_income_date: dailyDates[0] || null,
        last_income_date: dailyDates[dailyDates.length - 1] || null,
        stored_carryover: migration
          ? roundMoney(Math.max(0, Number(migration.historical_gross_income) || 0))
          : 0,
      });
    }

    accounts.sort((a, b) => b.credited_income - a.credited_income);

    return res.status(200).json({
      success: true,
      policy: {
        commission_rate: COMMISSION_RATE,
        default_effective_date: COMMISSION_EFFECTIVE_DATE,
        mode: 'commission_80_v1',
        note: 'The rate applies to income on or after each account\'s effective date.',
      },
      scanned: { wallet_keys: walletKeys.length, accounts: accounts.length },
      counts_by_mode: byMode,
      flagged: accounts.slice(0, 60),
      flagged_total: accounts.length,
    });
  } catch (error) {
    console.error('[admin-commission-audit] error:', error && error.message);
    return res.status(503).json({ error: 'Commission audit unavailable' });
  }
};
