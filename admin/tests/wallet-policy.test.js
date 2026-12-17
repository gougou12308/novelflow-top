const assert = require('node:assert/strict');
const test = require('node:test');

const { computeWallet } = require('../api/_lib/wallet-policy');

test('admin wallet matches the Dashboard 80 percent and reward classification policy', () => {
  const userData = {
    bonus_balance: 105,
    balance_migrations: {
      commission_80_v1: { status: 'applied', historical_gross_income: 100 },
    },
    withdrawals: [{ amount: 20, status: 'approved' }, { amount: 10, status: 'pending' }],
  };
  const wallet = computeWallet(userData, 130, {
    gross: 130, credited: 124, post_cutoff_credited: 24, complete: true,
  });
  assert.equal(wallet.promotion_income_total, 24);
  assert.equal(wallet.reward_income_total, 5);
  assert.equal(wallet.legacy_earnings_carryover, 100);
  assert.equal(wallet.withdrawable_balance, 99);
  assert.equal(wallet.reconciliation_required, false);
});

test('admin wallet preserves display but blocks settlement when daily data is incomplete', () => {
  const wallet = computeWallet({ bonus_balance: 10 }, 40, null);
  assert.equal(wallet.promotion_income_total, 40);
  assert.equal(wallet.withdrawable_balance, 50);
  assert.equal(wallet.reconciliation_required, true);
  assert.deepEqual(wallet.reconciliation_reasons, ['income_daily_detail_incomplete']);
});

test('admin wallet blocks approval when pending and paid withdrawals exceed verified earnings', () => {
  const wallet = computeWallet({ withdrawals: [{ amount: 5, status: 'pending' }] }, 0, {
    gross: 0, credited: 0, post_cutoff_credited: 0, complete: true,
  });
  assert.equal(wallet.reconciliation_required, true);
  assert.deepEqual(wallet.reconciliation_reasons, ['withdrawal_commitments_exceed_total_earned']);
});
