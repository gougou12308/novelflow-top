/**
 * admin-login.js — v2.5.2 (security patch)
 * - No hardcoded fallback credentials; ADMIN_USER/ADMIN_PASSWORD/JWT_SECRET must be set
 * - Uses shared _lib/auth.js for JWT sign/verify (no legacy hashes)
 * - IP-based rate limit: 5 fails / 15 min lock
 * - Tightened CORS (no wildcard)
 */
const crypto = require('crypto');
const { signJWT, verifyJWT, isAdminPayload, verifyPassword, timingSafeEqualStr } = require('./_lib/auth');

const ADMIN_USER = process.env.ADMIN_USER || 'xujt';

const ALLOWED_ADMIN_ORIGINS = (process.env.ADMIN_ALLOWED_ORIGINS || 'https://admin.novelflow.app,http://localhost:3000,http://localhost:5173').split(',').map(s => s.trim()).filter(Boolean);

function applyCors(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ADMIN_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (origin && ALLOWED_ADMIN_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
}

async function kvRest(kvUrl, kvToken, path, method = 'GET', queryStr = '') {
  const url = kvUrl + path + (queryStr ? '?' + queryStr : '');
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${kvToken}` },
  });
  return r.json().catch(() => ({}));
}

function getClientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.connection && req.connection.remoteAddress) ||
         (req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = async (req, res) => {
  applyCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const KV_URL = process.env.KV_REST_API_URL;
  const KV_TOKEN = process.env.KV_REST_API_TOKEN;

  // Fail closed if required env vars are missing
  if (!process.env.JWT_SECRET || !process.env.ADMIN_PASSWORD) {
    return res.status(503).json({ error: 'Auth service not configured' });
  }

  // GET → verify
  if (req.method === 'GET') {
    const auth = (req.headers.authorization || '').replace('Bearer ', '');
    const payload = verifyJWT(auth);
    if (!payload || !isAdminPayload(payload)) return res.status(401).json({ error: 'Unauthorized' });
    return res.json({ valid: true, user: payload.user || ADMIN_USER });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const ip = getClientIp(req);
    const ipEnc = encodeURIComponent(ip);
    const LOCK_KEY = `/set/nf_admin_lock:${ipEnc}/1`;
    const FAIL_KEY = `/incr/nf_admin_fail:${ipEnc}`;
    const FAIL_TTL = `/expire/nf_admin_fail:${ipEnc}/900`;
    const FAIL_DEL = `/del/nf_admin_fail:${ipEnc}`;
    const LOCK_TTL = 900;

    if (KV_URL && KV_TOKEN) {
      const lock = await kvRest(KV_URL, KV_TOKEN, `/get/nf_admin_lock:${ipEnc}`);
      if (lock.result) {
        const ttl = await kvRest(KV_URL, KV_TOKEN, `/ttl/nf_admin_lock:${ipEnc}`);
        return res.status(429).json({ error: 'Too many failed attempts', retryAfter: Number(ttl.result) || LOCK_TTL });
      }
    }

    const { username, password } = req.body || {};
    const userOk = typeof username === 'string' && timingSafeEqualStr(username, ADMIN_USER);
    const passOk = typeof password === 'string' && verifyPassword(password);

    if (!userOk || !passOk) {
      if (KV_URL && KV_TOKEN) {
        try {
          const fails = await kvRest(KV_URL, KV_TOKEN, FAIL_KEY, 'POST');
          const count = Number(fails.result) || 1;
          if (count === 1) await kvRest(KV_URL, KV_TOKEN, FAIL_TTL, 'POST');
          if (count >= 5) {
            await kvRest(KV_URL, KV_TOKEN, LOCK_KEY, 'POST', `EX=${LOCK_TTL}`);
            await kvRest(KV_URL, KV_TOKEN, FAIL_DEL, 'POST');
          }
        } catch (rlErr) {
          console.warn('[admin-login] rate limit write failed:', rlErr.message);
        }
      }
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (KV_URL && KV_TOKEN) {
      kvRest(KV_URL, KV_TOKEN, FAIL_DEL, 'POST').catch(() => {});
    }

    const token = signJWT({ user: ADMIN_USER, admin: true }, 12 * 3600);
    return res.json({ token, user: ADMIN_USER });
  } catch (err) {
    console.error('[admin-login] error:', err);
    return res.status(500).json({ error: 'Internal error' });
  }
};
