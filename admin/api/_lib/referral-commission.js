function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function grossIncomeSince(adData, promoterKey, effectiveDate) {
  if (!adData || !promoterKey) return { gross: 0, days: 0 };
  let gross = 0;
  const days = new Set();
  const promoterEntry = adData.by_promoter && adData.by_promoter[promoterKey];
  const allowedAssets = new Set([
    ...((promoterEntry && promoterEntry.links) || []).map(String),
    ...((promoterEntry && promoterEntry.codes) || []).map(String),
  ]);
  for (const [assetKey, entry] of Object.entries(adData.ad_ids || {})) {
    const taggedOwner = String(entry && entry.username_canon || '').toLowerCase();
    const assetId = String(entry && (entry.ad_id || entry.id || assetKey) || '');
    if (allowedAssets.size && !allowedAssets.has(assetId) && taggedOwner !== promoterKey) continue;
    if (!allowedAssets.size && taggedOwner !== promoterKey) continue;
    const dailyRows = Array.isArray(entry.daily)
      ? entry.daily
      : Object.entries(entry.daily || {}).map(([dt, values]) => ({ dt, ...(values || {}) }));
    for (const row of dailyRows) {
      const date = String(row && row.dt || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < effectiveDate) continue;
      gross += Number(row.dn_income) || 0;
      days.add(date);
    }
  }
  return { gross: roundMoney(gross), days: days.size };
}

module.exports = { grossIncomeSince, roundMoney };
