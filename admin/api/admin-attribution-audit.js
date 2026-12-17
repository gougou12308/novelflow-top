// Read-only audit: how much unattributed pipeline income can be recovered from
// the dashboard's own records?
//
// Builds a code/linkId -> owner index from nf_subs and nf_user_data:*.myBooks,
// then matches it against the public link-stats snapshot and reports what is
// recoverable, conflicting, or unknown. Writes nothing.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult, scanKeys } = require('./_lib/kv-rest');

const LINK_STATS_URL = 'https://raw.githubusercontent.com/loboscantante849-coder/novelflow-dashboard/main/link-stats.json';
const MAX_WALLET_KEYS = 400;

function normalizeId(value) {
  const id = String(value === undefined || value === null ? '' : value).trim();
  return id && id !== 'undefined' && id !== 'null' ? id.toLowerCase() : '';
}

function addOwner(index, id, owner) {
  const key = normalizeId(id);
  const name = String(owner || '').trim().toLowerCase();
  if (!key || !name) return;
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(name);
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });

  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  try {
    // 1. owner index from submissions
    const subs = await fetchKvResult(baseUrl, token, '/hgetall/nf_subs');
    const index = new Map();
    let submissionRows = 0;
    if (subs && typeof subs === 'object') {
      for (const raw of Object.values(subs)) {
        let sub = raw;
        if (typeof raw === 'string') { try { sub = JSON.parse(raw); } catch (_error) { continue; } }
        if (!sub || typeof sub !== 'object') continue;
        const owner = sub.discordUsername || sub.username || '';
        submissionRows++;
        addOwner(index, sub.code, owner);
        addOwner(index, sub.linkId, owner);
      }
    }

    // 2. owner index from cloud-synced books
    const walletKeys = (await scanKeys(baseUrl, token, 'nf_user_data:*')).slice(0, MAX_WALLET_KEYS);
    let walletRows = 0;
    for (const key of walletKeys) {
      const raw = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
      let record = raw;
      if (typeof raw === 'string') { try { record = JSON.parse(raw); } catch (_error) { continue; } }
      if (!record || typeof record !== 'object') continue;
      const owner = key.slice('nf_user_data:'.length);
      for (const book of (Array.isArray(record.myBooks) ? record.myBooks : [])) {
        if (!book || typeof book !== 'object') continue;
        walletRows++;
        addOwner(index, book.code, owner);
        addOwner(index, book.linkId, owner);
      }
    }

    // 3. compare with the public snapshot
    const response = await fetch(LINK_STATS_URL, { headers: { 'User-Agent': 'novelflow-admin-audit' } });
    if (!response.ok) return res.status(502).json({ error: `link-stats unavailable (${response.status})` });
    const snapshot = await response.json();
    const links = snapshot.links && typeof snapshot.links === 'object' ? snapshot.links : {};

    const report = { recoverable: 0, recoverableVisits: 0, recoverableDn: 0, conflict: 0, conflictDn: 0, unknown: 0, unknownDn: 0, owned: 0, ownedDn: 0 };
    const perOwner = new Map();
    const recoverableSample = [];
    const conflictSample = [];

    for (const [adId, row] of Object.entries(links)) {
      if (!row || typeof row !== 'object') continue;
      const dn = Number(row.dn_income) || 0;
      const visits = Number(row.visits || row.unique_users || 0);
      const owner = String(row.koc_username || '').trim();
      if (owner) { report.owned++; report.ownedDn += dn; continue; }
      const owners = index.get(normalizeId(adId));
      if (owners && owners.size === 1) {
        const who = Array.from(owners)[0];
        report.recoverable++;
        report.recoverableVisits += visits;
        report.recoverableDn += dn;
        perOwner.set(who, (perOwner.get(who) || 0) + dn);
        if (recoverableSample.length < 15) recoverableSample.push({ ad_id: adId, owner: who, visits, dn });
      } else if (owners && owners.size > 1) {
        report.conflict++;
        report.conflictDn += dn;
        if (conflictSample.length < 10) conflictSample.push({ ad_id: adId, owners: Array.from(owners).slice(0, 4), dn });
      } else {
        report.unknown++;
        report.unknownDn += dn;
      }
    }

    const topOwners = Array.from(perOwner.entries()).sort((a, b) => b[1] - a[1]).slice(0, 20)
      .map(([owner, dn]) => ({ owner, recoverable_dn: Math.round(dn * 100) / 100 }));

    return res.status(200).json({
      success: true,
      snapshot: { last_updated: snapshot.last_updated || null, assets: Object.keys(links).length },
      index: { submission_rows: submissionRows, wallet_rows: walletRows, wallet_keys: walletKeys.length, distinct_ids: index.size },
      totals: {
        owned: report.owned,
        owned_dn: Math.round(report.ownedDn * 100) / 100,
        recoverable: report.recoverable,
        recoverable_visits: report.recoverableVisits,
        recoverable_dn: Math.round(report.recoverableDn * 100) / 100,
        conflict: report.conflict,
        conflict_dn: Math.round(report.conflictDn * 100) / 100,
        unknown: report.unknown,
        unknown_dn: Math.round(report.unknownDn * 100) / 100,
      },
      top_owners: topOwners,
      recoverable_sample: recoverableSample,
      conflict_sample: conflictSample,
    });
  } catch (error) {
    console.error('[admin-attribution-audit] error:', error && error.message);
    return res.status(503).json({ error: 'Attribution audit unavailable' });
  }
};
