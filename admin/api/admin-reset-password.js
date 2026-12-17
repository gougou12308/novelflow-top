const crypto = require('crypto');
const { promisify } = require('util');
const { requireAdminAuth } = require('./_lib/auth');
const { executeKvCommand, fetchKvResult, scanKeys } = require('./_lib/kv-rest');
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');

const scrypt = promisify(crypto.scrypt);

function validUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return /^[\u4e00-\u9fff\u3400-\u4dbfa-z0-9_.@\- ]{1,50}$/.test(username) ? username : null;
}

function validPassword(value) {
  // Admin-initiated resets are a privileged, audited action. The operator may
  // deliberately choose a short, easy password for a member who is locked out
  // on a phone, so the self-service complexity policy (8+ chars with a letter
  // and a digit) is not imposed here. Type and length are still bounded.
  return typeof value === 'string' && value.length >= 4 && value.length <= 128;
}

async function createPasswordHash(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'POST,OPTIONS' });
  if (handlePreflight(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdminAuth(req)) return res.status(401).json({ error: 'Unauthorized' });

  const username = validUsername(req.body && req.body.username);
  const password = req.body && req.body.password;
  if (!username || !validPassword(password)) {
    return res.status(400).json({ error: 'Valid username and password are required' });
  }
  const baseUrl = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!baseUrl || !token) return res.status(503).json({ error: 'Storage unavailable' });

  try {
    const hash = await createPasswordHash(password);
    // Consolidate case-only legacy credential keys for this explicitly
    // selected account so login does not see duplicate credential records.
    const credentialKeys = (await scanKeys(baseUrl, token, 'nf_user_pass:*'))
      .filter(key => String(key).slice('nf_user_pass:'.length).toLowerCase() === username);
    await executeKvCommand(baseUrl, token, ['SET', `nf_user_pass:${username}`, hash]);
    const aliases = credentialKeys.filter(key => key !== `nf_user_pass:${username}`);
    if (aliases.length) {
      await executeKvCommand(baseUrl, token, ['DEL', ...aliases]);
      await executeKvCommand(baseUrl, token, ['DEL', ...aliases.map(key => `nf_user_pass_owner:${key.slice('nf_user_pass:'.length)}`)]);
    }
    await executeKvCommand(baseUrl, token, ['DEL', `nf_login_fail:${username}`, `nf_login_lock:${username}`]);
    const saved = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(`nf_user_pass:${username}`)}`);
    if (typeof saved !== 'string' || !saved.startsWith('scrypt$')) {
      return res.status(503).json({ error: 'Password reset verification failed' });
    }
    return res.status(200).json({ success: true, username });
  } catch (error) {
    console.error('[admin-reset-password] error:', error);
    return res.status(503).json({ error: 'Password reset unavailable' });
  }
};
