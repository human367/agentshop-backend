const test = require('node:test');
const assert = require('node:assert');
const { CATEGORIES, InputError, NoDataError, parseInput, compare } = require('../market-comparison');

const series = (dimensions, before, now) => ({ dimensions, period: ['2025-10', '2026-10'], value: [before, now] });
const retail = { series: { docs: [
  series({ WERTE4: 'NOMINAL', WZ08E5: 'WZ08-4791' }, 100, 110),
  series({ WERTE4: 'REAL', WZ08E5: 'WZ08-4791' }, 100, 108),
] } };
const prices = { series: { docs: [series({ CC13A3: CATEGORIES.clothing }, 100, 101.5)] } };
const run = query => compare(parseInput({ month: '2026-10', ...query }), retail, prices);

test('compares with the market and the category price', () => {
  const result = run({ change_pct: '-5', category: 'clothing' });
  assert.strictEqual(result.market_change_pct, 10);
  assert.strictEqual(result.market_change_price_adjusted_pct, 8);
  assert.strictEqual(result.difference_points, -15);
  assert.strictEqual(result.verdict, 'below_market');
  assert.strictEqual(result.category_prices.change_pct, 1.5);
});

test('verdict changes just outside two points', () => {
  assert.deepStrictEqual(['7.9', '8', '12', '12.1'].map(change_pct => run({ change_pct }).verdict),
    ['below_market', 'in_line', 'in_line', 'above_market']);
  assert.strictEqual(run({ change_pct: '10' }).category_prices, null);
});

test('refuses bad input', () => {
  for (const query of [{}, { change_pct: '' }, { change_pct: 'abc' }, { change_pct: ['1', '2'] },
    { change_pct: '1', month: '2026-13' }, { change_pct: '1', category: 'constructor' }]) {
    assert.throws(() => run(query), InputError);
  }
});

test('names the latest month when data is missing', () => {
  assert.throws(() => run({ change_pct: '1', month: '2026-11' }), err => err instanceof NoDataError && /2026-10/.test(err.message));
});
