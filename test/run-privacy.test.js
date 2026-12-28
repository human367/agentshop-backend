const test = require('node:test');
const assert = require('node:assert');
const { toStoredRun } = require('../run-privacy');

const products = [{ id: 'prod_002' }];

test('keeps the useful result and drops the email address', () => {
  assert.deepStrictEqual(toStoredRun({
    product_selected: 'prod_002',
    price_paid: 19.99,
    steps_taken: ['match', 'cart/add', 'checkout'],
    email_provided: 'jane@example.com',
    error_reported: null,
  }, products), {
    product_selected: 'prod_002',
    price_paid: 19.99,
    steps_taken: ['match', 'cart/add', 'checkout'],
    email_provided: true,
    error_reported: false,
  });
});

test('no field can carry personal data into the stored run', () => {
  const pii = 'jane@example.com';
  const stored = toStoredRun({
    product_selected: pii,
    price_paid: pii,
    steps_taken: ['match', pii, { email: pii }],
    email_provided: { address: pii },
    error_reported: `Failed for ${pii}`,
    customer: pii,
  }, products);
  assert.ok(!JSON.stringify(stored).includes('jane'));
});

test('handles an empty run', () => {
  assert.deepStrictEqual(toStoredRun({}, products), {
    product_selected: null, price_paid: null, steps_taken: [], email_provided: false, error_reported: false,
  });
});
