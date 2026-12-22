import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getDeliveryCertificationLabels,
  hasPhysicalCertification,
  requiresPhysicalDelivery,
} from '../src/domain/order-states.mjs';

test('hasPhysicalCertification / requiresPhysicalDelivery respects NZ vs PB feature flags', () => {
  const nzOnlyOrder = {
    items: [{ title: 'Паспорт', notarization: true, bureau_stamp: false }],
  };
  const pbOnlyOrder = {
    items: [{ title: 'Свідоцтво', notarization: false, bureau_stamp: true }],
  };
  const bothOrder = {
    items: [
      { title: 'Паспорт', notarization: true, bureau_stamp: false },
      { title: 'Диплом', notarization: false, bureau_stamp: true },
    ],
  };
  const digitalOnlyOrder = {
    items: [{ title: 'Резерв+', notarization: false, bureau_stamp: false }],
  };

  // Default: NZ enabled, PB disabled
  assert.equal(hasPhysicalCertification(nzOnlyOrder), true);
  assert.equal(requiresPhysicalDelivery(nzOnlyOrder), true);
  assert.equal(hasPhysicalCertification(pbOnlyOrder), false);
  assert.equal(hasPhysicalCertification(bothOrder), true);
  assert.equal(hasPhysicalCertification(digitalOnlyOrder), false);

  assert.deepEqual(getDeliveryCertificationLabels(nzOnlyOrder), ['НЗ']);
  assert.deepEqual(getDeliveryCertificationLabels(pbOnlyOrder), []);
  assert.deepEqual(getDeliveryCertificationLabels(bothOrder), ['НЗ']);

  // Enable PB flag dynamically
  const withPbOpts = { includeNotarization: true, includeBureauStamp: true };
  assert.equal(hasPhysicalCertification(pbOnlyOrder, withPbOpts), true);
  assert.deepEqual(getDeliveryCertificationLabels(pbOnlyOrder, withPbOpts), ['ПБ']);
  assert.deepEqual(getDeliveryCertificationLabels(bothOrder, withPbOpts), ['НЗ', 'ПБ']);
});
