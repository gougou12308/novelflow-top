// Reconcile CPS income the ad pipeline never attributed to a username.
//
// The member's own submission rows identify those assets, so the income can be
// credited from data instead of an operator-entered correction. Default is a
// dry run; `confirm=1` stores the reconciled daily income, `clear=1` removes it.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult } = require('./_lib/kv-rest');
const { kvSet } = require('./_lib/admin-adjustments');
const { canonize, getAdIdDetails, resolveCanon } = require('./_lib/stats-data');
const {
  buildIncomeProfile,
  computeWalletBalances,
  getCommissionMigration,
  roundMoney,
} = require('./_lib/commission-policy');
const { applyRecoveredIncome, RECOVERED_INCOME_PREFIX } = require('./_lib/recovered-income');
const { resolveWalletPrimaryUsername } = require('./_lib/wallet-storage');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const MAX_SUB_KEYS = 800;

function setKeyCandidates(rawUsername) {
  const candidates = new Set();
  const push = (value) => {
    const name = String(value || '').trim().toLowerCase();
    if (!name) return;
    candidates.add(name);
    candidates.add(name.replace(/\s+/g, '_'));
    candidates.add(name.replace(/_/g, ' '));
    candidates.add(name.replace(/_/g, '.'));
    candidates.add(name.replace(/^@+/, ''));
  };
  push(rawUsername);
  try { push(resolveCanon(rawUsername)); } catch (_error) { /* canonical fallback */ }
  try { push(canonize(rawUsername)); } catch (_error) { /* canonical fallback */ }
  return Array.from(candidates).filter(Boolean);
}

function submissionAssetIds(record) {
  const ids = [];
  const linkId = record && record.linkId ? String(record.linkId).trim() : '';
  const code = record && record.code ? String(record.code).trim() : '';
  if (linkId && linkId !== 'undefined' && linkId !== 'null') ids.push(linkId);
  if (record && record.inviteCode) ids.push(`invite:${String(record.inviteCode).trim()}`);
  else if (code && code !== linkId && code !== 'undefined' && code !== 'null') ids.push(code);
  return Array.from(new Set(ids));
}

