const SYSTEM_STATS_BUCKETS = new Set(['_unmapped']);

function canonizePromoter(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  return raw
    .replace(/[\s\-\u2013\u2014.\u00b7@#$%^&*()+=[\]{};:'"<>/\\|!?~`]+/g, '_')
    .replace(/__+/g, '_')
    .replace(/^_|_$/g, '');
}

function isSystemStatsBucket(value) {
  return SYSTEM_STATS_BUCKETS.has(String(value || '').trim().toLowerCase());
}

module.exports = {
  SYSTEM_STATS_BUCKETS,
  canonizePromoter,
  isSystemStatsBucket,
};
