// Read-only wallet identity diagnostics for support.
//
// Lists every Redis wallet record that resolves to the requested accounts so an
// operator can see duplicate spellings, disabled/merged tombstones and the
// owner indexes without guessing why a member is blocked.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { scanKeys, fetchKvResult } = require('./_lib/kv-rest');
const { buildWalletIndex, resolveWalletStorage } = require('./_lib/wallet-storage');

const MAX_ACCOUNTS = 10;

function parseJson(value) {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_error) { return null; }
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });

  const requested = String((req.query && req.query.username) || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
    .slice(0, MAX_ACCOUNTS);
  if (!requested.length) return res.status(400).json({ error: 'username required (comma separated)' });

  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  try {
    const keys = await scanKeys(baseUrl, token, 'nf_user_data:*');
    const firstBindKeys = await scanKeys(baseUrl, token, 'nf_first_bind_vip:v1:*');
    // Reels are content tooling, not a paid asset, but knowing whether an
    // account ever generated one explains their history to support.
    const reelKeys = await scanKeys(baseUrl, token, 'ac_thread_owner:*');
    const reelOwners = {};
    for (const key of reelKeys) {
      const owner = String(await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`) || '').trim().toLowerCase();
      if (!owner) continue;
      reelOwners[owner] = (reelOwners[owner] || 0) + 1;
    }
    const firstBindMarkers = {};
    for (const key of firstBindKeys) {
      const id = key.slice('nf_first_bind_vip:v1:'.length);
      firstBindMarkers[id] = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
    }
    const index = buildWalletIndex(keys);
    const accounts = [];

    for (const username of requested) {
      const wallet = resolveWalletStorage(username, index);
      const matches = [];
      for (const match of wallet.matches) {
        const raw = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(match.key)}`);
        const record = parseJson(raw);
        matches.push({
          key: match.key,
          storageUsername: match.storageUsername,
          exists: raw !== null && raw !== undefined,
          bytes: typeof raw === 'string' ? raw.length : 0,
          disabled: Boolean(record && record.disabled),
          merged_into: (record && record.wallet_merged_into) || null,
          points: record ? Number(record.points) || 0 : 0,
          vip_days: record ? Number(record.vip_days) || 0 : 0,
          my_books: record && Array.isArray(record.myBooks) ? record.myBooks.length : 0,
          withdrawals: record && Array.isArray(record.withdrawals) ? record.withdrawals.length : 0,
          bind_id: (record && record.bind_id) || null,
          bind_id_verified_at: (record && record.bind_id_verified_at) || null,
        });
      }

      const owners = {};
      for (const match of wallet.matches) {
        for (const prefix of ['nf_identity_owner:', 'nf_user_pass_owner:']) {
          const key = `${prefix}${match.storageUsername}`;
          owners[key] = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
        }
      }

      owners[`nf_identity_owner:${wallet.primaryUsername}`] = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`nf_identity_owner:${wallet.primaryUsername}`)}`);
      owners[`nf_user_pass_owner:${wallet.primaryUsername}`] = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`nf_user_pass_owner:${wallet.primaryUsername}`)}`);

      // Operator-declared alias markers mean the extra keys are the same
      // member, so the panel must not keep flagging them as a conflict.
      const aliasMarkers = {};
      for (const match of matches) {
        const spelling = String(match.storageUsername || '').trim().toLowerCase();
        if (!spelling) continue;
        const marker = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`nf_wallet_alias:${spelling}`)}`);
        if (marker) aliasMarkers[spelling] = String(marker).trim();
      }
      const foldedAs = new Set(Object.values(aliasMarkers).map(target => String(target).trim().toLowerCase()));
      const unfolded = matches.filter(match => {
        const spelling = String(match.storageUsername || '').trim().toLowerCase();
        return !aliasMarkers[spelling];
      });
      const resolvedAsOneAccount = matches.length > 1 && foldedAs.size === 1 && unfolded.length === 0;

      accounts.push({
        username,
        canonical: wallet.canonical,
        primaryUsername: wallet.primaryUsername,
        duplicateRecords: wallet.matches.length,
        strictConflict: resolvedAsOneAccount ? false : wallet.conflict,
        aliasMarkers,
        resolvedAs: resolvedAsOneAccount ? Array.from(foldedAs)[0] : null,
        reels: reelOwners[username.toLowerCase()] || 0,
        matches,
        owners,
      });
    }

    return res.status(200).json({
      success: true,
      walletKeysScanned: keys.length,
      first_bind_markers: firstBindMarkers,
      reel_owners: reelOwners,
      accounts,
    });
  } catch (error) {
    console.error('[admin-wallet-identity] error:', error && error.message);
    return res.status(503).json({ error: 'Wallet identity lookup unavailable' });
  }
};