function dailyNetIncome(entry) {
  const daily = {};
  const rows = Array.isArray(entry && entry.daily)
    ? entry.daily
    : Object.entries((entry && entry.daily) || {}).map(([dt, row]) => ({ dt, ...row }));
  for (const row of rows) {
    if (!row || !row.dt) continue;
    const amount = Number(row.dn_income);
    if (!Number.isFinite(amount) || amount === 0) continue;
    daily[row.dt] = roundMoney((daily[row.dt] || 0) + amount);
  }
  if (!Object.keys(daily).length) {
    const total = Number(entry && entry.stats && entry.stats.dn_income);
    const date = (entry && entry.stats && entry.stats.dt) || null;
    if (Number.isFinite(total) && total && date) daily[date] = roundMoney(total);
  }
  return daily;
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!KV_URL || !KV_TOKEN) return res.status(503).json({ error: 'KV not configured' });

  const rawUsername = String(req.query.username || '').trim();
  if (!rawUsername) return res.status(400).json({ error: 'username required' });
  const confirm = String(req.query.confirm || '') === '1';
  const clear = String(req.query.clear || '') === '1';
  const reporting = String(resolveCanon(rawUsername) || canonize(rawUsername) || rawUsername).toLowerCase();
  const storageKey = `${RECOVERED_INCOME_PREFIX}${reporting}`;

  try {
    if (clear) {
      await fetchKvResult(KV_URL, KV_TOKEN, `/del/${encodeURIComponent(storageKey)}`);
      return res.status(200).json({ success: true, cleared: storageKey });
    }

    const adData = await getAdIdDetails();
    if (!adData) return res.status(503).json({ error: 'Data pipeline unavailable' });

    const setKeys = [];
    for (const candidate of setKeyCandidates(rawUsername)) {
      const members = await fetchKvResult(KV_URL, KV_TOKEN, `/smembers/nf_user_subs:${encodeURIComponent(candidate)}`);
      if (Array.isArray(members) && members.length) setKeys.push({ candidate, members: members.map(String) });
    }
    const subKeys = Array.from(new Set(setKeys.flatMap(item => item.members))).slice(0, MAX_SUB_KEYS);

    const daily = {};
    const assets = [];
    const seen = new Set();
    for (const subKey of subKeys) {
      const raw = await fetchKvResult(KV_URL, KV_TOKEN, `/hget/nf_subs/${encodeURIComponent(subKey)}`);
      if (raw === null || raw === undefined) continue;
      let sub = raw;
      if (typeof raw === 'string') { try { sub = JSON.parse(raw); } catch (_error) { continue; } }
      if (!sub || typeof sub !== 'object') continue;
      for (const assetId of submissionAssetIds(sub)) {
        if (seen.has(assetId)) continue;
        const entry = adData.ad_ids[assetId];
        if (!entry || entry.username_canon) continue;
        seen.add(assetId);
        const assetDaily = dailyNetIncome(entry);
        for (const [date, amount] of Object.entries(assetDaily)) {
          daily[date] = roundMoney((daily[date] || 0) + amount);
        }
        assets.push({
          ad_id: assetId,
          channel: entry.channel || null,
          dn_income: roundMoney((entry.stats || {}).dn_income),
          first_seen: Object.keys(assetDaily).sort()[0] || null,
        });
      }
    }

    const total = roundMoney(Object.values(daily).reduce((sum, amount) => sum + amount, 0));

    const dashboardData = await require('./_lib/stats-data').getDashboardData();
    const baseProfile = buildIncomeProfile(dashboardData, reporting);
    const recovered = { daily, total, assets, source: 'legacy_submission_evidence' };
    const mergedProfile = applyRecoveredIncome(baseProfile, recovered);
    // One person can carry several wallet spellings. Report every record so the
    // operator sees the same number the member's own login resolves to.
    const walletCandidates = Array.from(new Set([
      String(rawUsername).trim().toLowerCase(),
      reporting,
      resolveWalletPrimaryUsername(rawUsername),
      ...setKeyCandidates(rawUsername),
    ].filter(Boolean)));
    const walletRecords = [];
    for (const candidate of walletCandidates) {
      const rawRecord = await fetchKvResult(KV_URL, KV_TOKEN, `/get/nf_user_data:${encodeURIComponent(candidate)}`);
      if (rawRecord === null || rawRecord === undefined) continue;
      let record = rawRecord;
      if (typeof rawRecord === 'string') { try { record = JSON.parse(rawRecord); } catch (_error) { continue; } }
      if (!record || typeof record !== 'object') continue;
      const migration = getCommissionMigration(record);
      const effectiveDate = (migration && migration.effective_date) || '2026-08-21';
      const preCutoff = roundMoney(Object.entries(daily)
        .filter(([date]) => date < effectiveDate)
        .reduce((sum, [, amount]) => sum + amount, 0));
      walletRecords.push({
        wallet_key: candidate,
        effective_date: effectiveDate,
        migrated: Boolean(migration),
        pre_cutoff_amount: preCutoff,
        post_cutoff_amount: roundMoney(total - preCutoff),
        before: computeWalletBalances(record, baseProfile, 0),
        after: computeWalletBalances(record, mergedProfile, 0),
      });
    }
    const walletRecord = walletRecords.length
      ? walletRecords[walletRecords.length - 1].wallet_key
      : reporting;
    const effectiveDate = walletRecords.length ? walletRecords[0].effective_date : '2026-08-21';
    const preCutoff = walletRecords.length ? walletRecords[0].pre_cutoff_amount : 0;

    const response = {
      success: true,
      username: rawUsername,
      reporting_key: reporting,
      storage_key: storageKey,
      applied: confirm,
      set_keys_used: setKeys.map(item => ({ key: item.candidate, members: item.members.length })),
      assets_found: assets.length,
      recovered_total: total,
      recovered_dates: { first: Object.keys(daily).sort()[0] || null, last: Object.keys(daily).sort().reverse()[0] || null },
      effective_date: effectiveDate,
      pre_cutoff_amount: preCutoff,
      post_cutoff_amount: roundMoney(total - preCutoff),
      wallet_records: walletRecords,
      assets: assets.slice(0, 80),
    };

    if (confirm && total) {
      await kvSet(KV_URL, KV_TOKEN, storageKey, {
        daily,
        total,
        assets,
        source: 'legacy_submission_evidence',
        effective_date: effectiveDate,
        computed_at: new Date().toISOString(),
      });
      response.stored = true;
    }

    return res.status(200).json(response);
  } catch (error) {
    console.error('[admin-recover-income] error:', error && error.message);
    return res.status(503).json({ error: 'Income recovery unavailable', detail: error && error.message });
  }
};
