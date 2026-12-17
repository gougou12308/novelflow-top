// admin-my-stats.js - KOC self-service stats (used by admin detail modal & per-user drill-down).
// Primary source: ad_id_details.json (pipeline pre-aggregated).
// Redis: nf_user_subs:<canon> set + nf_user_data:<canon> for submission metadata.
// Output schema: { username, total_visits, total_unique, total_new, total_income (D14),
//                  income_dn (lifetime), last_updated, visits_daily, unique_daily, new_users_daily, income_daily,
//                  books: [{bookName,code,link,bookId,linkId,submittedAt,kocName,cover,visits,unique_users,new_users,d14_income,dn_income,channel}] }

const {
  getAdIdDetails,
  buildAdIdLookupForUser,
  resolveCanon,
  r2,
  zeroStats,
  d14FromDaily,
  buildDailyIncome,
  policyIncomeFromAggregate,
} = require('./_lib/stats-data');
const { requireAdminAuth } = require('./_lib/auth');
const { readAdjustment } = require('./_lib/admin-adjustments');
const { fetchKvResult, kvUpstreamError } = require('./_lib/kv-rest');


const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
async function kvFetch(path) {
  return { result: await fetchKvResult(KV_URL, KV_TOKEN, path) };
}

const { setCORSHeaders, handlePreflight } = require('./_lib/cors');

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET, OPTIONS' });
  if (handlePreflight(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });

  const username = req.query.username;
  if (!username) return res.status(400).json({ error: 'username required' });

  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });

  const debugLog = [];
  try {
    let canon = resolveCanon(username);
    debugLog.push(`username "${username}" → canon="${canon}"`);

    const adData = await getAdIdDetails();
    if (!adData) return res.status(503).json({ error: 'Data pipeline unavailable', debug: debugLog });
    if (adData.incomeLedger) canon = adData.incomeLedger.profileFor(username).sourceKey || canon;

    // Load submissions from Redis
    const setData = await kvFetch(`/smembers/nf_user_subs:${canon}`);
    let subKeys = Array.isArray(setData.result) ? setData.result : [];
    // Also try lowercase username directly (legacy)
    if (subKeys.length === 0 && canon !== username.toLowerCase()) {
      const set2 = await kvFetch(`/smembers/nf_user_subs:${username.toLowerCase()}`);
      if (Array.isArray(set2.result) && set2.result.length) {
        subKeys = set2.result;
        debugLog.push(`fell back to lowercase username key`);
      }
    }
    debugLog.push(`${subKeys.length} sub keys from Redis set`);

    const submissions = [];
    for (const key of subKeys) {
      const v = await kvFetch(`/hget/nf_subs/${encodeURIComponent(key)}`);
      if (v.result) {
        let sub;
        try { sub = typeof v.result === 'string' ? JSON.parse(v.result) : v.result; }
        catch (cause) { throw kvUpstreamError('Redis submission contains invalid JSON', cause); }
        if (sub.linkId || sub.code) submissions.push(sub);
      }
    }

    // Merge nf_user_data CloudSync books
    const ud = await kvFetch(`/get/nf_user_data:${encodeURIComponent(username)}`);
    if (ud.result) {
      let parsed;
      try { parsed = typeof ud.result === 'string' ? JSON.parse(ud.result) : ud.result; }
      catch (cause) { throw kvUpstreamError('Redis user data contains invalid JSON', cause); }
        if (parsed.myBooks && Array.isArray(parsed.myBooks)) {
          const existingLids = new Set(submissions.map(s => s.linkId).filter(Boolean));
          const existingCodes = new Set(submissions.map(s => String(s.code)).filter(c => c && c !== 'undefined'));
          let added = 0;
          for (const b of parsed.myBooks) {
            const bLid = b.linkId || null;
            const bCode = b.code ? String(b.code) : null;
            const dup = (bLid && existingLids.has(bLid)) || (bCode && existingCodes.has(bCode));
            if (!dup && (bLid || bCode)) {
              submissions.push({
                discordUsername: username,
                status: 'completed',
                code: b.code || bCode,
                linkId: bLid,
                bookId: b.bookId || null,
                matchedBookName: b.title || b.bookName || 'Unknown',
                bookName: b.title || b.bookName || 'Unknown',
                link: b.link || null,
                submittedAt: b.createdAt ? new Date(b.createdAt).toISOString() : null,
                // CloudSync rows are client-writable, so they never grant
                // ownership of an unattributed asset by themselves.
                __verifiedAssetIds: [],
              });
              if (bLid) existingLids.add(bLid);
              if (bCode) existingCodes.add(bCode);
              added++;
            }
          }
          if (added) debugLog.push(`merged ${added} books from nf_user_data`);
        }
      }

    debugLog.push(`total submissions: ${submissions.length}`);

    // The member's own rows are ownership evidence for assets the ad pipeline
    // never matched, so the admin view matches the production dashboard.
    const { byAdId, promoterEntry } = buildAdIdLookupForUser(adData, canon, submissions);

    // Load covers
    const bookIds = [...new Set(submissions.map(s => s.bookId).filter(Boolean).map(String))];
    const coversMap = {};
    for (const bid of bookIds) {
      try {
        const cv = await kvFetch(`/hget/nf_book_covers/${encodeURIComponent(bid)}`);
        if (cv.result) coversMap[bid] = cv.result;
      } catch (error) {
        // Cover metadata is optional; never hide earnings because one cover
        // lookup is unavailable or rejected by the upstream KV service.
        console.warn('[admin-my-stats] cover unavailable:', bid, error.message);
      }
    }
    debugLog.push(`covers: ${Object.keys(coversMap).length}/${bookIds.length}`);

    // Build books[]
    const books = [];
    const aggDaily = {};
    let missingFromPipeline = 0;
    let totalD14 = 0, totalDn = 0, totalVisits = 0, totalNew = 0;

    const seenAdIds = new Set();
    for (const sub of submissions) {
      const linkId = sub.linkId ? String(sub.linkId) : null;
      const code = sub.inviteCode ? `invite:${String(sub.inviteCode)}` : (sub.code ? String(sub.code) : null);
      // v2.5.1: Emit separate rows for link and code so a sub with BOTH no longer leaks code onto the link row.
      // Each row carries a `source` field ('link' | 'code') so the UI can render 🔗/#️⃣ correctly.
      const rows = [];
      if (linkId) rows.push({ kind: 'link', adId: linkId, st: byAdId[linkId] || zeroStats(), ch: (byAdId[linkId]||{}).channel || 'link' });
      if (code && code !== linkId) rows.push({ kind: 'code', adId: code, st: byAdId[code] || zeroStats(), ch: (byAdId[code]||{}).channel || 'code' });
      if (rows.length === 0) {
        // No adId matched pipeline — emit a single zero-stats row preserving linkId or code as available
        if (linkId) rows.push({ kind: 'link', adId: linkId, st: zeroStats(), ch: 'link' });
        else if (code) rows.push({ kind: 'code', adId: code, st: zeroStats(), ch: 'code' });
        else { rows.push({ kind: 'link', adId: null, st: zeroStats(), ch: 'link' }); missingFromPipeline++; }
      }

      for (const {kind, adId, st, ch} of rows) {
        if (adId && seenAdIds.has(adId)) continue;
        if (adId) seenAdIds.add(adId);
        const isCode = (kind === 'code');
        const channel = ch || (isCode ? 'code' : 'link');
        const dn = r2(st.dn_income);
        const d14 = r2(d14FromDaily(st.daily));
        let bookName = sub.matchedBookName || sub.bookName || st.book_name || 'Unknown';
        if (promoterEntry && isCode) {
          for (const pb of (promoterEntry?.books || [])) {
            if ((pb.ad_ids || []).map(String).includes(adId)) { bookName = pb.name; break; }
          }
        }
        const bookId = sub.bookId || null;

        for (const [dt, dv] of Object.entries(st.daily || {})) {
          if (!aggDaily[dt]) aggDaily[dt] = { visits: 0, unique_users: 0, new_users: 0, income_d14: 0, income_dn: 0 };
          aggDaily[dt].visits += dv.pull_uv || 0;
          aggDaily[dt].unique_users += dv.pull_uv || 0;
          aggDaily[dt].new_users += dv.new_uv || 0;
          aggDaily[dt].income_dn += dv.dn_income || 0;
        }

        books.push({
          source: kind,
          bookName,
          code: isCode ? adId : null,       // link rows no longer carry the sub's code
          linkId: isCode ? null : (sub.linkId || adId || null),
          link: sub.link || null,
          adIdKey: adId,
          bookId,
          submittedAt: sub.submittedAt || null,
          kocName: sub.discordUsername || username,
          cover: bookId ? (coversMap[bookId] || '') : '',
          visits: st.pull_uv || 0, unique_users: st.pull_uv || 0, new_users: st.new_uv || 0,
          income: dn, d14_income: d14, dn_income: dn, channel,
        });
        totalD14 += d14; totalDn += dn;
        totalVisits += st.pull_uv || 0; totalNew += st.new_uv || 0;
      }
    }

    // Orphan sync: ad_ids in promoterEntry but not in Redis submissions
    {
      const known = seenAdIds;
      const codeSet = new Set((promoterEntry?.codes || []).map(String));
      let orphanCount = 0;
      for (const aid of Object.keys(byAdId)) {
        if (known.has(aid)) continue;
        const st = byAdId[aid];
        if (!st) continue;
        const isCode = codeSet.has(aid) || aid.startsWith('invite:');
        const kind = aid.startsWith('invite:') ? 'invite' : (isCode ? 'code' : 'link');
        const channel = kind + ' (synced)';
        let bookName = st.book_name || 'Unknown';
        for (const pb of (promoterEntry?.books || [])) {
          if ((pb.ad_ids || []).map(String).includes(aid)) { bookName = pb.name; break; }
        }
        const dn = r2(st.dn_income);
        const d14 = r2(d14FromDaily(st.daily));
        for (const [dt, dv] of Object.entries(st.daily || {})) {
          if (!aggDaily[dt]) aggDaily[dt] = { visits: 0, unique_users: 0, new_users: 0, income_dn: 0 };
          aggDaily[dt].visits += dv.pull_uv || 0;
          aggDaily[dt].unique_users += dv.pull_uv || 0;
          aggDaily[dt].new_users += dv.new_uv || 0;
          aggDaily[dt].income_dn += dv.dn_income || 0;
        }
        books.push({
          source: kind,
          bookName, code: isCode ? aid : null,
          link: null,
          linkId: isCode ? null : aid, adIdKey: aid,
          bookId: null, submittedAt: null,
          kocName: promoterEntry?.display_name || username, cover: '',
          visits: st.pull_uv || 0, unique_users: st.pull_uv || 0, new_users: st.new_uv || 0,
          income: dn, d14_income: d14, dn_income: dn, channel,
        });
        totalD14 += d14; totalDn += dn;
        totalVisits += st.pull_uv || 0; totalNew += st.new_uv || 0;
        orphanCount++;
      }
      if (orphanCount) debugLog.push(`synced ${orphanCount} orphan ad_ids`);
    }

    if (missingFromPipeline) debugLog.push(`${missingFromPipeline}/${books.length} subs not yet in pipeline (zeros)`);

    const visits_daily = {}, unique_daily = {}, new_users_daily = {}, income_daily = {};
    for (const [dt, v] of Object.entries(aggDaily)) {
      if (v.visits) visits_daily[dt] = v.visits;
      if (v.unique_users) unique_daily[dt] = v.unique_users;
      if (v.new_users) new_users_daily[dt] = v.new_users;
      // Daily income is D14 window only? For drill-down, use dn (lifetime daily) is fine.
      if (v.income_dn) income_daily[dt] = r2(v.income_dn);
    }

    // Operator-reviewed income corrections belong in the member's totals, and
    // the member-facing statistics page already adds them. Without this the
    // admin detail view disagreed with both the member page and the admin list.
    let incomeAdjustment = 0;
    try {
      const foundAdjustment = await readAdjustment(KV_URL, KV_TOKEN, username);
      const amount = Number(foundAdjustment && foundAdjustment.value && foundAdjustment.value.amount);
      if (Number.isFinite(amount)) incomeAdjustment = r2(amount);
    } catch (error) {
      console.warn('[admin-my-stats] income adjustment unavailable:', error && error.message);
    }

    return res.json({
      username,
      income_review_required: Boolean(adData.incomeLedger?.profileFor(username).reconciliationReasons.length),
      total_visits: Math.round(totalVisits),
      total_unique: Math.round(totalVisits),
      total_new: Math.round(totalNew),
      total_income: r2(totalDn + incomeAdjustment),  // lifetime (matches admin main income column)
      income_d14: r2(totalD14),          // last 14 days incremental
      income_dn: r2(totalDn + incomeAdjustment),     // lifetime (alias)
      income_adjustment: incomeAdjustment,
      last_updated: adData.last_updated || new Date().toISOString(),
      visits_daily, unique_daily, new_users_daily, income_daily,
      daily_income: buildDailyIncome(aggDaily),
      policy_income: policyIncomeFromAggregate(aggDaily),
      books,
      debug: debugLog,
      version: 'v6-unified-funnel',
    });
  } catch (err) {
    console.error('[admin-my-stats] error:', err);
    if (err && err.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'User statistics storage is temporarily unavailable' });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};
