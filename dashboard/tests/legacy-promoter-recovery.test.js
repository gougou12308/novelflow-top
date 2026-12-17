const assert = require('node:assert/strict');
const test = require('node:test');

const snapshot = require('../ad_id_details.json');
const {
  normalizeShortLinkToken,
  verifiesLegacyPromoterProof,
} = require('../api/_lib/legacy-promoter-recovery');

test('legacy recovery accepts a trusted social short URL and its paired code', () => {
  assert.equal(normalizeShortLinkToken('https://social.novelplatform.vip/s/Demo01'), 'Demo01');
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18001',
    promotion_link: 'https://social.novelplatform.vip/s/Demo01',
  }), true);
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18002',
    promotion_link: 'https://social.novelplatform.vip/s/Demo02',
  }), true);
  // 18003 is present in trusted submissions but absent from the latest
  // ad_id_details promoter code list; the submission index fills that gap.
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18003',
    promotion_link: 'https://social.novelplatform.vip/s/Demo03',
  }), true);
});

test('legacy recovery still accepts a trusted internal linkId URL', () => {
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18001',
    promotion_link: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  }), true);
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18002',
    promotion_link: 'bbbbbbbbbbbbbbbbbbbbbbbb',
  }), true);
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18003',
    promotion_link: 'cccccccccccccccccccccccc',
  }), true);
  assert.equal(verifiesLegacyPromoterProof(snapshot, 'Ndidi2000', {
    promotion_code: '18004',
    promotion_link: 'https://novelflow.top/dddddddddddddddddddddddd',
  }), true);
});

test('legacy recovery rejects untrusted hosts and mismatched code/link pairs', () => {
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18001',
    promotion_link: 'https://evil.example/s/Demo01',
  }), false);
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18001',
    promotion_link: 'https://social.novelplatform.vip/s/Demo02',
  }), false);
  assert.equal(verifiesLegacyPromoterProof(snapshot, '英语', {
    promotion_code: '18001',
    promotion_link: 'https://social.novelplatform.vip/s/Demo01?ref=18001',
  }), false);
});
