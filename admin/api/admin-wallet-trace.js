// Read-only: replay the member-facing wallet path for one username.
//
// Shows every step that decides the number a member sees on their own page:
// which wallet keys match, which alias markers fold them together, which record
// is read, whether the income profile is used, and the resulting balances.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult, scanKeys } = require('./_lib/kv-rest');
const { canonize, getAdIdDetails, getDashboardData, resolveCanon } = require('./_lib/stats-data');
const { buildIncomeProfile, computeWalletBalances } = require('./_lib/commission-policy');
const { applyRecoveredIncome, loadRecoveredIncome } = require('./_lib/recovered-income');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

// Same reviewed registry the dashboard's wallet identity module ships.
const EXPLICIT_ALIAS = new Map([
  ['eliza_star', 'eliza_star'],
  ['eliza_stellar', 'eliza_star'],
  ['eliza-stellar', 'eliza_star'],
  ['eliza.stellar', 'eliza_star'],
  ['eliza stellar', 'eliza_star'],
  ['@eliza.stellar', 'eliza_star'],
  ['ndidii2000', 'ndidi2000'],
  ['cons_espher', 'cons_espher'],
  ['@cons_espher', 'cons_espher'],
  ['cons espher', 'cons_espher'],
  ['@cons espher', 'cons_espher'],
]);

function candidatesFor(raw) {
  const name = String(raw || '').trim().toLowerCase();
  const primary = EXPLICIT_ALIAS.get(name) || name;
  const group = [];
  for (const [alias, owner] of EXPLICIT_ALIAS.entries()) if (owner === primary) group.push(alias);
  return Array.from(new Set([primary, name, ...group]));
}

