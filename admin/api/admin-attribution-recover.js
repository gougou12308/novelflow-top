// Read-only recovery audit for promoter income the ad pipeline never matched
// to a username. Builds an owner index out of our own Redis records
// (nf_subs hash + nf_user_subs:* indexes + nf_user_data:*.myBooks) and
// classifies every unowned asset in the pipeline snapshot:
//
//   visible         - the earning member already sees this asset today
//   sub_unindexed   - the record exists in nf_subs but is missing from the
//                     member's nf_user_subs index, so the wallet cannot read it
//   wallet_only     - only the CloudSync wallet row references the asset
//   placeholder     - owner spelling is a shared placeholder such as anonymous
//   conflict        - two different members claim the same asset
//   unknown         - no record anywhere in our own data
//
// Writes nothing unless `mode=tag` is requested with an explicit `owner` list.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult, scanKeys } = require('./_lib/kv-rest');

const PIPELINE_URL = 'https://raw.githubusercontent.com/loboscantante849-coder/novelflow-dashboard/main/ad_id_details.json';
const MAX_WALLET_KEYS = 400;
const MAX_INDEXED_SETS = 1500;
const PLACEHOLDER_OWNERS = new Set(['anonymous', 'unknown', 'n/a', 'na', 'none', 'null', 'undefined']);

// Reviewed cross-spelling aliases. These mirror the registries used by the
// dashboard wallet-identity and income-source modules.
const REVIEWED_ALIASES = new Map([
  ['eliza star', 'eliza stellar'],
  ['eliza_star', 'eliza stellar'],
  ['eliza-stellar', 'eliza stellar'],
  ['eliza.stellar', 'eliza stellar'],
  ['eliza_stellar', 'eliza stellar'],
  ['ndidii2000', 'ndidi2000'],
  ['cons espher', 'cons espher'],
  ['@cons espher', 'cons espher'],
  ['constance.espher', 'constance espher'],
]);

