const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { requireAdminAuth } = require('./_lib/auth');
const { fetchKvResult, kvUpstreamError, scanJsonValues, scanKeys } = require('./_lib/kv-rest');
const { getAdIdDetails, resolveCanon } = require('./_lib/stats-data');
const { buildWalletIndex, isPlainWalletRecord, resolveWalletStorage, walletIncomeSourceConflict } = require('./_lib/wallet-storage');
const { firstSourceOwnerAuthorized } = require('./_lib/income-source-owners');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const ACTIVITY_VERSION = 'launch-2026-08-v1';
const ACTIVITY_START_AT = '2026-08-09T16:00:00.000Z';
const ACTIVITY_END_AT = '2026-08-17T15:59:59.999Z';

function usernameKey(value) {
  const raw = String(value || '').trim();
  return resolveCanon(raw) || raw.toLowerCase();
}

function walletInputsBySource(claims) {
  const inputs = new Map();
  for (const claim of Array.isArray(claims) ? claims : []) {
    const source = usernameKey(claim && claim.username);
    const raw = String(claim && claim.username || '').trim();
    if (!source || !raw) continue;
    if (!inputs.has(source)) inputs.set(source, new Set());
    inputs.get(source).add(raw);
  }
  return inputs;
}

function resolveClaimWallet(source, rawInputs, walletIndex) {
  const sourceWallet = resolveWalletStorage(source, walletIndex);
  if (sourceWallet.exists || sourceWallet.conflict) return sourceWallet;
  for (const raw of rawInputs || []) {
    const candidate = resolveWalletStorage(raw, walletIndex);
    if (candidate.exists || candidate.conflict) return candidate;
  }
  return sourceWallet;
}

function safeSocialUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.toString();
  } catch (_) {
    return null;
  }
}

function matchingRewardHistory(userData, claimId, rewardBonus = 0) {
  if (!claimId) return null;
  const history = Array.isArray(userData && userData.reward_history)
    ? userData.reward_history
    : [];
  const required = Math.max(0, Number(rewardBonus) || 0);
  return history.find(entry => {
    if (!entry || !(
      entry.claim_id === claimId ||
      entry.activity_claim_id === claimId ||
      entry.source_id === claimId
    )) return false;
    if (!required) return true;
    const delta = Number(entry.bonus_delta ?? entry.reward_bonus ?? entry.amount);
    if (Number.isFinite(delta) && delta >= required) return true;
    const before = Number(entry.bonus_before);
    const after = Number(entry.bonus_after);
    return Number.isFinite(before) && Number.isFinite(after) && after - before >= required;
  }) || null;
}

