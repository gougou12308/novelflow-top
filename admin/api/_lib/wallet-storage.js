const { resolveCanon } = require('./stats-data');

const WALLET_KEY_PREFIX = 'nf_user_data:';

// Reporting and Redis did not always use the same username for a person.
// Keep the reporting canonical stable while preserving the established Redis
// key for aliases that already have production wallet history.
const PREFERRED_STORAGE_BY_EXPLICIT_ALIAS = new Map([
  ['eliza_star', 'eliza_star'],
  ['eliza_stellar', 'eliza_star'],
  ['eliza-stellar', 'eliza_star'],
  ['eliza.stellar', 'eliza_star'],
  ['eliza stellar', 'eliza_star'],
  ['@eliza.stellar', 'eliza_star'],
]);

function normalizedStorageUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function isPlainWalletRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveWalletPrimaryUsername(rawUser) {
  const storageUsername = normalizedStorageUsername(rawUser);
  if (!storageUsername) return '';
  const verifiedAlias = PREFERRED_STORAGE_BY_EXPLICIT_ALIAS.get(storageUsername);
  return verifiedAlias || storageUsername;
}

function fallbackStorageUsername(rawUser) {
  return resolveWalletPrimaryUsername(rawUser);
}

// Locks use the preferred primary alias rather than the currently selected
// Redis key. This keeps all writers in one lock domain even while a single
// legacy storage key is still being preserved for audit history.
function preferredWalletLockUsername(rawUser) {
  return resolveWalletPrimaryUsername(rawUser);
}

function buildWalletIndex(keys) {
  const index = new Map();
  const seenKeys = new Set();
  for (const value of Array.isArray(keys) ? keys : []) {
    const key = String(value || '');
    if (!key.startsWith(WALLET_KEY_PREFIX) || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const storageUsername = key.slice(WALLET_KEY_PREFIX.length);
    const canonical = resolveCanon(storageUsername);
    const identity = resolveWalletPrimaryUsername(storageUsername);
    if (!storageUsername || !canonical || !identity) continue;

    if (!index.has(identity)) index.set(identity, []);
    index.get(identity).push({ canonical, identity, storageUsername, key });
  }

  for (const matches of index.values()) {
    matches.sort((a, b) => a.key.localeCompare(b.key));
  }
  return index;
}

function resolveWalletStorage(rawUser, index) {
  const canonical = resolveCanon(rawUser);
  const primaryUsername = resolveWalletPrimaryUsername(rawUser);
  const matches = primaryUsername && index instanceof Map
    ? (index.get(primaryUsername) || [])
    : [];

  if (matches.length > 1) {
    return {
      canonical,
      primaryUsername,
      storageUsername: null,
      key: null,
      exists: true,
      conflict: true,
      matches: matches.map(match => ({ ...match })),
    };
  }

  if (matches.length === 1) {
    const match = matches[0];
    return {
      canonical,
      primaryUsername,
      storageUsername: match.storageUsername,
      key: match.key,
      exists: true,
      conflict: false,
      matches: [{ ...match }],
    };
  }

  const storageUsername = fallbackStorageUsername(rawUser);
  return {
    canonical,
    primaryUsername,
    storageUsername,
    key: storageUsername ? `${WALLET_KEY_PREFIX}${storageUsername}` : null,
    exists: false,
    conflict: false,
    matches: [],
  };
}

function walletIncomeSourceConflict(wallet, index) {
  if (!wallet || !wallet.canonical || !(index instanceof Map)) return false;
  const owners = [];
  for (const [identity, matches] of index.entries()) {
    if (matches.some(match => match.canonical === wallet.canonical)) owners.push(identity);
  }
  return owners.some(identity => identity !== wallet.primaryUsername);
}

module.exports = {
  WALLET_KEY_PREFIX,
  buildWalletIndex,
  isPlainWalletRecord,
  preferredWalletLockUsername,
  resolveWalletPrimaryUsername,
  resolveWalletStorage,
  walletIncomeSourceConflict,
};
