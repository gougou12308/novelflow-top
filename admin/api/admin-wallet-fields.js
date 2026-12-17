// Read-only: dump the money-related fields of every wallet spelling of one
// account so an operator can pick a merge target without guessing.
const { requireAdminAuth } = require('./_lib/auth');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { scanKeys, getJson } = require('./_lib/kv-rest');

const FIELDS = [
  'bonus_balance', 'reward_income_total', 'balance_migrations', 'total_income_override',
  'points', 'vip_days', 'claimed', 'checkin', 'bind_id', 'bind_id_verified_at',
  'withdrawals', 'wallet_merged_from', 'wallet_merged_at', 'wallet_merged_into', 'disabled',
];

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  const username = String(req.query.username || '').trim().toLowerCase();
  const detail = String(req.query.books || '') === '1';
  if (!username) return res.status(400).json({ error: 'username required' });

  try {
    const keys = (await scanKeys(baseUrl, token, 'nf_user_data:*'))
      .filter(key => key.slice('nf_user_data:'.length).toLowerCase() === username);
    const rows = [];
    for (const key of keys) {
      const record = (await getJson(baseUrl, token, key)) || {};
      const row = { key };
      for (const field of FIELDS) {
        if (record[field] === undefined) continue;
        row[field] = field === 'checkin' || field === 'claimed' || field === 'withdrawals'
          ? (Array.isArray(record[field]) ? `${record[field].length} item(s)` : JSON.stringify(record[field]).slice(0, 160))
          : record[field];
      }
      row.my_books = Array.isArray(record.myBooks) ? record.myBooks.length : 0;
      if (detail) {
        row.books = (Array.isArray(record.myBooks) ? record.myBooks : []).map(book => ({
          bookId: book && book.bookId || null,
          code: book && book.code || null,
          linkId: book && book.linkId || null,
          title: (book && (book.title || book.bookName)) || null,
        }));
      }
      rows.push(row);
    }
    return res.status(200).json({ success: true, username, rows });
  } catch (error) {
    return res.status(503).json({ error: 'Wallet fields unavailable', detail: error && error.message });
  }
};
