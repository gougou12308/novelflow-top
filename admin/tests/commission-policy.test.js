const assert = require('node:assert/strict');
const test = require('node:test');

const {
  COMMISSION_MIGRATION_ID,
  buildIncomeProfile,
  computeWalletBalances,
} = require('../api/_lib/commission-policy');

const source = {
  users: {
    promoter: {
      name: 'Promoter',
      subscription_revenue_dn: 130,
      subscription_revenue_dn_daily: {
        '2026-08-08': 100,
        '2026-08-10': 10,
        '2026-08-11': 20,
      },
    },
    _unmapped: {
      name: '_unmapped',
      subscription_revenue_dn: 9999,
      subscription_revenue_dn_daily: { '2026-08-08': 9999 },
    },
  },
};

test('system statistics buckets never resolve to user income', () => {
  const profile = buildIncomeProfile(source, '_unmapped');
  assert.equal(profile.found, false);
  assert.equal(profile.grossTotal, 0);
});

test('punctuation variants resolve to the same promoter income record', () => {
  const profile = buildIncomeProfile({ users: { promo_user: source.users.promoter } }, 'promo.user');
  assert.equal(profile.found, true);
  assert.equal(profile.sourceKey, 'promo_user');
});

test('unmigrated wallets keep income before the Aug 21 cut-off at 100 percent', () => {
  const profile = buildIncomeProfile(source, 'promoter');
  const balances = computeWalletBalances({
    bonus_balance: 5,
    withdrawals: [{ amount: 20, status: 'approved' }, { amount: 10, status: 'pending' }],
  }, profile, -2);

  assert.equal(balances.commission_mode, 'commission_80_v1_daily');
  assert.equal(balances.commission_effective_date, '2026-08-21');
  assert.equal(balances.historical_gross_income, 130);
  assert.equal(balances.post_cutoff_gross_income, 0);
  assert.equal(balances.commission_income, 130);
  assert.equal(balances.total_earned, 133);
  assert.equal(balances.available_balance, 103);
});

test('complete post-cutoff-only income uses 80 percent without a migration marker', () => {
  const profile = buildIncomeProfile({
    users: {
      new_promoter: {
        subscription_revenue_dn: 30,
        subscription_revenue_dn_daily: { '2026-08-21': 10, '2026-08-22': 20 },
      },
    },
  }, 'new_promoter');
  const balances = computeWalletBalances({}, profile);

  assert.equal(balances.commission_mode, 'commission_80_v1_daily');
  assert.equal(balances.commission_income, 24);
  assert.equal(balances.available_balance, 24);
});

test('incomplete daily data keeps the displayed total but requires reconciliation', () => {
  const profile = buildIncomeProfile({
    users: {
      uncertain_promoter: {
        subscription_revenue_dn: 40,
        subscription_revenue_dn_daily: { '2026-08-11': 20 },
      },
    },
  }, 'uncertain_promoter');
  const balances = computeWalletBalances({}, profile);

  assert.equal(balances.commission_mode, 'commission_80_v1_reconciliation_required');
  assert.equal(balances.commission_income, 40);
  assert.equal(balances.reconciliation_required, true);
  assert.ok(balances.reconciliation_reasons.includes('income_daily_total_mismatch'));
});

test('migrated wallets count only post-cutoff income at 80 percent', () => {
  const profile = buildIncomeProfile(source, 'promoter');
  const balances = computeWalletBalances({
    bonus_balance: 105,
    balance_migrations: {
      [COMMISSION_MIGRATION_ID]: {
        status: 'applied',
        effective_date: '2026-08-10',
        commission_rate: 0.8,
        historical_gross_income: 100,
      },
    },
    withdrawals: [{ amount: 20, status: 'APPROVED' }, { amount: 10, status: 'Pending' }],
  }, profile, -2);

  assert.equal(balances.commission_mode, COMMISSION_MIGRATION_ID);
  assert.equal(balances.post_cutoff_gross_income, 30);
  assert.equal(balances.commission_income, 24);
  assert.equal(balances.total_earned, 127);
  assert.equal(balances.available_balance, 97);
});

test('migrated wallets include verified historical income backfilled after migration', () => {
  const profile = buildIncomeProfile({
    users: {
      promoter: {
        subscription_revenue_dn: 132,
        subscription_revenue_dn_daily: {
          '2026-08-08': 102,
          '2026-08-10': 10,
          '2026-08-11': 20,
        },
      },
    },
  }, 'promoter');
  const balances = computeWalletBalances({
    bonus_balance: 100,
    balance_migrations: {
      [COMMISSION_MIGRATION_ID]: {
        status: 'applied', effective_date: '2026-08-10', commission_rate: 0.8,
        historical_gross_income: 100,
      },
    },
    withdrawals: [{ amount: 20, status: 'approved' }],
  }, profile);

  assert.equal(balances.legacy_earnings_carryover, 102);
  assert.equal(balances.historical_earnings_delta, 2);
  assert.equal(balances.reward_income_total, 0);
  assert.equal(balances.total_earned, 126);
  assert.equal(balances.available_balance, 106);
  assert.equal(balances.reconciliation_required, false);
});
