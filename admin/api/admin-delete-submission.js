// Remove an accidental or test promotion submission.
//
// Deletes the nf_subs row, the member's nf_user_subs index entry and any
// matching myBooks row on the wallet. Reports what existed before deleting, so
// the operator can see exactly what was removed.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { fetchKvResult, executeKvCommand, getJson, scanKeys } = require('./_lib/kv-rest');

const WALLET_PREFIX = 'nf_user_data:';

function normalizeUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return /^[\u4e00-\u9fff\u3400-\u4dbfa-z0-9_.@\- ]{1,50}$/.test(username) ? username : null;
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
  const username = normalizeUsername(body.username);
  const key = String(body.key || '').trim();
  const linkId = String(body.linkId || '').trim();
  const code = String(body.code || '').trim();
  if (!username || (!key && !linkId && !code)) {
    return res.status(400).json({ error: 'username and one of key/linkId/code are required' });
  }
  const confirm = String(body.confirm || '') === '1';

  try {
    const raw = key
      ? await fetchKvResult(baseUrl, token, `/hget/nf_subs/${encodeURIComponent(key)}`)
      : null;
    let record = raw;
    if (typeof raw === 'string') { try { record = JSON.parse(raw); } catch (_error) { record = null; } }
    const before = { key: key || null, linkId: linkId || (record && record.linkId) || null, code: code || (record && record.code) || null, owner: (record && (record.discordUsername || record.username)) || null };
    // The member may have several wallet spellings; the row can live in any of
    // them, so clear it from every matching key instead of one guess.
    const walletKeys = (await scanKeys(baseUrl, token, `${WALLET_PREFIX}*`))
      .filter(candidate => String(candidate).slice(WALLET_PREFIX.length).toLowerCase() === username);
    const removeIds = new Set([before.linkId, before.code].filter(Boolean).map(String));
    const plans = [];
    for (const walletKey of walletKeys) {
      const wallet = (await getJson(baseUrl, token, walletKey)) || {};
      const books = Array.isArray(wallet.myBooks) ? wallet.myBooks : [];
      const kept = books.filter(book => !removeIds.size || ![book && book.linkId, book && book.code].filter(Boolean).some(id => removeIds.has(String(id))));
      plans.push({ walletKey, wallet, books, kept });
    }
    const removedBooks = plans.reduce((sum, plan) => sum + (plan.books.length - plan.kept.length), 0);
    const preview = {
      submission: before,
      wallet_keys: plans.map(plan => plan.walletKey),
      wallet_books_removed: removedBooks,
      wallet_books_left: plans.reduce((sum, plan) => sum + plan.kept.length, 0),
      nf_subs_key: key || null,
    };

    if (!confirm) return res.status(200).json({ success: true, dry_run: true, ...preview });

    if (key) await executeKvCommand(baseUrl, token, ['HDEL', 'nf_subs', key]);
    const removedFromIndex = before.code
      ? await fetchKvResult(baseUrl, token, `/srem/nf_user_subs:${encodeURIComponent(username)}/${encodeURIComponent(before.code)}`)
      : null;
    for (const plan of plans) {
      if (plan.kept.length === plan.books.length) continue;
      await executeKvCommand(baseUrl, token, ['SET', plan.walletKey, JSON.stringify({ ...plan.wallet, myBooks: plan.kept })]);
    }
    return res.status(200).json({ success: true, applied: true, ...preview, index_removed: removedFromIndex });
  } catch (error) {
    console.error('[admin-delete-submission] error:', error && error.message);
    return res.status(503).json({ error: 'Submission removal unavailable', detail: error && error.message });
  }
};
