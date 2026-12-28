const test = require('node:test');
const assert = require('node:assert');
const { toOnlineRetailSeries } = require('../live-data');

const answer = codeDimension => ({
  dataset: { attributes_values_labels: { unit: { '2021-100': 'Index 2021 = 100' } } },
  series: { docs: [
    { series_code: 'online', dimensions: { WERTE4: 'NOMINAL', [codeDimension]: 'WZ08-4791' }, period: ['2026-09', '2026-10'], value: [124.4, 134.1] },
    { series_code: 'online-real', dimensions: { WERTE4: 'REAL', [codeDimension]: 'WZ08-4791' }, period: [], value: [] },
    { series_code: 'books', dimensions: { WERTE4: 'NOMINAL', [codeDimension]: 'WZ08-4761' }, period: [], value: [] },
  ] },
});

test('keeps only online retail, whatever the code dimension is called', () => {
  for (const dimension of ['WZ08E5', 'WZ08E6']) {
    const series = toOnlineRetailSeries(answer(dimension));
    assert.deepStrictEqual(series.map(s => [s.series_code, s.price_type]), [['online', 'nominal'], ['online-real', 'real']]);
    assert.strictEqual(series[0].unit, 'Index 2021 = 100');
    assert.deepStrictEqual(series[0].observations.at(-1), { period: '2026-10', value: 134.1 });
  }
});

test('returns nothing for an answer without the expected data', () => {
  assert.deepStrictEqual(toOnlineRetailSeries({}), []);
});
