/**
 * admin-withdrawals.js — Admin withdrawal management
 * GET  /api/admin-withdrawals?status=pending|approved|rejected|all
 * POST /api/admin-withdrawals  { action: 'approve'|'reject'|'update'|'manual_approve', username, request_id?, amount?, note?, idempotency_key? }
 *
 * Shares Upstash Redis with novelflow-dashboard (same KV_REST_API_URL/TOKEN).
 * Uses raw fetch (no @upstash/redis dep, matches other admin endpoints).
 */
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const { setCORSHeaders, handlePreflight } = require('./_lib/cors');
const { requireAdminAuth } = require('./_lib/auth');
const { getDashboardData, resolveCanon } = require('./_lib/stats-data');
const { ledgerRedis } = require('./_lib/unified-income');
const { acquireWalletDataLock } = require('./_lib/dashboard-shared/wallet-identity');
const { acquireUserDataLock, commitUserDataUnderLock, releaseUserDataLock } = require('./_lib/dashboard-shared/user-data-lock');
const { scanJsonValues } = require('./_lib/kv-rest');
const { computeWalletBalances } = require('./_lib/commission-policy');
const { loadMemberWalletContext } = require('./_lib/member-wallet-key');
const { isSystemStatsBucket } = require('./_lib/promoter-access');


function upstreamError(message) {
  const error = new Error(message);
  error.code = 'KV_UPSTREAM';
  return error;
}


function canonUser(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.length > 50) return null;
  // Allow CJK, Latin letters, digits, underscore, dot, hyphen, @, space
  if (!/^[\u4e00-\u9fff\u3400-\u4dbfa-zA-Z0-9_.@\- ]{1,50}$/.test(s)) return null;
  return s.toLowerCase();
}

async function kvGet(key) {
  const r = await fetch(`${KV_URL}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${KV_TOKEN}` },
  });
  if (!r.ok) throw upstreamError(`Redis GET failed with HTTP ${r.status}`);
  const j = await r.json().catch(() => null);
  if (!j || !Object.prototype.hasOwnProperty.call(j, 'result')) {
    throw upstreamError('Redis GET returned an invalid response');
  }
  if (j.result === null) return null;
  try { return typeof j.result === 'string' ? JSON.parse(j.result) : j.result; }
  catch { throw upstreamError('Redis GET returned invalid JSON'); }
}

/**
 * The wallet record and income profile exactly as the member's own page builds
 * them. Reading the raw spelling here used to disagree with the member view and
 * blocked payouts that the recovered income actually funds.
 */
async function getMemberWalletContext(username) {
  const dashboardData = await getDashboardData();
  if (!dashboardData || !dashboardData.users) {
    const error = new Error('Promotion income source unavailable');
    error.code = 'INCOME_SOURCE_UNAVAILABLE';
    throw error;
  }
  return loadMemberWalletContext(KV_URL, KV_TOKEN, dashboardData, username);
}

function validIdempotencyKey(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{12,120}$/.test(value);
}

async function kvScanAll(match) {
  return scanJsonValues(KV_URL, KV_TOKEN, match);
}

