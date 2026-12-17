'use strict';

// Recovered CPS income for a member (read-only side).
//
// Legacy promotion codes predate pipeline ownership, so the ad platform reports
// their revenue with no username while the member's own submission rows still
// identify the assets. The recovery tool stores the reconciled per-day income
// here; the wallet folds it into the income profile so the amount is derived
// from data instead of an operator-entered correction.
const { getJson } = require('./kv-rest');

const RECOVERED_INCOME_PREFIX = 'nf_recovered_income:';

function roundMoney(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.round(numeric * 100) / 100 : 0;
}

function normalizeDaily(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const daily = {};
  for (const [date, amount] of Object.entries(value)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const numeric = Number(amount);
    if (Number.isFinite(numeric) && numeric !== 0) daily[date] = roundMoney(numeric);
  }
  return daily;
}

function parseRecoveredRecord(raw) {
  if (raw === null || raw === undefined) return null;
  let record = raw;
  if (typeof raw === 'string') {
    try { record = JSON.parse(raw); } catch (_error) { return null; }
  }
  if (!record || typeof record !== 'object') return null;
  const daily = normalizeDaily(record.daily);
  const total = roundMoney(record.total !== undefined
    ? record.total
    : Object.values(daily).reduce((sum, amount) => sum + amount, 0));
  if (!total && !Object.keys(daily).length) return null;
  return {
    daily,
    total,
    assets: Array.isArray(record.assets) ? record.assets : [],
    source: record.source || 'recovered_submission_evidence',
    computed_at: record.computed_at || null,
  };
}

async function loadRecoveredIncome(url, token, usernames) {
  if (!url || !token) return null;
  const candidates = Array.from(new Set((Array.isArray(usernames) ? usernames : [usernames])
    .map(name => String(name || '').trim().toLowerCase())
    .filter(Boolean)));
  for (const name of candidates) {
    const key = `${RECOVERED_INCOME_PREFIX}${name}`;
    let raw;
    try {
      raw = await getJson(url, token, key);
    } catch (_error) {
      continue;
    }
    const record = parseRecoveredRecord(raw);
    if (record) return { ...record, key, username: name };
  }
  return null;
}

function applyRecoveredIncome(profile, recovered) {
  if (profile?.attributionMode === 'verified_asset_ledger') return profile;
  if (!profile || !recovered) return profile;
  const daily = { ...(profile.daily || {}) };
  let added = 0;
  for (const [date, amount] of Object.entries(recovered.daily)) {
    daily[date] = roundMoney((Number(daily[date]) || 0) + amount);
    added = roundMoney(added + amount);
  }
  if (!added) return profile;
  return {
    ...profile,
    daily,
    dailyTotal: roundMoney((Number(profile.dailyTotal) || 0) + added),
    grossTotal: roundMoney((Number(profile.grossTotal) || 0) + added),
    found: true,
    recoveredIncome: added,
    recoveredAssets: recovered.assets.length,
  };
}

module.exports = {
  RECOVERED_INCOME_PREFIX,
  applyRecoveredIncome,
  loadRecoveredIncome,
  normalizeDaily,
  parseRecoveredRecord,
};
