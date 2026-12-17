// Consolidate historical wallet spellings of one account.
//
// The marker `nf_wallet_alias:<spelling>` tells the dashboard that a second
// Redis key is the same member. Nothing is deleted and no balance moves, so the
// member's login keeps working while the duplicate stops counting as a separate
// wallet. Preview by default; `apply=1` writes the markers.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult, executeKvCommand, scanKeys } = require('./_lib/kv-rest');
const { buildWalletIndex, resolveWalletStorage } = require('./_lib/wallet-storage');

const WALLET_PREFIX = 'nf_user_data:';

function parseRecord(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_error) { return null; }
}
const ALIAS_PREFIX = 'nf_wallet_alias:';
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!KV_URL || !KV_TOKEN) return res.status(503).json({ error: 'KV not configured' });

  const body = req.body || {};
  const username = String(
    body.username
    || req.query.username
    || (Array.isArray(body.spellings) && body.spellings.length ? body.spellings[0] : '')
    || '',
  ).trim();
  if (!username) return res.status(400).json({ error: 'username is required' });
  const apply = String(body.apply || req.query.apply || '') === '1';
  const clear = String(body.clear || req.query.clear || '') === '1';

  try {
    const explicit = Array.isArray(body.spellings) ? body.spellings.map(String).filter(Boolean) : [];
    let matches = [];
    if (explicit.length >= 2) {
      const keys = await scanKeys(KV_URL, KV_TOKEN, `${WALLET_PREFIX}*`);
      const existing = new Set(keys.map(key => key.slice(WALLET_PREFIX.length)));
      matches = explicit.filter(name => existing.has(name));
    } else {
      const keys = await scanKeys(KV_URL, KV_TOKEN, `${WALLET_PREFIX}*`);
      const index = buildWalletIndex(keys);
      const wallet = resolveWalletStorage(username, index);
      matches = wallet.matches.map(match => match.storageUsername);
    }
    if (matches.length < 2) {
      return res.status(200).json({ success: true, applied: false, reason: 'single_record', username, records: matches });
    }
    // Fold onto the record that actually holds the member's history, never onto
    // whichever spelling sorts first.
    const score = (record) => {
      if (!record || typeof record !== 'object') return -1;
      const myBooks = Array.isArray(record.myBooks) ? record.myBooks.length : 0;
      const withdrawals = Array.isArray(record.withdrawals) ? record.withdrawals.length : 0;
      const claimed = record.claimed && typeof record.claimed === 'object' ? Object.keys(record.claimed).length : 0;
      const checkins = record.checkin && Array.isArray(record.checkin.history) ? record.checkin.history.length : 0;
      const money = (Number(record.bonus_balance) || 0) + (Number(record.points) || 0) / 1000;
      return myBooks * 10 + withdrawals * 20 + claimed * 5 + checkins + money + (Number(record.vip_days) || 0);
    };
    let richest = matches[0];
    let best = -2;
    for (const name of matches) {
      const raw = await fetchKvResult(KV_URL, KV_TOKEN, `/get/${encodeURIComponent(`${WALLET_PREFIX}${name}`)}`);
      const record = parseRecord(raw);
      const value = score(record);
      if (value > best) { best = value; richest = name; }
    }
    const target = body.target && matches.includes(body.target) ? body.target : richest;
    const planned = matches.map(name => ({
      spelling: name,
      key: `${ALIAS_PREFIX}${String(name).trim().toLowerCase()}`,
      value: target,
      self: name === target,
    }));

    if (clear) {
      await executeKvCommand(KV_URL, KV_TOKEN, [
        'DEL',
        ...planned.filter(item => !item.self).map(item => item.key),
      ]);
      return res.status(200).json({ success: true, cleared: true, username, removed: planned.filter(item => !item.self).map(item => item.key) });
    }

    if (apply) {
      for (const item of planned) {
        // The target keeps a self-marker so pure case variants fold into it too.
        await fetchKvResult(KV_URL, KV_TOKEN, `/set/${encodeURIComponent(item.key)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: item.value,
        });
      }
    }

    return res.status(200).json({
      success: true,
      applied: apply,
      username,
      target,
      records: matches,
      markers: planned,
    });
  } catch (error) {
    console.error('[admin-wallet-alias] error:', error && error.message);
    return res.status(503).json({ error: 'Wallet alias tool unavailable', detail: error && error.message });
  }
};
