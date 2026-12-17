const assert = require('node:assert/strict');
const report = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const results = ['./../dashboard/api/_lib', './../admin/api/_lib/dashboard-shared'].map(dir => {
  const { buildIncomeLedger } = require(dir + '/income-ledger');
  const { computeWalletBalances } = require(dir + '/commission-policy');
  const profile = buildIncomeLedger(report).profileFor('demo');
  assert.equal(profile.assetIds.length, 2);
  const wallet = computeWalletBalances({bonus_balance: 0, withdrawals: [{amount: 3, status:'pending'}]}, profile);
  assert.equal(wallet.reconciliation_required, false);
  return [profile.grossTotal, wallet.commission_income, wallet.pending_total, wallet.available_balance];
});
assert.deepEqual(results[0], [10, 8, 3, 5]);
assert.deepEqual(results[1], results[0]);
const usd = n => '$' + n.toFixed(2);
const [gross, share, pending, available] = results[0].map(usd);
console.log('模拟数据 · 同一本书 · Link $8.00 + Code $2.00');
console.log(`归因收入 ${gross} → 推广者分成 ${share} → 提现审核中 ${pending} → 可用余额 ${available}`);
console.log('主站和管理后台计算结果一致。');