module.exports = async (req, res) => {
  setCORSHeaders(req, res, { methods: 'GET,POST,OPTIONS' });
  if (handlePreflight(req, res)) return;

  const payload = requireAdminAuth(req);
  if (!payload) return res.status(401).json({ error: 'Unauthorized' });
  const adminUser = payload.user || 'admin';

  if (!KV_URL || !KV_TOKEN) return res.status(500).json({ error: 'KV not configured' });

  try {
    // ---------- LIST ----------
    if (req.method === 'GET') {
      const wantStatus = String(req.query.status || 'pending').toLowerCase();
      if (!['pending', 'approved', 'rejected', 'all'].includes(wantStatus)) {
        return res.status(400).json({ error: 'Invalid status; use pending|approved|rejected|all' });
      }

      const all = [];
      const byStatus = { pending: 0, approved: 0, rejected: 0 };
      const byAmt = { pending: 0, approved: 0, rejected: 0 };
      const seen = new Set();

      const entries = await kvScanAll('nf_user_data:*');
      for (const { key, data: ud } of entries) {
        const uname = key.replace(/^nf_user_data:/, '');
        if (isSystemStatsBucket(uname)) continue;
        if (!Array.isArray(ud.withdrawals)) continue;
        for (const w of ud.withdrawals) {
          if (!w || !w.id) continue;
          if (seen.has(w.id)) continue;
          seen.add(w.id);
          const st = (w.status || 'pending').toLowerCase();
          byStatus[st] = (byStatus[st] || 0) + 1;
          const amt = Number(w.amount) || 0;
          byAmt[st] = (byAmt[st] || 0) + amt;
          if (wantStatus !== 'all' && st !== wantStatus) continue;
          all.push({ username: uname, ...w });
        }
      }

      all.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

      return res.status(200).json({
        success: true,
        filter: wantStatus,
        total: all.length,
        withdrawals: all,
        summary: {
          pending_count: byStatus.pending || 0,
          pending_amount: Number((byAmt.pending || 0).toFixed(2)),
          approved_count: byStatus.approved || 0,
          approved_amount: Number((byAmt.approved || 0).toFixed(2)),
          rejected_count: byStatus.rejected || 0,
          rejected_amount: Number((byAmt.rejected || 0).toFixed(2)),
        },
      });
    }

    // ---------- APPROVE / REJECT ----------
    if (req.method === 'POST') {
      const { action, username: rawUser, request_id, note, idempotency_key: idempotencyKey } = req.body || {};
    if (!['approve', 'reject', 'update', 'manual_approve'].includes(action)) {
      return res.status(400).json({ error: 'action must be approve, reject, update or manual_approve' });
      }
      const targetUser = canonUser(rawUser);
      if (!targetUser || (action !== 'manual_approve' && !request_id)) {
        return res.status(400).json({ error: action === 'manual_approve' ? 'username required' : 'username and request_id required' });
      }
      if (isSystemStatsBucket(targetUser)) {
        return res.status(400).json({ error: 'System statistics buckets do not have wallets' });
      }

      if (action === 'manual_approve' && !validIdempotencyKey(idempotencyKey)) {
        return res.status(400).json({ error: 'idempotency_key must be 12-120 URL-safe characters' });
      }

      const redis = ledgerRedis(KV_URL, KV_TOKEN);
      const locked = await acquireWalletDataLock(redis, targetUser);
      if (!locked.lock) return res.status(409).json({ error: 'Another wallet update is in progress', code: 'WALLET_BUSY' });
      let sourceLock = null;
      const dryRun = Boolean(req.body && (req.body.dry_run === true || req.body.dry_run === '1' || req.body.dry_run === 1));
      try {
        const context = await getMemberWalletContext(targetUser);
        const redisKey = context.ledgerKey;
        if (redisKey !== `nf_user_data:${locked.identity.storageUsername}`) {
          return res.status(409).json({ error: 'Wallet identity changed', code: 'WALLET_IDENTITY_CONFLICT' });
        }
        if (action !== 'reject' && context.reviewReasons.length) {
          return res.status(409).json({ error: 'Wallet ownership requires review before settlement',
            code: 'INCOME_RECONCILIATION_REQUIRED', reconciliation_reasons: context.reviewReasons });
        }
        if (context.incomeProfile?.found) {
          sourceLock = await acquireUserDataLock(redis, `income-source-owner:${context.incomeProfile.sourceKey}`);
          if (!sourceLock) return res.status(409).json({ error: 'Income source is being updated', code: 'INCOME_SOURCE_BUSY' });
        }
        const commit = data => commitUserDataUnderLock(redis, redisKey, data, [locked.lock, sourceLock]);
        const userData = context.userData;
        const incomeProfile = context.incomeProfile;
        if (userData.withdrawals !== undefined && !Array.isArray(userData.withdrawals)) throw upstreamError('Invalid withdrawals record');
        if (!userData.withdrawals) userData.withdrawals = [];

        if (action === 'manual_approve') {
          const amount = Number(req.body && req.body.amount);
          if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
            return res.status(400).json({ error: 'amount must be a positive number' });
          }
          const normalizedAmount = Number(amount.toFixed(2));
          const duplicate = userData.withdrawals.find(w => w && w.source === 'manual_payout' && w.idempotency_key === idempotencyKey);
          if (duplicate) {
            return res.status(200).json({ success: true, idempotent: true, message: 'Manual payout already recorded', request: duplicate });
          }

          const adjustment = await kvGet(`nf_admin_income_adjustment:${context.sourceKey || targetUser}`);
          const balances = computeWalletBalances(userData, incomeProfile, adjustment?.amount ?? 0);
          if (dryRun) {
            return res.status(200).json({ success: true, dry_run: true, action: 'manual_approve', wallet_key: redisKey, balances });
          }
          if (balances.reconciliation_required) {
            return res.status(409).json({
              error: 'Wallet requires reconciliation before a payout can be recorded',
              code: 'INCOME_RECONCILIATION_REQUIRED',
              reconciliation_reasons: balances.reconciliation_reasons,
            });
          }
          if (normalizedAmount > balances.available_balance + 0.001) {
            return res.status(400).json({
              error: `Insufficient balance. Available: $${balances.available_balance.toFixed(2)}`,
              available_balance: balances.available_balance,
            });
          }

          const now = new Date().toISOString();
          const withdrawal = {
            id: `wd_manual_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            amount: normalizedAmount,
            fee: 0,
            net_amount: normalizedAmount,
            payment_account: 'Manual payout',
            status: 'approved',
            source: 'manual_payout',
            idempotency_key: idempotencyKey,
            created_at: now,
            processed_at: now,
            processed_by: adminUser,
            admin_note: String(note || 'Manual payout recorded').slice(0, 500),
          };
          userData.withdrawals.push(withdrawal);
          await commit(userData);
          const updated = computeWalletBalances(userData, incomeProfile, adjustment?.amount ?? 0);
          return res.status(201).json({
            success: true,
            message: 'Manual payout recorded',
            request: withdrawal,
            balances: updated,
          });
        }

        const idx = userData.withdrawals.findIndex(w => w && w.id === request_id);
        if (idx < 0) return res.status(404).json({ error: 'Request not found' });
        const wd = userData.withdrawals[idx];
        if (action === 'update') {
          if (wd.source === 'manual_payout') return res.status(400).json({ error: 'Manual payout records cannot be edited' });
          if (wd.status !== 'approved') return res.status(400).json({ error: 'Only approved withdrawals can be edited' });
          const amount = Number(req.body && req.body.amount);
          if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
            return res.status(400).json({ error: 'amount must be a positive number' });
          }
          const normalizedAmount = Number(amount.toFixed(2));
          const previousAmount = Number(wd.amount);
          const adjustment = await kvGet(`nf_admin_income_adjustment:${context.sourceKey || targetUser}`);
          const balances = computeWalletBalances(userData, incomeProfile, adjustment?.amount ?? 0);
          if (dryRun) {
            return res.status(200).json({ success: true, dry_run: true, action: 'update', wallet_key: redisKey, balances });
          }
          if (balances.reconciliation_required) {
            return res.status(409).json({
              error: 'Wallet requires reconciliation before an approved withdrawal can be edited',
              code: 'INCOME_RECONCILIATION_REQUIRED',
              reconciliation_reasons: balances.reconciliation_reasons,
            });
          }
          // The existing approved amount is already reserved in the balance.
          // An edit can only consume that amount plus currently available funds.
          const maxEditableAmount = Number((balances.available_balance + previousAmount).toFixed(2));
          if (normalizedAmount > maxEditableAmount + 0.001) {
            return res.status(400).json({
              error: `Insufficient balance. Maximum editable amount: $${maxEditableAmount.toFixed(2)}`,
              available_balance: balances.available_balance,
              max_editable_amount: maxEditableAmount,
            });
          }
          wd.amount = normalizedAmount;
          wd.fee = Number((wd.amount * 0.05).toFixed(2));
          wd.net_amount = Number((wd.amount - wd.fee).toFixed(2));
          wd.updated_at = new Date().toISOString();
          wd.updated_by = adminUser;
          if (note !== undefined) wd.admin_note = String(note || '').slice(0, 500);
          await commit(userData);
          return res.status(200).json({ success: true, message: 'Withdrawal updated', request: wd });
        }
        if (wd.status !== 'pending') {
          return res.status(400).json({ error: `Already ${wd.status}`, current_status: wd.status });
        }

        if (action === 'approve') {
          const adjustment = await kvGet(`nf_admin_income_adjustment:${context.sourceKey || targetUser}`);
          const balances = computeWalletBalances(userData, incomeProfile, adjustment?.amount ?? 0);
          if (balances.reconciliation_required) {
            return res.status(409).json({
              error: 'Wallet requires reconciliation before approval',
              code: 'INCOME_RECONCILIATION_REQUIRED',
              reconciliation_reasons: balances.reconciliation_reasons,
              wallet_key: redisKey,
            });
          }
          if (dryRun) {
            return res.status(200).json({
              success: true,
              dry_run: true,
              action: 'approve',
              wallet_key: redisKey,
              request: wd,
              balances,
            });
          }
        }

        wd.status = action === 'approve' ? 'approved' : 'rejected';
        wd.processed_at = new Date().toISOString();
        wd.processed_by = adminUser;
        if (note) wd.admin_note = String(note).slice(0, 500);

        await commit(userData);

        return res.status(200).json({ success: true, message: `Withdrawal ${wd.status}`, request: wd });
      } finally {
        await releaseUserDataLock(redis, sourceLock);
        await releaseUserDataLock(redis, locked.lock);
      }
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[admin-withdrawals] error:', err);
    if (['WALLET_IDENTITY_CONFLICT', 'USER_DATA_LOCK_LOST'].includes(err?.code)) {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    if (err && err.code === 'KV_UPSTREAM') {
      return res.status(502).json({ error: 'Wallet storage is temporarily unavailable' });
    }
    if (err && err.code === 'INCOME_SOURCE_UNAVAILABLE') {
      return res.status(503).json({ error: 'Promotion income is temporarily unavailable' });
    }
    return res.status(500).json({ error: 'Internal error' });
  }
};