async function mgetJson(keys) {
  if (!keys.length) return [];
  const values = await fetchKvResult(
    KV_URL,
    KV_TOKEN,
    `/mget/${keys.map(key => encodeURIComponent(key)).join('/')}`,
  );
  if (!Array.isArray(values) || values.length < keys.length) {
    throw kvUpstreamError('Redis activity wallet response is invalid');
  }
  return values.map(raw => {
    if (raw === null || raw === undefined) return null;
    let parsed;
    if (typeof raw === 'object') parsed = raw;
    else {
      if (typeof raw !== 'string') return undefined;
      try { parsed = JSON.parse(raw); } catch (_) { return undefined; }
    }
    if (!isPlainWalletRecord(parsed)) return undefined;
    return parsed;
  });
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'private, no-store');
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });

  try {
    const rows = await scanJsonValues(KV_URL, KV_TOKEN, 'nf_activity_claim:v1:facebook:*');
    const claims = rows
      .map(row => row && row.data)
      .filter(claim => claim && claim.task === 'facebook' && claim.activity_version === ACTIVITY_VERSION);
    const usernames = [...new Set(claims.map(claim => usernameKey(claim.username)).filter(Boolean))];
    const walletInputs = walletInputsBySource(claims);
    const walletIndex = usernames.length
      ? buildWalletIndex(await scanKeys(KV_URL, KV_TOKEN, 'nf_user_data:*'))
      : new Map();
    const wallets = usernames.map(username => resolveClaimWallet(username, walletInputs.get(username), walletIndex));
    const conflictWallets = wallets.filter(wallet => wallet.conflict);
    const sourceConflictReasons = new Map();
    let adDataPromise = null;
    for (const wallet of wallets) {
      if (!wallet || wallet.conflict || !wallet.exists) continue;
      if (walletIncomeSourceConflict(wallet, walletIndex)) {
        sourceConflictReasons.set(wallet.canonical, 'multiple_wallets');
        continue;
      }
      let ownerAuthorized = firstSourceOwnerAuthorized(wallet, wallet.canonical);
      if (!ownerAuthorized) {
        if (!adDataPromise) adDataPromise = Promise.resolve(getAdIdDetails()).catch(() => null);
        const adData = await adDataPromise;
        ownerAuthorized = Boolean(adData && firstSourceOwnerAuthorized(wallet, wallet.canonical, adData));
      }
      if (!ownerAuthorized) sourceConflictReasons.set(wallet.canonical, 'owner_unverified');
    }
    const sourceConflictWallets = wallets.filter(wallet => sourceConflictReasons.has(wallet.canonical));
    const existingWallets = wallets.filter(wallet =>
      wallet.exists && !wallet.conflict && !sourceConflictReasons.has(wallet.canonical)
    );
    const walletValues = await mgetJson(existingWallets.map(wallet => wallet.key));
    const userData = new Map(usernames.map(username => [username, {}]));
    const walletState = new Map(usernames.map(username => [username, 'missing']));
    conflictWallets.forEach(wallet => walletState.set(wallet.canonical, 'conflict'));
    sourceConflictWallets.forEach(wallet => walletState.set(wallet.canonical, 'source_conflict'));
    existingWallets.forEach((wallet, index) => {
      const data = walletValues[index];
      if (data === undefined) {
        walletState.set(wallet.canonical, 'invalid');
        return;
      }
      if (data === null) {
        walletState.set(wallet.canonical, 'unavailable');
        return;
      }
      if (data && data.wallet_merged_into) {
        walletState.set(wallet.canonical, 'merged');
        return;
      }
      userData.set(wallet.canonical, data || {});
      walletState.set(wallet.canonical, 'available');
    });
    const walletByCanonical = new Map(wallets.map(wallet => [wallet.canonical, wallet]));

    const submissions = claims.map(claim => {
      const username = usernameKey(claim.username);
      const socialUrl = safeSocialUrl(claim.social_url || claim.facebook_url);
      const rewardBonus = Math.max(0, Number(claim.reward_bonus) || 0);
      const history = matchingRewardHistory(userData.get(username), claim.claim_id, rewardBonus);
      const wallet = walletByCanonical.get(username);
      const storageState = walletState.get(username) || 'missing';
      const walletCreditVerified = storageState === 'available' && Boolean(history);
      return {
        claim_id: String(claim.claim_id || ''),
        username,
        wallet_username: wallet && wallet.storageUsername || null,
        wallet_record_present: Boolean(wallet && wallet.exists && storageState !== 'unavailable'),
        wallet_status: storageState,
        wallet_source_conflict_reason: sourceConflictReasons.get(username) || null,
        submitted_at: claim.submitted_at || null,
        status: String(claim.status || 'pending_review'),
        social_url: socialUrl,
        reward_bonus: rewardBonus,
        fulfillment: String(claim.fulfillment || 'manual_review_then_bonus'),
        wallet_credit_verified: walletCreditVerified,
        reward_state: walletCreditVerified
          ? 'credited'
          : (claim.status === 'pending_review' ? 'pending_review' : 'credit_unverified'),
      };
    }).sort((a, b) => String(a.submitted_at || '').localeCompare(String(b.submitted_at || '')));

    return res.status(200).json({
      success: true,
      activity: {
        version: ACTIVITY_VERSION,
        starts_at: ACTIVITY_START_AT,
        ends_at: ACTIVITY_END_AT,
        timezone: 'Asia/Shanghai',
      },
      summary: {
        submission_count: submissions.length,
        user_count: new Set(submissions.map(item => item.username)).size,
        pending_review_count: submissions.filter(item => item.reward_state === 'pending_review').length,
        credited_count: submissions.filter(item => item.reward_state === 'credited').length,
        credit_unverified_count: submissions.filter(item => item.reward_state === 'credit_unverified').length,
        wallet_identity_conflict_count: conflictWallets.length,
        wallet_income_source_conflict_count: sourceConflictWallets.length,
        wallet_owner_unverified_count: [...sourceConflictReasons.values()].filter(reason => reason === 'owner_unverified').length,
        wallet_invalid_count: [...walletState.values()].filter(state => state === 'invalid').length,
        reward_total: Number(submissions.reduce((sum, item) => sum + item.reward_bonus, 0).toFixed(2)),
      },
      submissions,
      last_updated: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-activity-rewards]', error);
    if (error && error.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'Activity reward storage is temporarily unavailable' });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};

module.exports._test = { matchingRewardHistory, safeSocialUrl, mgetJson, resolveClaimWallet, walletInputsBySource };
