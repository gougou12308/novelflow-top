/**
 * Resolve the wallet record a member actually sees.
 *
 * A member can carry several historical spellings of the same account. The
 * member-facing dashboard reads the record that holds their history (folded by
 * the operator alias markers), so every admin view has to read the same record
 * and apply the same recovered income. Otherwise the admin panel can show a
 * different balance than the member and block payouts that are actually funded.
 */
const { resolveCanon } = require('./stats-data');
const { getJson, kvUpstreamError } = require('./kv-rest');
const { buildIncomeProfile, computeWalletBalances } = require('./commission-policy');

const WALLET_PREFIX = 'nf_user_data:';

function canonUser(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.length > 50) return null;
  if (!/^[\u4e00-\u9fff\u3400-\u4dbfa-zA-Z0-9_.@\- ]{1,50}$/.test(s)) return null;
  return s.toLowerCase();
}

function walletContentScore(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return -1;
  const myBooks = Array.isArray(record.myBooks) ? record.myBooks.length : 0;
  const withdrawals = Array.isArray(record.withdrawals) ? record.withdrawals.length : 0;
  const claimed = record.claimed && typeof record.claimed === 'object' ? Object.keys(record.claimed).length : 0;
  const checkins = record.checkin && Array.isArray(record.checkin.history) ? record.checkin.history.length : 0;
  const money = (Number(record.bonus_balance) || 0) + (Number(record.points) || 0) / 1000;
  const vip = Number(record.vip_days) || 0;
  const bind = record.bind_id ? (record.bind_id_verified_at ? 5 : 1) : 0;
  return myBooks * 10 + withdrawals * 20 + claimed * 5 + checkins + money + vip + bind;
}

async function resolveMemberWalletKey(baseUrl, token, username) {
  const { ledgerRedis } = require('./unified-income');
  const { resolveUserFacingWalletStorageIdentity } = require('./dashboard-shared/wallet-identity');
  const identity = await resolveUserFacingWalletStorageIdentity(ledgerRedis(baseUrl, token), username);
  return { ledgerKey: `nf_user_data:${identity.storageUsername}`, records: identity.matches || [],
    chosen: identity.storageUsername, reporting: resolveCanon(username), identity };
}

/**
 * Wallet record + income profile exactly as the member's own page builds them,
 * including income recovered from their own submission records.
 */
async function loadMemberWalletContext(baseUrl, token, dashboardData, username) {
  const wallet = await resolveMemberWalletKey(baseUrl, token, username);
  // Fail closed: a wallet that cannot be read must never be treated as empty,
  // otherwise a payout could overwrite the record with a partial copy.
  const userData = (await getJson(baseUrl, token, wallet.ledgerKey)) || {};
  if (!userData || typeof userData !== 'object' || Array.isArray(userData)) throw kvUpstreamError('Invalid wallet record');
  let incomeProfile = buildIncomeProfile(dashboardData, username);
  if (!dashboardData.incomeLedger) throw new Error('Unified income ledger unavailable');
  const { ledgerRedis } = require('./unified-income');
  const { inspectApprovedSourceWalletOwner } = require('./dashboard-shared/income-source-owners');
  const ownership = await inspectApprovedSourceWalletOwner(ledgerRedis(baseUrl, token), dashboardData.incomeLedger.adData,
    username, wallet.chosen);
  // Identity review is separate from source arithmetic, as on the dashboard.
  // Marking a healthy income profile as corrupt would activate the historical
  // reconciliation display fallback and inflate an 80% balance to gross DN.
  const reasons = [];
  if (wallet.identity.conflict) reasons.push('wallet_identity_conflict');
  if (wallet.identity.blocked || userData.disabled) reasons.push('wallet_identity_blocked');
  if (ownership.found && !ownership.approved) reasons.push('income_source_owner_unverified');
  const owners = ownership.owners || [];
  if (ownership.found && (owners.length > 1 || (owners.length === 1 && owners[0] !== wallet.chosen))) reasons.push('income_source_owner_conflict');
  const sourceKey = incomeProfile.sourceKey || username;
  const { loadWalletAliasTargets } = require('./dashboard-shared/wallet-identity');
  const aliases = await loadWalletAliasTargets(ledgerRedis(baseUrl, token), [...new Set([...(wallet.identity.matches || []), ...owners])]);
  const spellings = new Set((wallet.identity.matches || []).map(name => String(name).trim().toLowerCase()));
  const ownSpellings = owners.length > 0 && owners.every(name => spellings.has(String(aliases.get(name) || name).trim().toLowerCase()));
  if (reasons.length && !ownSpellings) incomeProfile = null;
  return { ...wallet, userData, incomeProfile, sourceKey, reviewReasons: [...new Set(reasons)] };

}

module.exports = {
  WALLET_PREFIX,
  canonUser,
  loadMemberWalletContext,
  resolveMemberWalletKey,
  walletContentScore,
};

// Re-exported so callers can compute balances with the same module instance.
module.exports.computeWalletBalances = computeWalletBalances;
