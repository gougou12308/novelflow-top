const json = result => ({ ok: true, status: 200, json: async () => ({ result }) });
function report(users) {
  const by_promoter = {}, ad_ids = {};
  for (const [owner, user] of Object.entries(users)) {
    const id = `asset-${owner}`;
    by_promoter[owner] = { display_name: user.name || owner, links: [id] };
    ad_ids[id] = { channel: 'link', username: owner, username_canon: owner,
      stats: { dn_income: user.subscription_revenue_dn || 0 },
      daily: Object.entries(user.subscription_revenue_dn_daily || {}).map(([dt, dn_income]) => ({ dt, dn_income })) };
  }
  return { by_promoter, ad_ids, date_range: { from: '2026-02-01', to: '2026-11-08' } };
}
function ledgerFetch(delegate, store = new Map(), source = null) {
  return async (url, options = {}) => {
    if (String(url).endsWith('/ad_id_details.json') && source) {
      // Keep the test's original source-fetch counter observable.
      const legacy = await delegate(String(url).replace('/ad_id_details.json', '/data.json'), options);
      if (!legacy.ok) return legacy;
      return { ok: true, status: 200, json: async () => report((await legacy.json()).users) };
    }
    if (options.method === 'POST' && String(options.body || '').startsWith('[')) {
      const [op, ...args] = JSON.parse(options.body);
      if (op === 'GET') return json(store.get(args[0]) ?? null);
      if (op === 'MGET') return json(args.map(key => store.get(key) ?? null));
      if (op === 'HGETALL') return json(Object.entries(store.get(args[0]) || {}).flat());
      if (op === 'SCAN') {
        const match = args[args.indexOf('MATCH') + 1];
        const pattern = new RegExp('^' + match.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
        return json(['0', [...store.keys()].filter(key => pattern.test(key))]);
      }
      if (op === 'SET') {
        if (args.includes('NX') && store.has(args[0])) return json(null);
        store.set(args[0], args[1]); return json('OK');
      }
      if (op === 'EVAL') {
        const [script, n, ...values] = args, keys = values.slice(0, n), argv = values.slice(n);
        if (script.includes('NF_USER_DATA_LOCKED_COMMIT_V1')) {
          if (keys.slice(1).some((key, i) => store.get(key) !== argv[i + 1])) return json(0);
          store.set(keys[0], argv[0]); return json(1);
        }
        if (store.get(keys[0]) === argv[0]) store.delete(keys[0]);
        return json(1);
      }
    }
    return delegate(url, options);
  };
}
module.exports = { ledgerFetch, report };