function profileSlices(profile) {
  const daily = (profile && profile.daily) || {};
  const dates = Object.keys(daily).sort();
  return {
    found: Boolean(profile && profile.found),
    gross_total: profile ? profile.grossTotal : null,
    first_date: dates[0] || null,
    last_date: dates[dates.length - 1] || null,
    days: dates.length,
  };
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!KV_URL || !KV_TOKEN) return res.status(503).json({ error: 'KV not configured' });

  const username = String(req.query.username || '').trim();
  const listMode = String(req.query.list || '') === '1';
  if (!username && !listMode) return res.status(400).json({ error: 'username required' });

  if (listMode) {
    try {
      const walletKeys = await scanKeys(KV_URL, KV_TOKEN, 'nf_user_data:*');
      const groups = new Map();
      for (const key of walletKeys) {
        const name = key.slice('nf_user_data:'.length);
        const source = (resolveCanon(name) || canonize(name));
        if (!source) continue;
        if (!groups.has(source)) groups.set(source, []);
        groups.get(source).push(name);
      }
      const duplicates = [];
      for (const [source, names] of groups.entries()) {
        if (names.length < 2) continue;
        const markers = {};
        for (const name of names) {
          const value = await fetchKvResult(KV_URL, KV_TOKEN, `/get/${encodeURIComponent(`nf_wallet_alias:${name.toLowerCase()}`)}`);
          if (value) markers[name] = String(value).trim();
        }
        const folded = new Set(names.map(name => markers[name] || name));
        duplicates.push({ source, spellings: names, markers, folded: Array.from(folded), resolved: folded.size === 1 });
      }
      duplicates.sort((a, b) => b.spellings.length - a.spellings.length);
      return res.status(200).json({ success: true, wallet_keys: walletKeys.length, duplicate_groups: duplicates.length, groups: duplicates });
    } catch (error) {
      return res.status(503).json({ error: 'Wallet trace unavailable', detail: error && error.message });
    }
  }

  try {
    const walletKeys = await scanKeys(KV_URL, KV_TOKEN, 'nf_user_data:*');
    const lower = walletKeys.map(key => ({ key, name: key.slice('nf_user_data:'.length) }));
    const candidates = candidatesFor(username);
    const direct = candidates
      .map(name => `nf_user_data:${name}`)
      .filter(key => walletKeys.includes(key))
      .map(key => key.slice('nf_user_data:'.length));
    const caseVariants = lower
      .filter(item => !direct.includes(item.name) && candidates.some(name => name.toLowerCase() === item.name.toLowerCase()))
      .map(item => item.name);
    const matches = Array.from(new Set([...direct, ...caseVariants]));

    const markers = {};
    for (const name of matches) {
      const value = await fetchKvResult(KV_URL, KV_TOKEN, `/get/${encodeURIComponent(`nf_wallet_alias:${name.toLowerCase()}`)}`);
      if (value) markers[name] = String(value).trim();
    }
    const collapsed = new Map();
    for (const name of matches) {
      const target = markers[name] || name;
      const key = String(target).trim();
      if (!collapsed.has(key)) collapsed.set(key, target);
    }
    const foldedToSingle = collapsed.size === 1;
    const chosen = foldedToSingle ? Array.from(collapsed.values())[0] : matches[0] || null;

    const readRecord = async (name) => {
      const raw = await fetchKvResult(KV_URL, KV_TOKEN, `/get/${encodeURIComponent(`nf_user_data:${name}`)}`);
      if (raw === null || raw === undefined) return null;
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    };

    const dashboardData = await getDashboardData();
    const adData = await getAdIdDetails();
    const reporting = (adData && adData.by_promoter && adData.by_promoter[resolveCanon(username)])
      ? resolveCanon(username)
      : (resolveCanon(username) || canonize(username));
    const baseProfile = buildIncomeProfile(dashboardData, reporting);
    const recovered = await loadRecoveredIncome(KV_URL, KV_TOKEN, [reporting, username, baseProfile.sourceKey]);
    const profile = applyRecoveredIncome(baseProfile, recovered);

    const chosenRecord = chosen ? await readRecord(chosen) : null;
    const legacyRecord = await readRecord(username.toLowerCase());

    // Mirror the member-facing decision: several spellings of one person must
    // not be read as a foreign owner, otherwise the income profile is blanked.
    const ownerSpellings = lower
      .map(item => item.name)
      .filter(name => (resolveCanon(name) || canonize(name)) === reporting);
    const foldedOwners = new Set(ownerSpellings.map(name => {
      const target = markers[name] || name;
      return String(target).trim().toLowerCase();
    }));
    const ownSpellings = new Set((foldedToSingle ? [chosen] : matches).map(name => String(name).trim().toLowerCase()));
    // No wallet key of this member exists yet (they never synced data). The
    // member endpoint then still uses the income profile for an approved
    // source, so mirror that instead of reporting a misleading zero.
    const approvedForSource = Boolean(adData && adData.by_promoter && adData.by_promoter[reporting]);
    const ownersAreOwnSpellings = ownerSpellings.length === 0
      ? approvedForSource
      : Array.from(foldedOwners).every(name => ownSpellings.has(name));
    const memberFacingProfile = ownersAreOwnSpellings ? profile : null;

    // Mirrors acquireWalletCreationSourceGuard: one owner must remain for the
    // source, otherwise creating a link or code is refused.
    const foldedOwnerList = Array.from(new Set(ownerSpellings.map(name => markers[name] || name)));
    const createLinkAllowed = foldedOwnerList.length === 1
      && String(foldedOwnerList[0]).trim().toLowerCase() === String(chosen || '').trim().toLowerCase();

    return res.status(200).json({
      success: true,
      username,
      owner_spellings: ownerSpellings,
      owners_are_own_spellings: ownersAreOwnSpellings,
      folded_owner_list: foldedOwnerList,
      can_create_link: createLinkAllowed,
      member_facing_wallet: computeWalletBalances(chosenRecord || {}, memberFacingProfile, 0),
      candidates,
      matches,
      markers,
      folded_to_single_account: foldedToSingle,
      chosen_wallet: chosen,
      reporting_key: reporting,
      income_profile: profileSlices(profile),
      recovered_income: recovered ? recovered.total : 0,
      // What the member-facing page shows when the profile is used, and what it
      // shows when the review path blanks the profile.
      balances_with_profile: computeWalletBalances(chosenRecord || {}, profile, 0),
      balances_without_profile: computeWalletBalances(chosenRecord || {}, null, 0),
      balances_on_login_record: legacyRecord
        ? computeWalletBalances(legacyRecord, profile, 0)
        : null,
      chosen_record_keys: chosenRecord ? Object.keys(chosenRecord).slice(0, 40) : [],
    });
  } catch (error) {
    console.error('[admin-wallet-trace] error:', error && error.message);
    return res.status(503).json({ error: 'Wallet trace unavailable', detail: error && error.message });
  }
};
