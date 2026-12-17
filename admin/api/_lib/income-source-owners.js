const { buildIncomeProfile } = require('./commission-policy');

// Reporting/source names and wallet/login names are separate namespaces. These
// are the only manually verified cross-namespace aliases. The dynamic rows in
// ad_id_details.json are added below only when one raw username maps to exactly
// one reporting source across the whole snapshot.
const VERIFIED_SOURCE_OWNER_ALIASES = new Map([
  ['eliza_stellar', new Set([
    'eliza_star',
    'eliza_stellar',
    'eliza-stellar',
    'eliza.stellar',
    'eliza stellar',
    '@eliza.stellar',
  ])],
]);

function normalizeOwner(value) {
  return String(value || '').trim().toLowerCase();
}

function buildApprovedSourceOwnerRegistry(adData, requestedSourceKey = '') {
  const trustedMappings = new Map();
  const dynamicMappings = new Map();
  const addMapping = (target, ownerValue, sourceValue) => {
    const owner = normalizeOwner(ownerValue);
    const source = normalizeOwner(sourceValue);
    if (!owner || !source) return;
    if (!target.has(owner)) target.set(owner, new Set());
    target.get(owner).add(source);
  };

  const byPromoter = adData && adData.by_promoter && typeof adData.by_promoter === 'object'
    ? adData.by_promoter
    : {};
  for (const source of Object.keys(byPromoter)) addMapping(trustedMappings, source, source);
  addMapping(trustedMappings, requestedSourceKey, requestedSourceKey);
  for (const [source, aliases] of VERIFIED_SOURCE_OWNER_ALIASES.entries()) {
    for (const alias of aliases) addMapping(trustedMappings, alias, source);
  }

  const adIds = adData && adData.ad_ids && typeof adData.ad_ids === 'object'
    ? adData.ad_ids
    : {};
  for (const entry of Object.values(adIds)) {
    const source = normalizeOwner(entry && entry.username_canon);
    const rawOwner = normalizeOwner(entry && entry.username);
    if (!source || !rawOwner || !byPromoter[source]) continue;
    addMapping(dynamicMappings, rawOwner, source);
  }

  const ownersBySource = new Map();
  const sourcesByOwner = new Map();
  const ambiguousOwners = new Set();
  const allOwners = new Set([...trustedMappings.keys(), ...dynamicMappings.keys()]);
  for (const owner of allOwners) {
    // Exact source names and the explicit Eliza aliases are reviewed mappings.
    // Dynamic rows may extend that registry but cannot revoke a reviewed owner.
    const trustedSources = trustedMappings.get(owner) || new Set();
    const sources = trustedSources.size ? trustedSources : (dynamicMappings.get(owner) || new Set());
    sourcesByOwner.set(owner, new Set(sources));
    if (sources.size !== 1) {
      ambiguousOwners.add(owner);
      continue;
    }
    const [source] = sources;
    if (!ownersBySource.has(source)) ownersBySource.set(source, new Set());
    ownersBySource.get(source).add(owner);
  }
  return { ownersBySource, sourcesByOwner, ambiguousOwners };
}

function approvedWalletOwnersForSource(adData, sourceKey) {
  const source = normalizeOwner(sourceKey);
  if (!source) return new Set();
  return buildApprovedSourceOwnerRegistry(adData, source).ownersBySource.get(source) || new Set();
}

function isApprovedSourceOwner(adData, sourceKey, walletUsername) {
  return approvedWalletOwnersForSource(adData, sourceKey).has(normalizeOwner(walletUsername));
}

function firstSourceOwnerAuthorized(wallet, sourceKey, adData = null) {
  if (!wallet || !sourceKey) return false;
  const candidates = new Set([
    normalizeOwner(wallet.primaryUsername),
    normalizeOwner(wallet.storageUsername),
  ]);
  const approved = approvedWalletOwnersForSource(adData, sourceKey);
  return [...candidates].some(candidate => candidate && approved.has(candidate));
}

function buildIncomeSourceOwners(walletIndex, dashboardData) {
  const owners = new Map();
  if (!(walletIndex instanceof Map) || !dashboardData || !dashboardData.users) return owners;
  for (const matches of walletIndex.values()) {
    for (const match of matches) {
      const profile = buildIncomeProfile(dashboardData, match.storageUsername);
      if (!profile.found || !profile.sourceKey) continue;
      const list = owners.get(profile.sourceKey) || [];
      list.push({ storageUsername: match.storageUsername, key: match.key });
      owners.set(profile.sourceKey, list);
    }
  }
  return owners;
}

function findIncomeSourceConflict(wallet, walletIndex, dashboardData, sourceKey) {
  if (!wallet || !sourceKey) return [];
  const owners = buildIncomeSourceOwners(walletIndex, dashboardData).get(sourceKey) || [];
  return owners.filter(owner => owner.key !== wallet.key);
}

module.exports = {
  VERIFIED_SOURCE_OWNER_ALIASES,
  approvedWalletOwnersForSource,
  buildApprovedSourceOwnerRegistry,
  buildIncomeSourceOwners,
  findIncomeSourceConflict,
  firstSourceOwnerAuthorized,
  isApprovedSourceOwner,
};
