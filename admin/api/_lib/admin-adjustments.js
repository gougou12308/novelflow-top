const { getAuthPayload } = require('./auth');
const { fetchKvResult, getJson, kvUpstreamError } = require('./kv-rest');

function canonUser(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s || s.length > 50) return null;
  if (!/^[\u4e00-\u9fff\u3400-\u4dbfa-zA-Z0-9_.@\- ]{1,50}$/.test(s)) return null;
  return s.toLowerCase();
}

async function kvGet(url, token, key) {
  return getJson(url, token, key);
}

async function kvSet(url, token, key, value) {
  const result = await fetchKvResult(url, token, `/set/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(value),
  });
  if (result !== 'OK' && result !== true) {
    throw kvUpstreamError('Redis SET was not acknowledged');
  }
  return result;
}

function adjustmentKey(username) { return `nf_admin_income_adjustment:${canonUser(username)}`; }

/**
 * The dashboard reads this key with the promoted *reporting* identity, which
 * collapses punctuation (`eliza stellar` -> `eliza_stellar`). Operators look
 * accounts up by the spelling they see, so both read and write have to resolve
 * the same canonical key or an adjustment silently does nothing.
 */
function adjustmentKeys(username) {
  const { canonize } = require('./stats-data');
  const raw = canonUser(username);
  const keys = [];
  if (raw) keys.push(adjustmentKey(raw));
  let canonical = null;
  try { canonical = canonUser(canonize(username)); } catch (_error) { canonical = null; }
  if (canonical && !keys.includes(adjustmentKey(canonical))) keys.push(adjustmentKey(canonical));
  return keys;
}

/**
 * Candidate keys, including the promoter key the dashboard derives from the
 * reporting snapshot (`eliza_star` and `eliza stellar` both report as
 * `eliza_stellar`). Without this the operator sees no adjustment while the
 * member's wallet already has it.
 */
async function adjustmentKeysResolved(username) {
  const keys = adjustmentKeys(username);
  try {
    const { canonize, getAdIdDetails } = require('./stats-data');
    const adData = await getAdIdDetails();
    const byPromoter = (adData && adData.by_promoter) || {};
    const canon = canonize(username);
    const names = new Set(keys.map(key => key.slice('nf_admin_income_adjustment:'.length)));
    if (canon && byPromoter[canon]) names.add(canon);
    if (adData && adData.ad_ids && typeof adData.ad_ids === 'object') {
      for (const entry of Object.values(adData.ad_ids)) {
        if (canonize(entry && entry.username) !== canon) continue;
        const source = String((entry && entry.username_canon) || '').trim();
        if (source && byPromoter[source]) { names.add(source); break; }
      }
    }
    return Array.from(names).filter(Boolean).map(name => `nf_admin_income_adjustment:${name}`);
  } catch (_error) {
    return keys;
  }
}

async function readAdjustment(url, token, username) {
  let firstFound = null;
  for (const key of await adjustmentKeysResolved(username)) {
    const value = await kvGet(url, token, key);
    if (!value) continue;
    if (!firstFound) firstFound = { key, value };
    if (Number(value.amount)) return { key, value };
  }
  return firstFound;
}

module.exports = { canonUser, kvGet, kvSet, adjustmentKey, adjustmentKeys, adjustmentKeysResolved, readAdjustment, getAuthPayload };
