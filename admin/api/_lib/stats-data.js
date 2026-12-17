// Shared data loader for admin KOC stats.
// Primary source: ad_id_details.json on GitHub (refreshed every 2h by pipeline).
// Redis (Upstash) provides submission metadata (linkId/code/bookId/cover/kocName).
// Caches ad_id_details.json in memory for 5min to avoid refetch per request.

const AD_ID_DETAILS_URL = 'https://raw.githubusercontent.com/loboscantante849-coder/novelflow-dashboard/main/ad_id_details.json';
const { fetchKvResult, kvUpstreamError } = require('./kv-rest');
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 min
const MAX_STALE_CACHE_MS = 2 * 60 * 60 * 1000; // 2 hours
const FETCH_TIMEOUT_MS = 8000;
const FETCH_RETRIES = 1;

let AD_CACHE = { data: null, expires: 0, fetchedAt: 0 };

// Canonicalize a username for by_promoter lookup. Keep CJK + Latin + digits;
// collapse whitespace/punctuation to single underscore; trim.
function canonize(name) {
  const raw = String(name || '').toLowerCase().trim();
  if (!raw) return '';
  return raw
    .replace(/[\s\-–—.·@#$%^&*()+=[\]{};:'"<>/\\|!?~`]+/g, '_')
    .replace(/__+/g, '_')
    .replace(/^_|_$/g, '');
}

// Alias map: observed raw discordUsername -> canonical by_promoter key.
const ALIAS_MAP = {
  'eliza_star': 'eliza_stellar',
  'eliza stellar': 'eliza_stellar',
  '@cons_espher': 'cons_espher',
  '@cons espher': 'cons_espher',
  'cons espher': 'cons_espher',
};

function resolveCanon(rawName) {
  if (!rawName) return '';
  const trimmed = String(rawName).trim().replace(/^@/, '');
  const key = trimmed.toLowerCase();
  if (ALIAS_MAP[key]) return ALIAS_MAP[key];
  const c = canonize(trimmed);
  return ALIAS_MAP[c] || c;
}

async function fetchJsonWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function getRawAdIdDetails() {
  const now = Date.now();
  if (AD_CACHE.data && AD_CACHE.expires > now) return AD_CACHE.data;
  let lastErr = null;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    try {
      const data = await fetchJsonWithTimeout(AD_ID_DETAILS_URL);
      if (!data || !data.ad_ids || !data.by_promoter) {
        throw new Error('ad_id_details response missing required keys');
      }
      AD_CACHE = {
        data,
        expires: Date.now() + CACHE_TTL_MS,
        fetchedAt: Date.now(),
      };
      return data;
    } catch (e) {
      lastErr = e;
    }
  }
  // Brief upstream outages may use a warm cache, but never serve it indefinitely.
  if (AD_CACHE.data && now - AD_CACHE.fetchedAt <= MAX_STALE_CACHE_MS) return AD_CACHE.data;
  console.error('[stats-data] all fetches failed:', lastErr?.message);
  return null;
}

async function getAdIdDetails() {
  const { unifiedIncome } = require('./unified-income');
  const snapshot = await getRawAdIdDetails();
  if (!snapshot) return null;
  const ledger = await unifiedIncome(snapshot);
  Object.defineProperty(ledger.adData, 'incomeLedger', { value: ledger });
  return ledger.adData;
}

async function getDashboardData() {
  const snapshot = await getAdIdDetails();
  if (!snapshot) {
    const error = new Error('Income source unavailable'); error.code = 'INCOME_SOURCE_UNAVAILABLE'; throw error;
  }
  const ledger = snapshot.incomeLedger;
  return { last_updated: snapshot.last_updated, date_range: snapshot.date_range, incomeLedger: ledger,
    users: Object.fromEntries(Object.entries(ledger.profiles).map(([owner, profile]) => [owner, {
      name: snapshot.by_promoter[owner]?.display_name || owner,
      subscription_revenue_dn: profile.grossTotal, subscription_revenue: profile.grossD14Total,
      subscription_revenue_dn_daily: profile.daily,
    }])) };
}

function r2(n) { return Math.round((+n || 0) * 100) / 100; }

function zeroStats() {
  return { pull_uv: 0, active_uv: 0, new_uv: 0, dn_income: 0, d14_income: 0, daily: {} };
}

// Assets a member recorded themselves. Used by the per-user statistics view so
// income the ad pipeline never matched to a username still reaches its owner.
// `__verifiedAssetIds` wins when present (an empty list means the row carries no
// ownership evidence, which is how CloudSync wallet books are marked).
const VERIFIED_ASSET_IDS_FIELD = '__verifiedAssetIds';

function submissionAssetIds(record) {
  const ids = [];
  const linkId = record && record.linkId ? String(record.linkId).trim() : '';
  const code = record && record.code ? String(record.code).trim() : '';
  if (linkId && linkId !== 'undefined' && linkId !== 'null') ids.push(linkId);
  if (record && record.inviteCode) {
    ids.push(`invite:${String(record.inviteCode).trim()}`);
  } else if (code && code !== linkId && code !== 'undefined' && code !== 'null') {
    ids.push(code);
  }
  return Array.from(new Set(ids));
}

function getVerifiedAssetIds(record) {
  const value = record && record[VERIFIED_ASSET_IDS_FIELD];
  if (Array.isArray(value)) return Array.from(new Set(value.map(String).filter(Boolean)));
  return submissionAssetIds(record);
}

/**
 * Build a per-ad_id stats lookup restricted to one promoter.
 * Returns { byAdId, promoterEntry }.
 */
function buildAdIdLookupForUser(adData, usernameCanon, submissions = []) {
  const byAdId = {};
  if (!adData || !adData.ad_ids) return { byAdId, promoterEntry: null };
  const promoterEntry = (usernameCanon && adData.by_promoter) ? (adData.by_promoter[usernameCanon] || null) : null;

  const allowedAdIds = (() => {
    const s = new Set();
    if (promoterEntry) {
      (promoterEntry.links || []).forEach(a => s.add(String(a)));
      (promoterEntry.codes || []).forEach(a => s.add(String(a)));
      (promoterEntry.invites || []).forEach(a => s.add(`invite:${String(a)}`));
    }
    // The member's own submission rows are the same ownership evidence the
    // production dashboard uses, so both views agree.
    for (const submission of Array.isArray(submissions) ? submissions : []) {
      for (const assetId of getVerifiedAssetIds(submission)) s.add(assetId);
    }
    return s;
  })();

  for (const [adId, entry] of Object.entries(adData.ad_ids)) {
    if (adData.income_ledger && (adData.attribution_conflicts?.[adId] || entry.username_canon !== usernameCanon)) continue;
    if (!allowedAdIds.has(adId)) {
      // Fallback: if entry is tagged with this username_canon, include even if not in promoterEntry
      if (entry.username_canon !== usernameCanon) continue;
    }
    const stats = entry.stats || {};
    const dailyObj = {};
    if (Array.isArray(entry.daily)) {
      for (const d of entry.daily) {
        if (!d || !d.dt) continue;
        dailyObj[d.dt] = {
          pull_uv: +d.pull_uv || 0,
          new_uv: +d.new_uv || 0,
          dn_income: +d.dn_income || 0,
        };
      }
    } else if (entry.daily && typeof entry.daily === 'object') {
      for (const [dt, v] of Object.entries(entry.daily)) {
        dailyObj[dt] = {
          pull_uv: +v.pull_uv || 0,
          new_uv: +v.new_uv || 0,
          dn_income: +v.dn_income || 0,
        };
      }
    }
    byAdId[adId] = {
      channel: entry.channel || 'link',
      username_canon: entry.username_canon || null,
      book_name: entry.book_name || null,
      pull_uv: +stats.pull_uv || 0,
      new_uv: +stats.new_uv || 0,
      dn_income: +stats.dn_income || 0,
      daily: dailyObj,
    };
  }
  return { byAdId, promoterEntry };
}

/**
 * Load all submissions for ALL users from Redis (admin view).
 * Returns Map<usernameCanon, sub[]> and Map<adId, sub>.
 */
async function loadAllSubmissions(kvUrl, kvToken) {
  const kvArr = await fetchKvResult(kvUrl, kvToken, '/hgetall/nf_subs');
  if (!Array.isArray(kvArr) || kvArr.length % 2 !== 0) {
    throw kvUpstreamError('Redis submissions response is invalid');
  }
  const subsByUser = new Map(); // canon -> [sub]
  const nfSubsRaw = new Map(); // subKey -> sub object
  for (let i = 0; i < kvArr.length; i += 2) {
    const key = kvArr[i];
    const val = kvArr[i + 1];
    if (!key || key.startsWith('_pending_')) continue;
    try {
      const sub = typeof val === 'string' ? JSON.parse(val) : val;
      sub._subKey = key;
      nfSubsRaw.set(key, sub);
      const canon = resolveCanon(sub.discordUsername || sub.username || '');
      if (canon) {
        if (!subsByUser.has(canon)) subsByUser.set(canon, []);
        subsByUser.get(canon).push(sub);
      }
    } catch (_) { /* skip corrupt */ }
  }
  return { subsByUser, nfSubsRaw };
}

/**
 * Compute D14 cutoff date as YYYY-MM-DD in UTC.
 */
function d14Cutoff() {
  const d = new Date(Date.now() - 14 * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * Given a stats entry with daily{}, return D14 incremental dn_income.
 * dn_income in daily snapshots is cumulative cohort LTV (monotonically non-decreasing).
 * D14 revenue = latest dn_income - dn_income at cutoff date (or earliest day if cutoff not reached).
 * This gives the $ earned in the last 14 days (cohort increment), NOT a sum of daily cumulative values.
 */
function d14FromDaily(daily) {
  if (!daily) return 0;
  const entries = Object.entries(daily)
    .filter(([dt, v]) => dt && v && typeof v.dn_income === 'number')
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return 0;
  const latest = +entries[entries.length - 1][1].dn_income || 0;
  const cutoff = d14Cutoff();
  // Find first day on/after cutoff; if none (all older), use earliest day; if days before cutoff exist, use last day before cutoff as baseline
  let baseline = 0;
  let beforeCutoff = null;
  for (const [dt, v] of entries) {
    if (dt < cutoff) {
      beforeCutoff = +v.dn_income || 0;
    } else {
      break;
    }
  }
  if (beforeCutoff !== null) {
    baseline = beforeCutoff;
  } else {
    // All days are after cutoff -> take earliest snapshot in window as baseline (avoids penalizing new links)
    baseline = +entries[0][1].dn_income || 0;
  }
  return Math.max(0, latest - baseline);
}

// The pipeline's daily dn_income is already an independent per-day amount.
// Build a running total only for display; never subtract adjacent days.
function buildDailyIncome(aggregate) {
  let cumulative = 0;
  return Object.entries(aggregate || {})
    .filter(([date, row]) => /^\d{4}-\d{2}-\d{2}$/.test(date) && row && Number.isFinite(Number(row.income_dn)))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, row]) => {
      const income = r2(Number(row.income_dn));
      cumulative = r2(cumulative + income);
      return {
        date,
        income,
        cumulative_income: cumulative,
        visits: Math.round(Number(row.visits) || 0),
        new_users: Math.round(Number(row.new_users) || 0),
      };
    });
}

