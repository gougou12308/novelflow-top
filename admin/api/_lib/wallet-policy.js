const EFFECTIVE_DATE = '2026-08-10';
const RATE = 0.8;
const MIGRATION_ID = 'commission_80_v1';

function money(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function migration(userData) {
  const marker = userData && userData.balance_migrations && userData.balance_migrations[MIGRATION_ID];
  return marker && marker.status === 'applied' ? marker : null;
}

function splitRewards(userData) {
  const stored = money(userData && userData.bonus_balance);
  const marker = migration(userData);
  const historical = Number(marker && marker.historical_gross_income);
  const carryover = Number.isFinite(historical) ? money(Math.max(0, historical)) : 0;
  return {
    bonus_balance: stored,
    legacy_earnings_carryover: carryover,
    reward_income_total: money(Math.max(0, stored - carryover)),
    classification_invalid: carryover > stored,
  };
}

function withdrawalTotals(userData) {
  const totals = { approved: 0, pending: 0, rejected: 0, invalid: 0 };
  for (const withdrawal of Array.isArray(userData && userData.withdrawals) ? userData.withdrawals : []) {
    const amount = Number(withdrawal && withdrawal.amount);
    const status = String(withdrawal && withdrawal.status || 'pending').toLowerCase();
    if (!Number.isFinite(amount) || amount < 0 || !Object.prototype.hasOwnProperty.call(totals, status)) {
      totals.invalid += 1;
      continue;
    }
    totals[status] += amount;
  }
  for (const key of ['approved', 'pending', 'rejected']) totals[key] = money(totals[key]);
  return totals;
}

function policyIncome(grossIncome, policySource, userData) {
  const gross = money(grossIncome);
  const marker = migration(userData);
  const sourceGross = policySource && Number.isFinite(Number(policySource.gross_source))
    ? Number(policySource.gross_source)
    : policySource && policySource.gross;
  const completeSource = Boolean(policySource && policySource.complete && Number.isFinite(Number(sourceGross)) && money(sourceGross) === gross);
  if (completeSource) {
    const credited = marker
      ? money(policySource.post_cutoff_credited)
      : money(policySource.credited);
    return { credited, complete: true, reasons: [] };
  }
  if (marker && Number.isFinite(Number(marker.historical_gross_income))) {
    const postCutoffGross = money(Math.max(0, gross - Number(marker.historical_gross_income)));
    return { credited: money(postCutoffGross * RATE), complete: false, reasons: ['income_daily_detail_incomplete'] };
  }
  return { credited: gross, complete: false, reasons: gross > 0 ? ['income_daily_detail_incomplete'] : [] };
}

function computeWallet(userData, grossIncome, policySource, adjustment = 0) {
  const rewards = splitRewards(userData);
  const income = policyIncome(grossIncome, policySource, userData);
  const withdrawals = withdrawalTotals(userData);
  const reasons = [
    ...income.reasons,
    ...(rewards.classification_invalid ? ['legacy_carryover_exceeds_stored_bonus'] : []),
    ...(withdrawals.invalid ? ['invalid_withdrawal_record'] : []),
  ];
  const adjustedIncome = money(income.credited + Number(adjustment || 0));
  const total = money(rewards.bonus_balance + adjustedIncome);
  if (money(withdrawals.approved + withdrawals.pending) > total) {
    reasons.push('withdrawal_commitments_exceed_total_earned');
  }
  const available = money(Math.max(0, total - withdrawals.approved - withdrawals.pending));
  return {
    bonus_balance: rewards.bonus_balance,
    legacy_earnings_carryover: rewards.legacy_earnings_carryover,
    reward_income_total: rewards.reward_income_total,
    gross_dn_income: money(grossIncome),
    promotion_income_total: adjustedIncome,
    commission_rate: RATE,
    commission_effective_date: EFFECTIVE_DATE,
    total_earned: total,
    withdrawn_total: withdrawals.approved,
    approved_total: withdrawals.approved,
    pending_withdrawal_total: withdrawals.pending,
    pending_total: withdrawals.pending,
    frozen_total: withdrawals.pending,
    rejected_total: withdrawals.rejected,
    withdrawable_balance: available,
    available_balance: available,
    pending_settlement: withdrawals.pending,
    reconciliation_required: reasons.length > 0,
    reconciliation_reasons: Array.from(new Set(reasons)),
  };
}

module.exports = { EFFECTIVE_DATE, RATE, computeWallet, money, policyIncome, splitRewards, withdrawalTotals };