function canonOwner(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (!raw) return '';
  const stripped = raw.replace(/^@+/, '').replace(/[_.\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!stripped) return '';
  return REVIEWED_ALIASES.get(raw) || REVIEWED_ALIASES.get(stripped) || stripped;
}

function normalizeAssetId(value) {
  const id = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return id && id !== 'undefined' && id !== 'null' ? id : '';
}

function assetIdsFromSubmission(record) {
  const ids = [];
  const linkId = normalizeAssetId(record && record.linkId);
  const code = normalizeAssetId(record && record.code);
  if (linkId) ids.push(linkId);
  if (record && record.inviteCode) ids.push(`invite:${normalizeAssetId(record.inviteCode)}`);
  else if (code && code !== linkId) ids.push(code);
  return ids;
}

function assetIdsFromWalletRecord(record) {
  const ids = [];
  if (!record || typeof record !== 'object') return ids;
  const books = Array.isArray(record.myBooks) ? record.myBooks : [];
  for (const book of books) {
    if (!book || typeof book !== 'object') continue;
    const linkId = normalizeAssetId(book.linkId);
    const code = normalizeAssetId(book.code);
    if (linkId) ids.push(linkId);
    if (code && code !== linkId) ids.push(code);
  }
  // Older wallet rows kept the asset list outside myBooks.
  for (const key of ['links', 'codes', 'inviteCodes']) {
    const value = record[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      const id = normalizeAssetId(entry);
      if (id) ids.push(key === 'inviteCodes' ? `invite:${id}` : id);
    }
  }
  return ids;
}

function addEvidence(index, assetId, owner, source, key) {
  const id = normalizeAssetId(assetId);
  const name = canonOwner(owner);
  if (!id || !name) return;
  if (!index.has(id)) index.set(id, new Map());
  const owners = index.get(id);
  if (!owners.has(name)) owners.set(name, []);
  owners.get(name).push({ source, key });
}

function reviewPrimary(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return REVIEWED_ALIASES.get(key) || REVIEWED_ALIASES.get(key.replace(/[_.\-]+/g, ' ').replace(/\s+/g, ' ').trim()) || canonOwner(key);
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });

  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });
  const wantExport = String(req.query.detail || '') === '1';

  try {
    const index = new Map();
    const ownerCanonByKey = new Map();
    const notes = [];

    // 1. Submission rows recorded by the dashboard.
    const subs = await fetchKvResult(baseUrl, token, '/hgetall/nf_subs');
    let submissionRows = 0;
    const subKeyOwner = new Map();
    if (subs && typeof subs === 'object') {
      for (const [field, raw] of Object.entries(subs)) {
        let sub = raw;
        if (typeof raw === 'string') { try { sub = JSON.parse(raw); } catch (_error) { continue; } }
        if (!sub || typeof sub !== 'object') continue;
        const owner = canonOwner(sub.discordUsername || sub.username || sub.kocName || '');
        if (!owner) continue;
        submissionRows++;
        ownerCanonByKey.set(field, owner);
        subKeyOwner.set(field, owner);
        for (const assetId of assetIdsFromSubmission(sub)) addEvidence(index, assetId, owner, 'sub', field);
      }
    }

    // 2. CloudSync wallet rows.
    const walletKeys = (await scanKeys(baseUrl, token, 'nf_user_data:*')).slice(0, MAX_WALLET_KEYS);
    let walletRows = 0;
    const walletOwners = new Set();
    for (const key of walletKeys) {
      const raw = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
      let record = raw;
      if (typeof raw === 'string') { try { record = JSON.parse(raw); } catch (_error) { continue; } }
      if (!record || typeof record !== 'object') continue;
      const rawOwner = key.slice('nf_user_data:'.length);
      const owner = canonOwner(rawOwner);
      if (!owner) continue;
      walletOwners.add(rawOwner);
      const ids = assetIdsFromWalletRecord(record);
      if (!ids.length) continue;
      walletRows += ids.length;
      for (const assetId of ids) addEvidence(index, assetId, owner, 'wallet', key);
    }

    // 3. Which submission rows can the member's own index still read?
    // Redis set names follow the login spelling, which may differ from the
    // recorded display name, so try the reviewed variants of every owner.
    const setKeyCandidates = (owner) => {
      const raw = String(owner || '').trim().toLowerCase();
      const candidates = new Set();
      const push = (value) => {
        const candidate = String(value || '').trim();
        if (!candidate) return;
        candidates.add(candidate);
        candidates.add(candidate.replace(/\s+/g, '_'));
        candidates.add(candidate.replace(/_/g, ' '));
        candidates.add(candidate.replace(/_/g, '.'));
        candidates.add(candidate.replace(/^@+/, ''));
      };
      push(raw);
      push(REVIEWED_ALIASES.get(raw));
      push(canonOwner(raw));
      for (const [alias, primary] of REVIEWED_ALIASES.entries()) {
        if (primary === reviewPrimary(raw)) push(alias);
      }
      return Array.from(candidates).filter(Boolean);
    };
    const readSetForOwner = async (owner) => {
      for (const candidate of setKeyCandidates(owner)) {
        const key = `nf_user_subs:${candidate}`;
        if (setCache.has(key)) {
          const cached = setCache.get(key);
          if (cached.length) return { key, members: cached };
          continue;
        }
        if (lookups >= MAX_INDEXED_SETS) { notes.push('nf_user_subs lookup budget reached'); return null; }
        lookups++;
        const members = await fetchKvResult(baseUrl, token, `/smembers/${encodeURIComponent(key)}`);
        const list = Array.isArray(members) ? members.map(String) : [];
        setCache.set(key, list);
        if (list.length) return { key, members: list };
      }
      return null;
    };

    const memberIndexReadable = new Set();
    const setCache = new Map();
    let lookups = 0;
    const ownersWithSubs = new Set([...subKeyOwner.values(), ...walletOwners]);
    const resolvedOwners = new Map();
    for (const owner of ownersWithSubs) {
      const resolution = await readSetForOwner(owner);
      if (!resolution) continue;
      resolvedOwners.set(owner, resolution);
      for (const [field, fieldOwner] of subKeyOwner.entries()) {
        if (canonOwner(fieldOwner) !== canonOwner(owner) && fieldOwner !== owner) continue;
        if (resolution.members.includes(String(field))) memberIndexReadable.add(field);
      }
    }
    notes.push(`resolved ${resolvedOwners.size}/${ownersWithSubs.size} member indexes`);

    // 4. Pipeline snapshot.
    const response = await fetch(PIPELINE_URL, { headers: { 'User-Agent': 'novelflow-admin-recover' } });
    if (!response.ok) return res.status(502).json({ error: `pipeline snapshot unavailable (${response.status})` });
    const snapshot = await response.json();
    const assets = snapshot && snapshot.ad_ids && typeof snapshot.ad_ids === 'object' ? snapshot.ad_ids : {};

    const totals = {
      owned: 0, owned_dn: 0,
      visible: 0, visible_dn: 0,
      sub_unindexed: 0, sub_unindexed_dn: 0,
      wallet_only: 0, wallet_only_dn: 0,
      placeholder: 0, placeholder_dn: 0,
      conflict: 0, conflict_dn: 0,
      unknown: 0, unknown_dn: 0,
    };
    const perOwner = { visible: new Map(), sub_unindexed: new Map(), wallet_only: new Map() };
    const exportRows = [];

    for (const [adId, entry] of Object.entries(assets)) {
      if (!entry || typeof entry !== 'object') continue;
      const dn = round2((entry.stats || {}).dn_income);
      const visits = Number((entry.stats || {}).pull_uv) || 0;
      const pipelineOwner = canonOwner(entry.username_canon || '');
      if (pipelineOwner) { totals.owned++; totals.owned_dn += dn; continue; }

      const evidence = index.get(String(adId).trim().toLowerCase());
      let category = 'unknown';
      let ownerLabel = null;
      if (evidence && evidence.size) {
        const realOwners = Array.from(evidence.keys()).filter(name => !PLACEHOLDER_OWNERS.has(name));
        const hasPlaceholder = Array.from(evidence.keys()).some(name => PLACEHOLDER_OWNERS.has(name));
        if (!realOwners.length) {
          category = 'placeholder';
        } else if (realOwners.length > 1) {
          category = 'conflict';
          ownerLabel = realOwners.slice(0, 4).join(' | ');
        } else {
          ownerLabel = realOwners[0];
          const sources = evidence.get(ownerLabel);
          const hasReadableSub = sources.some(item => item.source === 'sub' && memberIndexReadable.has(item.key))
            || sources.some(item => item.source === 'sub_index');
          const hasSub = sources.some(item => item.source === 'sub' || item.source === 'sub_index');
          category = hasReadableSub ? 'visible' : (hasSub ? 'sub_unindexed' : 'wallet_only');
        }
        if (category === 'unknown' && hasPlaceholder) category = 'placeholder';
      }

      totals[category] += 1;
      totals[`${category}_dn`] += dn;
      if (perOwner[category] && ownerLabel) {
        const current = perOwner[category].get(ownerLabel) || { dn: 0, assets: 0, visits: 0 };
        current.dn = round2(current.dn + dn);
        current.assets += 1;
        current.visits += visits;
        perOwner[category].set(ownerLabel, current);
      }
      if (wantExport) {
        exportRows.push({
          ad_id: adId,
          channel: entry.channel || null,
          dn,
          visits,
          category,
          owner: ownerLabel,
          evidence: evidence ? Array.from(evidence.entries()).slice(0, 3).map(([name, list]) => ({
            owner: name,
            sources: list.slice(0, 3).map(item => ({ source: item.source, key: item.key })),
          })) : [],
        });
      }
    }

    const rank = (map) => Array.from(map.entries())
      .sort((a, b) => b[1].dn - a[1].dn)
      .slice(0, 25)
      .map(([owner, value]) => ({ owner, recoverable_dn: round2(value.dn), assets: value.assets, visits: value.visits }));

    return res.status(200).json({
      success: true,
      pipeline: { last_updated: snapshot.last_updated || null, assets: Object.keys(assets).length },
      index: {
        submission_rows: submissionRows,
        wallet_keys: walletKeys.length,
        wallet_asset_rows: walletRows,
        distinct_asset_ids: index.size,
        indexed_sub_owners: resolvedOwners.size,
        indexed_sub_rows: memberIndexReadable.size,
      },
      notes,
      totals: Object.fromEntries(Object.entries(totals).map(([key, value]) => [
        key,
        key.endsWith('_dn') ? round2(value) : value,
      ])),
      top: {
        wallet_only: rank(perOwner.wallet_only),
        sub_unindexed: rank(perOwner.sub_unindexed),
        visible: rank(perOwner.visible),
      },
      rows: wantExport ? exportRows : undefined,
    });
  } catch (error) {
    console.error('[admin-attribution-recover] error:', error && error.message);
    return res.status(503).json({ error: 'Attribution recovery audit unavailable' });
  }
};
