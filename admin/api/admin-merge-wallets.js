// Merge every historical wallet spelling of one account into a single record.
//
// Only content fields are merged (books, points, VIP days, claims, check-ins,
// withdrawals, binding). Money fields stay exactly as the target record had
// them, so a merge can never change what the member can withdraw.
//
// POST { username, target?, dry_run? } with an admin JWT. Dry run by default.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult, executeKvCommand, scanKeys } = require('./_lib/kv-rest');
const { buildWalletIndex, resolveWalletStorage } = require('./_lib/wallet-storage');

const WALLET_PREFIX = 'nf_user_data:';
const MONEY_FIELDS = ['bonus_balance', 'balance_migrations', 'total_income_override', 'reward_income_total'];

function parseRecord(value) {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_error) { return null; }
}

function bookKey(book) {
  if (!book || typeof book !== 'object') return null;
  const id = String(book.bookId || book.id || '').trim();
  const code = String(book.code || '').trim();
  const linkId = String(book.linkId || '').trim();
  if (!id && !code && !linkId) return null;
  return [id, code, linkId].join('|');
}

function richerBook(left, right) {
  const score = (book) => Object.values(book || {}).filter(value => value !== null && value !== undefined && value !== '').length;
  return score(right) > score(left) ? { ...left, ...right } : { ...right, ...left };
}

function mergeBooks(records) {
  const merged = new Map();
  for (const record of records) {
    for (const book of (Array.isArray(record.myBooks) ? record.myBooks : [])) {
      const key = bookKey(book);
      if (!key) continue;
      merged.set(key, merged.has(key) ? richerBook(merged.get(key), book) : book);
    }
  }
  return Array.from(merged.values());
}

function mergeDeletedBooks(records) {
  const seen = new Set();
  for (const record of records) {
    for (const value of (Array.isArray(record.deletedBooks) ? record.deletedBooks : [])) {
      const key = typeof value === 'string' ? value : JSON.stringify(value);
      if (key) seen.add(key);
    }
  }
  return Array.from(seen);
}

function mergeWithdrawals(records) {
  const byId = new Map();
  for (const record of records) {
    for (const item of (Array.isArray(record.withdrawals) ? record.withdrawals : [])) {
      if (!item || !item.id) continue;
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}

function mergeClaimed(records) {
  const claimed = {};
  for (const record of records) {
    for (const [key, value] of Object.entries(record.claimed && typeof record.claimed === 'object' ? record.claimed : {})) {
      if (claimed[key] === undefined || (value && claimed[key] && value < claimed[key])) claimed[key] = value;
    }
  }
  return claimed;
}

function mergeCheckin(records) {
  const history = new Set();
  let streak = 0;
  let lastCheckin = null;
  for (const record of records) {
    const checkin = record.checkin && typeof record.checkin === 'object' ? record.checkin : {};
    for (const day of (Array.isArray(checkin.history) ? checkin.history : [])) if (day) history.add(String(day));
    streak = Math.max(streak, Number(checkin.streak) || 0);
    if (checkin.lastCheckin && (!lastCheckin || checkin.lastCheckin > lastCheckin)) lastCheckin = checkin.lastCheckin;
  }
  return { history: Array.from(history).sort(), streak, lastCheckin };
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });

  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  const body = req.body || {};
  const username = String(body.username || '').trim();
  if (!username) return res.status(400).json({ error: 'username is required' });
  const dryRun = body.dry_run !== false;

  try {
    const keys = await scanKeys(baseUrl, token, `${WALLET_PREFIX}*`);
    const index = buildWalletIndex(keys);
    const wallet = resolveWalletStorage(username, index);
    const matches = wallet.matches.map(match => match.storageUsername);
    if (matches.length < 2) {
      return res.status(200).json({ success: true, merged: false, reason: 'single_record', username, records: matches });
    }

    const target = body.target && matches.includes(body.target) ? body.target : wallet.primaryUsername;
    const ordered = [target, ...matches.filter(name => name !== target)];
    const records = [];
    for (const name of ordered) {
      const raw = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`${WALLET_PREFIX}${name}`)}`);
      const parsed = parseRecord(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return res.status(409).json({ success: false, reason: 'unreadable_record', record: name });
      }
      records.push({ name, record: parsed });
    }

    const targetRecord = records[0].record;
    const merged = { ...targetRecord };
    merged.myBooks = mergeBooks(records.map(entry => entry.record));
    merged.deletedBooks = mergeDeletedBooks(records.map(entry => entry.record));
    merged.withdrawals = mergeWithdrawals(records.map(entry => entry.record));
    merged.claimed = mergeClaimed(records.map(entry => entry.record));
    merged.checkin = mergeCheckin(records.map(entry => entry.record));
    merged.points = Math.max(...records.map(entry => Number(entry.record.points) || 0));
    merged.vip_days = Math.max(...records.map(entry => Number(entry.record.vip_days) || 0));
    for (const field of ['bind_id', 'bind_id_verified_at', 'first_bind_vip_at', 'streak_grand_claimed', 'streak_grand_vip_pending', 'lastSyncAt', 'created_at']) {
      if (merged[field] === undefined || merged[field] === null || merged[field] === '') {
        const found = records.map(entry => entry.record[field]).find(value => value !== undefined && value !== null && value !== '');
        if (found !== undefined) merged[field] = found;
      }
    }
    merged.wallet_merged_from = matches.filter(name => name !== target);
    merged.wallet_merged_at = new Date().toISOString();
    // Money is never merged: the target record keeps its own balance fields.
    for (const field of MONEY_FIELDS) if (targetRecord[field] !== undefined) merged[field] = targetRecord[field];

    const summary = records.map(entry => ({
      name: entry.name,
      points: Number(entry.record.points) || 0,
      vip_days: Number(entry.record.vip_days) || 0,
      my_books: Array.isArray(entry.record.myBooks) ? entry.record.myBooks.length : 0,
      withdrawals: Array.isArray(entry.record.withdrawals) ? entry.record.withdrawals.length : 0,
      bonus_balance: Number(entry.record.bonus_balance) || 0,
      checkin_history: entry.record.checkin && Array.isArray(entry.record.checkin.history) ? entry.record.checkin.history.length : 0,
      bind_id: entry.record.bind_id || null,
    }));

    if (!dryRun) {
      await executeKvCommand(baseUrl, token, ['SET', `${WALLET_PREFIX}${target}`, JSON.stringify(merged)]);
    }

    return res.status(200).json({
      success: true,
      dry_run: dryRun,
      username,
      target,
      merged_from: merged.wallet_merged_from,
      before: summary,
      after: {
        points: merged.points,
        vip_days: merged.vip_days,
        my_books: merged.myBooks.length,
        withdrawals: merged.withdrawals.length,
        bonus_balance: Number(merged.bonus_balance) || 0,
        checkin_history: merged.checkin.history.length,
        bind_id: merged.bind_id || null,
        bind_id_verified_at: merged.bind_id_verified_at || null,
      },
      money_fields_kept: MONEY_FIELDS.filter(field => targetRecord[field] !== undefined),
    });
  } catch (error) {
    console.error('[admin-merge-wallets] error:', error && error.message);
    return res.status(503).json({ error: 'Wallet merge unavailable' });
  }
};
