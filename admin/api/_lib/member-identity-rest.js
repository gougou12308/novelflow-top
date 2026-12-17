const { executeKvCommand } = require('./kv-rest');

const MEMBER_ID_NS = 'nf_member_id:v1';
const MEMBER_ID_START = 100;
const ALLOCATE_MEMBER_ID_SCRIPT = `
-- NF_MEMBER_ID_ALLOCATE_V1
local existing = redis.call('get', KEYS[1])
if existing then
  local reverse_key = ARGV[3] .. tostring(existing)
  local owner = redis.call('get', reverse_key)
  if not owner then redis.call('setnx', reverse_key, ARGV[1]) end
  if redis.call('get', reverse_key) == ARGV[1] then return existing end
  return ''
end
local counter = tonumber(redis.call('get', KEYS[2]) or '0')
if counter < tonumber(ARGV[2]) - 1 then
  redis.call('set', KEYS[2], tostring(tonumber(ARGV[2]) - 1))
end
for attempt = 1, 1000 do
  local member_id = redis.call('incr', KEYS[2])
  local reverse_key = ARGV[3] .. tostring(member_id)
  if redis.call('setnx', reverse_key, ARGV[1]) == 1 then
    redis.call('set', KEYS[1], tostring(member_id))
    return tostring(member_id)
  end
end
return ''
`;

function normalizeUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return username && username.length <= 50 ? username : null;
}

async function ensureMemberId(baseUrl, token, usernameValue) {
  const username = normalizeUsername(usernameValue);
  if (!username) throw new Error('Invalid member account');
  const result = Number(await executeKvCommand(baseUrl, token, [
    'EVAL',
    ALLOCATE_MEMBER_ID_SCRIPT,
    '2',
    `${MEMBER_ID_NS}:user:${username}`,
    `${MEMBER_ID_NS}:counter`,
    username,
    String(MEMBER_ID_START),
    `${MEMBER_ID_NS}:id:`,
  ]));
  if (!Number.isInteger(result) || result < MEMBER_ID_START) {
    const error = new Error('Could not allocate member ID');
    error.code = 'MEMBER_ID_UNAVAILABLE';
    throw error;
  }
  return result;
}

module.exports = { ALLOCATE_MEMBER_ID_SCRIPT, MEMBER_ID_START, ensureMemberId, normalizeUsername };
