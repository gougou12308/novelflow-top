module.exports = { ...require('./promoter-resolution'), getAdIdDetails: (...args) => require('../stats-data').getAdIdDetails(...args) };
