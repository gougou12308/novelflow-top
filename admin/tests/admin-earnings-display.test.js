const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

test('admin dashboard leads with gross value, member income and rewards', () => {
  assert.match(html, /带来总价值（100%）/);
  assert.match(html, /用户收入（80% 结算）/);
  assert.match(html, /额外奖励/);
  assert.match(html, /合计应得 = 可提现 \+ 审核中 \+ 已提现/);
  assert.match(html, /d\.total_earned=Number\(r\.value\.total_earned\)/);
  assert.match(html, /d\.gross_value=Number\(/);
  assert.match(html, /d\.member_income=Number\(/);
});

test('admin dashboard marks manual historical payouts in the withdrawal list', () => {
  assert.match(html, /w\.source === 'manual_payout'/);
  assert.match(html, /历史结算登记/);
});
