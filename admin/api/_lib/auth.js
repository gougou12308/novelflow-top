/**
 * Admin shared auth middleware
 * - Rejects requests if JWT_SECRET or ADMIN_PASSWORD not configured
 * - Timing-safe password verification
 * - HS256 JWT sign/verify (no fallback secrets)
 */
const crypto = require('crypto');

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET not configured');
  return secret;
}

function getVerificationSecrets() {
  const current = getJwtSecret();
  const previous = process.env.JWT_SECRET_PREVIOUS;
  return previous && previous !== current ? [current, previous] : [current];
}

function matchesSignature(signature, signingInput, secret) {
  const expected = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

function getAdminPassword() {
  const pwd = process.env.ADMIN_PASSWORD;
  if (!pwd) throw new Error('ADMIN_PASSWORD not configured');
  return pwd;
}

function getAdminUser() {
  return process.env.ADMIN_USER || 'xujt';
}

function signJWT(payload, maxAgeSec = 7 * 86400) {
  const secret = getJwtSecret();
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + maxAgeSec };
  const header = { alg: 'HS256', typ: 'JWT' };
  const encH = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encP = Buffer.from(JSON.stringify(body)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${encH}.${encP}`).digest('base64url');
  return `${encH}.${encP}.${sig}`;
}

function verifyJWT(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null;
    const validSignature = getVerificationSecrets().some(secret =>
      matchesSignature(s, `${h}.${p}`, secret)
    );
    if (!validSignature) return null;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    const now = Date.now() / 1000;
    if (typeof payload.exp !== 'number' || now > payload.exp) return null;
    if (typeof payload.iat === 'number' && payload.iat > now + 300) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function getAuthPayload(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const p = verifyJWT(authHeader.slice(7).trim());
    if (p) return p;
  }
  const cookieHeader = req.headers.cookie || '';
  const m = cookieHeader.match(/admin_token=([^;]+)/);
  if (m) {
    const p = verifyJWT(m[1]);
    if (p) return p;
  }
  return null;
}

// A valid signature alone is not enough for privileged admin endpoints. The
// dashboard and admin deployments can temporarily share JWT verification
// secrets during rotation, so require the admin-login identity as well.
function isAdminPayload(payload) {
  if (!payload || typeof payload.user !== 'string') return false;
  return timingSafeEqualStr(payload.user, getAdminUser());
}

function requireAdminAuth(req) {
  const payload = getAuthPayload(req);
  return isAdminPayload(payload) ? payload : null;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPassword(password) {
  try {
    const expected = getAdminPassword();
    return timingSafeEqualStr(String(password || ''), expected);
  } catch (e) {
    return false;
  }
}

module.exports = {
  signJWT,
  verifyJWT,
  getAuthPayload,
  requireAdminAuth,
  isAdminPayload,
  getAdminUser,
  verifyPassword,
  timingSafeEqualStr,
};
