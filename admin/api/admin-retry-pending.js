// Admin retry pending records
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { requireAdminAuth } = require('./_lib/auth');

const KV_URL = () => process.env.KV_REST_API_URL;
const KV_TOKEN = () => process.env.KV_REST_API_TOKEN;

async function kvCmd(...args) {
  const url = `${KV_URL()}/${args.join('/')}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${KV_TOKEN()}` } });
  return r.json();
}

async function getBookId(bookTitle) {
  const token = process.env.NOVELSPA_TOKEN;
  if (!token) return null;
  try {
    const r = await fetch('https://ad.anystories.app/api/v1/novelflowmiddlegroundmanage/book/search', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-OS': 'web', 'X-AppName': 'web-admin', 'X-AppIdentifier': 'web', 'X-AppVersion': '1.0.0,1',
        'Origin': 'https://admin.novelspa.app', 'Referer': 'https://admin.novelspa.app/'
      },
      body: JSON.stringify({ keyword: bookTitle, page: 1, pageSize: 5 })
    });
    const d = await r.json();
    if (d.code === 200 && d.data && d.data.list && d.data.list.length > 0) {
      return d.data.list[0].id;
    }
  } catch {}
  return null;
}

async function createLinkCode(bookId, campaignId) {
  const token = process.env.NOVELSPA_TOKEN;
  if (!token) return null;
  try {
    const keyword = `nf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const r = await fetch('https://ad.anystories.app/api/v1/novelflowmiddlegroundmanage/savebookpromotionkeywords', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-OS': 'web', 'X-AppName': 'web-admin', 'X-AppIdentifier': 'web', 'X-AppVersion': '1.0.0,1',
        'Origin': 'https://admin.novelspa.app', 'Referer': 'https://admin.novelspa.app/'
      },
      body: JSON.stringify({ bookId, campaignId, keyword })
    });
    const d = await r.json();
    if (d.code === 200 && d.data) return { linkId: keyword, campaignId };
  } catch {}
  return null;
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'POST, OPTIONS' });
  if (handlePreflight(req, res)) return;

  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { retryAll, code, key } = req.body || {};
  const CAMPAIGNS = ['69f42260362028a0ac10b770', '69f94be3e71c030eb9032000'];

  try {
    if (!KV_URL() || !KV_TOKEN()) return res.status(500).json({ error: 'KV not configured' });
    const subsResp = await fetch(`${KV_URL()}/hgetall/nf_subs`, {
      headers: { Authorization: `Bearer ${KV_TOKEN()}` }
    });
    const subsData = await subsResp.json();
    const pending = [];

    if (Array.isArray(subsData.result)) {
      for (let i = 0; i < subsData.result.length; i += 2) {
        const k = subsData.result[i];
        const v = subsData.result[i + 1];
        try {
          const entry = JSON.parse(v);
          entry._key = k;
          if (entry.status === 'pending' || entry.status === 'completed_no_link') {
            if (retryAll || k === key || k === code) {
              pending.push({ key: k, entry });
            }
          }
        } catch {}
      }
    }

    let processed = 0, success = 0, failed = 0;
    for (const { key: k, entry } of pending) {
      processed++;
      try {
        let bookId = entry.bookId;
        if (!bookId || bookId.length < 20) {
          bookId = await getBookId(entry.title || entry.bookTitle);
        }
        if (!bookId) { failed++; continue; }

        const campaignId = CAMPAIGNS[Math.floor(Math.random() * CAMPAIGNS.length)];
        const linkResult = await createLinkCode(bookId, campaignId);
        if (!linkResult) { failed++; continue; }

        entry.status = 'completed';
        entry.linkId = linkResult.linkId;
        entry.campaignId = campaignId;
        entry.retriedAt = new Date().toISOString();

        await fetch(`${KV_URL()}/hset/nf_subs/${k}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${KV_TOKEN()}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(JSON.stringify(entry))
        });
        success++;
      } catch {
        failed++;
      }
    }

    return res.json({ processed, success, failed });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