function policyIncomeFromAggregate(aggregate, effectiveDate = '2026-08-10', rate = 0.8) {
  const entries = Object.entries(aggregate || {})
    .filter(([date, row]) => /^\d{4}-\d{2}-\d{2}$/.test(date) && row && Number.isFinite(Number(row.income_dn)))
    .sort(([a], [b]) => a.localeCompare(b));
  let gross = 0;
  let credited = 0;
  let historicalGross = 0;
  let postCutoffGross = 0;
  let postCutoffCredited = 0;
  for (const [date, row] of entries) {
    const daily = r2(Number(row.income_dn));
    gross = r2(gross + daily);
    if (date >= effectiveDate) {
      postCutoffGross = r2(postCutoffGross + daily);
      postCutoffCredited = r2(postCutoffCredited + r2(daily * rate));
      credited = r2(credited + r2(daily * rate));
    } else {
      historicalGross = r2(historicalGross + daily);
      credited = r2(credited + daily);
    }
  }
  return {
    gross,
    credited,
    historical_gross: historicalGross,
    post_cutoff_gross: postCutoffGross,
    post_cutoff_credited: postCutoffCredited,
    complete: entries.length > 0,
  };
}

function promoterPolicyIncome(adData, usernameCanon, effectiveDate = '2026-08-10', rate = 0.8) {
  const promoter = adData && adData.by_promoter && adData.by_promoter[usernameCanon];
  const gross = r2(promoter && promoter.total_dn);
  const { byAdId } = buildAdIdLookupForUser(adData, usernameCanon);
  const aggregate = {};
  for (const entry of Object.values(byAdId || {})) for (const [date, row] of Object.entries(entry.daily || {})) {
    if (!aggregate[date]) aggregate[date] = { income_dn: 0 };
    aggregate[date].income_dn += Number(row && row.dn_income) || 0;
  }
  const policy = policyIncomeFromAggregate(aggregate, effectiveDate, rate);
  const complete = policy.complete && policy.gross === gross;
  return { ...policy, complete, gross_source: gross };
}

