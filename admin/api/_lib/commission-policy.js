// Shared byte-for-byte policy; compatibility for callers of the old profile API.
const shared = require('./dashboard-shared/commission-policy');
module.exports = { ...shared, buildIncomeProfile(data, username) {
  return data?.incomeLedger ? data.incomeLedger.profileFor(username) : shared.buildIncomeProfile(data, username);
} };
