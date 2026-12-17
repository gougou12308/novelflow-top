'use strict';
const { executeKvCommand } = require('./kv-rest');
const { loadIncomeLedger } = require('./dashboard-shared/income-ledger');
const { applyReviewedAttribution } = require('./dashboard-shared/reviewed-attribution');
function decode(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch (_) { return value; }
}
function ledgerRedis(baseUrl, token) {
  const command = (...args) => executeKvCommand(baseUrl, token, args);
  return {
    get: async key => decode(await command('GET', key)),
    mget: async (...keys) => { const values = await command('MGET', ...keys); return Array.isArray(values) ? values.map(decode) : values; },
    hgetall: async key => {
      const result = await command('HGETALL', key);
      if (!Array.isArray(result)) return result;
      if (result.length % 2) throw new Error('Invalid submission hash');
      return Object.fromEntries(Array.from({ length: result.length / 2 }, (_, i) => [result[i * 2], decode(result[i * 2 + 1])]));
    },
    scan: (cursor, options) => command('SCAN', cursor, 'MATCH', options.match, 'COUNT', options.count),
    set: (key, value, options = {}) => command('SET', key, value, ...(options.nx ? ['NX'] : []), ...(options.ex ? ['EX', options.ex] : [])),
    eval: (script, keys, args) => command('EVAL', script, keys.length, ...keys, ...args),
  };
}
async function unifiedIncome(snapshot) {
  return loadIncomeLedger(ledgerRedis(process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN), applyReviewedAttribution(snapshot));
}
module.exports = { ledgerRedis, unifiedIncome };