/**
 * Build per-user aggregated view for admin dashboard.
 * Returns { users: {canon: {displayName,income_d14,visits,unique,newUsers,completedLinks,totalLinks,books[]}}, totals }.
 */
function buildAdminAggregation(adData, subsByUser, coversMap) {
  const users = {};
  let totalIncomeD14 = 0, totalIncomeDn = 0, totalVisits = 0, totalUnique = 0, totalNew = 0;
  let totalCompletedLinks = 0, totalKocs = 0;

  // Start from the pipeline's by_promoter list, then add promoters the
  // pipeline never mapped but whose own submission rows point at real assets.
  // Hiding them would make the admin table disagree with the member's page.
  const promoterKeys = new Set(Object.keys(adData.by_promoter || {}));
  promoterKeys.delete('_unmapped');
  for (const [canon, subs] of subsByUser.entries()) {
    if (adData.income_ledger) continue;
    if (!canon || promoterKeys.has(canon)) continue;
    const ownsKnownAsset = subs.some(sub => submissionAssetIds(sub).some(id => adData.ad_ids[id]));
    if (ownsKnownAsset) promoterKeys.add(canon);
  }

  for (const canon of promoterKeys) {
    const pEntry = (adData.by_promoter || {})[canon]
      || { display_name: canon, links: [], codes: [], invites: [], books: [] };
    const displayName = pEntry.display_name || canon;
    // Find Redis submissions for this user
    const redisSubs = subsByUser.get(canon) || [];
    // Gather ad_id-level stats for this promoter
    const adIds = Object.keys(buildAdIdLookupForUser(adData, canon, redisSubs).byAdId);
    const byAdId = {};
    for (const aid of adIds) {
      const e = adData.ad_ids[aid];
      if (!e) continue;
      byAdId[aid] = {
        channel: e.channel,
        book_name: e.book_name,
        stats: e.stats || {},
        daily: Array.isArray(e.daily) ? e.daily : Object.entries(e.daily || {}).map(([dt,v]) => ({dt, ...v})),
      };
    }
    const knownAdIds = new Set();
    const books = [];
    let uDn = 0, uD14 = 0, uVisits = 0, uNew = 0;
    let completed = 0, total = 0;

    // Pre-build bookName lookup from pipeline books
    const bookNameByAdId = {};
    for (const pb of (pEntry.books || [])) {
      for (const paid of (pb.ad_ids || []).map(String)) { bookNameByAdId[paid] = pb.name; }
    }

    for (const sub of redisSubs) {
      total++;
      const linkId = sub.linkId ? String(sub.linkId) : null;
      const code = sub.inviteCode ? `invite:${String(sub.inviteCode)}` : (sub.code ? String(sub.code) : null);
      const bookName = sub.matchedBookName || sub.bookName || 'Unknown';
      // Collect link + code stats separately
      const linkSt = linkId && !knownAdIds.has(linkId) && byAdId[linkId] ? byAdId[linkId] : null;
      if (linkId) knownAdIds.add(linkId);
      const codeSt = code && !knownAdIds.has(code) && byAdId[code] ? byAdId[code] : null;
      if (code) knownAdIds.add(code);
      // Resolve book name from pipeline
      const resolvedTitle = (linkSt && bookNameByAdId[linkId]) || (codeSt && bookNameByAdId[code]) || bookName;

      const linkDn = linkSt ? (+linkSt.stats.dn_income||0) : 0;
      const linkUv = linkSt ? (+linkSt.stats.pull_uv||0) : 0;
      const linkNew = linkSt ? (+linkSt.stats.new_uv||0) : 0;
      const codeDn = codeSt ? (+codeSt.stats.dn_income||0) : 0;
      const codeUv = codeSt ? (+codeSt.stats.pull_uv||0) : 0;
      const codeNew = codeSt ? (+codeSt.stats.new_uv||0) : 0;
      const linkD14 = linkSt ? d14FromDaily(Array.isArray(linkSt.daily) ? Object.fromEntries((linkSt.daily||[]).filter(Boolean).map(d=>[d.dt,d])) : (linkSt.daily||{})) : 0;
      const codeD14 = codeSt ? d14FromDaily(Array.isArray(codeSt.daily) ? Object.fromEntries((codeSt.daily||[]).filter(Boolean).map(d=>[d.dt,d])) : (codeSt.daily||{})) : 0;

      const totalDn = linkDn + codeDn;
      const totalUv = linkUv + codeUv;
      const totalNew = linkNew + codeNew;
      const totalD14 = linkD14 + codeD14;
      uDn += totalDn; uD14 += totalD14; uVisits += totalUv; uNew += totalNew;

      let channel = 'none';
      if (linkSt && codeSt) channel = 'both';
      else if (linkSt) channel = 'link';
      else if (codeSt) channel = code.startsWith('invite:') ? 'invite' : 'code';
      else channel = linkId ? 'link' : 'code';

      books.push({
        code: code || null,
        linkId: linkId || null,
        bookId: sub.bookId || null,
        title: resolvedTitle,
        bookName: resolvedTitle,
        cover: sub.bookId ? (coversMap[sub.bookId] || null) : null,
        status: sub.status || 'completed',
        // Aggregated totals
        income: r2(totalDn),
        income_dn: r2(totalDn),
        income_d14: r2(totalD14),
        visits: totalUv,
        unique: totalUv,
        newUsers: totalNew,
        // Link breakdown
        linkIncome: r2(linkDn),
        linkUv: linkUv,
        linkNew: linkNew,
        linkD14: r2(linkD14),
        // Code breakdown
        codeIncome: r2(codeDn),
        codeUv: codeUv,
        codeNew: codeNew,
        codeD14: r2(codeD14),
        source: channel,
      });
      if (linkId) knownAdIds.add(linkId);
      if (code) knownAdIds.add(code);
      if (sub.status === 'completed') completed++;
    }

    // Orphan ad_ids (in pipeline but not in Redis subs)
    for (const aid of adIds) {
      if (knownAdIds.has(aid)) continue;
      const e = byAdId[aid];
      if (!e) continue;
      knownAdIds.add(aid);
      const isInvite = aid.startsWith('invite:');
      const isCode = isInvite || (pEntry.codes || []).map(String).includes(aid);
      const dn = +e.stats.dn_income || 0;
      let d14 = 0;
      const dailyMap = {};
      if (Array.isArray(e.daily)) {
        for (const dd of e.daily) if (dd && dd.dt) dailyMap[dd.dt] = dd;
      } else if (e.daily) {
        Object.assign(dailyMap, e.daily);
      }
      d14 = d14FromDaily(dailyMap);
      const bookName = bookNameByAdId[aid] || e.book_name || 'Unknown';
      uDn += dn;
      uD14 += d14;
      uVisits += +e.stats.pull_uv || 0;
      uNew += +e.stats.new_uv || 0;
      books.push({
        code: isCode ? aid : null,
        linkId: isCode ? null : aid,
        bookId: null,
        title: bookName,
        bookName: bookName,
        cover: null,
        status: 'completed',
        income: r2(dn),
        income_dn: r2(dn),
        income_d14: r2(d14),
        visits: +e.stats.pull_uv || 0,
        unique: +e.stats.pull_uv || 0,
        newUsers: +e.stats.new_uv || 0,
        linkIncome: isCode ? 0 : r2(dn),
        linkUv: isCode ? 0 : (+e.stats.pull_uv||0),
        linkNew: isCode ? 0 : (+e.stats.new_uv||0),
        codeIncome: isCode ? r2(dn) : 0,
        codeUv: isCode ? (+e.stats.pull_uv||0) : 0,
        codeNew: isCode ? (+e.stats.new_uv||0) : 0,
        source: isInvite ? 'invite' : (isCode ? 'code' : 'link'),
      });
      completed++;
      total++;
    }

    users[canon] = {
      displayName,
      username: canon,
      income: r2(uDn),       // total lifetime income (admin UI main income column)
      income_d14: r2(uD14),  // last 14 days incremental
      visits: Math.round(uVisits),
      unique: Math.round(uVisits),
      newUsers: Math.round(uNew),
      totalLinks: total,
      completedLinks: completed,
      books,
    };
    if (total > 0 || uDn > 0 || uVisits > 0 || uNew > 0) {
      totalKocs++;
      totalIncomeD14 += uD14;
      totalIncomeDn += uDn;
      totalVisits += uVisits;
      totalUnique += uVisits;
      totalNew += uNew;
      totalCompletedLinks += completed;
    }
  }

  return {
    users,
    totals: {
      income: r2(totalIncomeDn),    // total lifetime
      income_d14: r2(totalIncomeD14),
      income_dn: r2(totalIncomeDn),
      visits: Math.round(totalVisits),
      unique: Math.round(totalUnique),
      newUsers: Math.round(totalNew),
      totalLinks: totalCompletedLinks,
      totalUsers: totalKocs,
    },
    last_updated: adData.last_updated || new Date().toISOString(),
  };
}

module.exports = {
  canonize,
  resolveCanon,
  getAdIdDetails,
  getRawAdIdDetails,
  getDashboardData,
  buildAdIdLookupForUser,
  loadAllSubmissions,
  buildAdminAggregation,
  d14FromDaily,
  buildDailyIncome,
  policyIncomeFromAggregate,
  promoterPolicyIncome,
  d14Cutoff,
  r2,
  zeroStats,
};
