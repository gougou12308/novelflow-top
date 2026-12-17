const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

process.env.JWT_SECRET = 'current-admin-test-secret';
process.env.ADMIN_PASSWORD = 'admin-test-password';

const { signJWT, verifyJWT } = require('../api/_lib/auth');

function signRaw(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${signature}`;
}

test('accepts the previous JWT secret during rotation', () => {
  const previousSecret = 'previous-admin-test-secret';
  process.env.JWT_SECRET_PREVIOUS = previousSecret;
  try {
    const now = Math.floor(Date.now() / 1000);
    const token = signRaw({ user: 'admin', iat: now, exp: now + 60 }, previousSecret);
    assert.equal(verifyJWT(token).user, 'admin');
  } finally {
    delete process.env.JWT_SECRET_PREVIOUS;
  }
});

test('new admin tokens are signed only by the current secret', () => {
  process.env.JWT_SECRET_PREVIOUS = 'previous-admin-test-secret';
  try {
    const token = signJWT({ user: 'admin' }, 60);
    const [header, payload, signature] = token.split('.');
    const currentSignature = crypto.createHmac('sha256', process.env.JWT_SECRET)
      .update(`${header}.${payload}`)
      .digest('base64url');
    const previousSignature = crypto.createHmac('sha256', process.env.JWT_SECRET_PREVIOUS)
      .update(`${header}.${payload}`)
      .digest('base64url');
    assert.equal(signature, currentSignature);
    assert.notEqual(signature, previousSignature);
  } finally {
    delete process.env.JWT_SECRET_PREVIOUS;
  }
});

test('previous-secret tokens stop working after the grace secret is removed', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signRaw(
    { user: 'admin', iat: now, exp: now + 60 },
    'removed-admin-secret',
  );
  assert.equal(verifyJWT(token), null);
});
