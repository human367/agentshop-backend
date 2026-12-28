const { toOnlineRetailSeries, observations } = require('./live-data');

// Differences up to this many percentage points count as "in line".
const IN_LINE_POINTS = 2;

// Category name -> COICOP code used by Destatis (table 61111BM003)
const CATEGORIES = {
  'food': 'CC13-011',
  'clothing': 'CC13-031',
  'footwear': 'CC13-032',
  'furniture': 'CC13-051',
  'home-textiles': 'CC13-052',
  'household-appliances': 'CC13-053',
  'tools-garden': 'CC13-055',
  'phones': 'CC13-082',
  'consumer-electronics': 'CC13-091',
  'garden-pets-leisure': 'CC13-093',
  'books-stationery': 'CC13-095',
  'personal-care': 'CC13-121',
};

class InputError extends Error {}
class NoDataError extends Error {}

function parseInput({ month, change_pct, category }) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new InputError('month is required in the form YYYY-MM.');
  }
  const change = typeof change_pct === 'string' && change_pct.trim() !== '' ? Number(change_pct) : NaN;
  if (!Number.isFinite(change) || change < -100 || change > 10000) {
    throw new InputError('change_pct is required: your revenue change against the same month of the previous year in percent, e.g. -5.');
  }
  if (category !== undefined && !Object.hasOwn(CATEGORIES, category)) {
    throw new InputError(`Unknown category. Allowed: ${Object.keys(CATEGORIES).join(', ')}.`);
  }
  return { month, change, category };
}

const round = n => Math.round(n * 10) / 10 + 0; // + 0 turns -0 into 0
const signed = n => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;

// Percent change against the same month of the previous year.
function yearOnYear(values, month, label) {
  const previous = `${Number(month.slice(0, 4)) - 1}${month.slice(4)}`;
  const find = period => values.find(o => o.period === period && Number.isFinite(o.value))?.value;
  const now = find(month);
  const before = find(previous);
  if (now === undefined || !before) {
    const latest = values.filter(o => Number.isFinite(o.value)).at(-1)?.period;
    throw new NoDataError(`No ${label} data for ${month}.${latest ? ` Latest available month: ${latest}.` : ''}`);
  }
  return round((now / before - 1) * 100);
}

function compare(input, retailJson, pricesJson) {
  const { month, change, category } = input;
  const retail = toOnlineRetailSeries(retailJson);
  const values = type => retail.find(s => s.price_type === type)?.observations ?? [];

  const market = yearOnYear(values('nominal'), month, 'online retail');
  const marketReal = yearOnYear(values('real'), month, 'online retail');
  const difference = round(change - market);
  const verdict = Math.abs(difference) <= IN_LINE_POINTS ? 'in_line' : difference > 0 ? 'above_market' : 'below_market';

  let categoryPrices = null;
  if (category) {
    const code = CATEGORIES[category];
    const series = (pricesJson?.series?.docs ?? []).find(s => Object.values(s.dimensions ?? {}).includes(code));
    categoryPrices = {
      category,
      coicop_code: code,
      change_pct: yearOnYear(series ? observations(series) : [], month, `${category} price`),
    };
  }

  const position = {
    in_line: 'in line with the market',
    above_market: `${Math.abs(difference).toFixed(1)} percentage points above the market`,
    below_market: `${Math.abs(difference).toFixed(1)} percentage points below the market`,
  }[verdict];

  return {
    month,
    compared_with: 'same month of the previous year',
    your_change_pct: change,
    market_change_pct: market,
    market_change_price_adjusted_pct: marketReal,
    difference_points: difference,
    verdict,
    category_prices: categoryPrices,
    summary: `Your revenue changed by ${signed(change)}, German online and mail-order retail by ${signed(market)}: ${position}.`
      + (categoryPrices ? ` Consumer prices for ${category} changed by ${signed(categoryPrices.change_pct)}.` : ''),
    notes: [
      `Differences of up to ${IN_LINE_POINTS} percentage points count as in line. This threshold is our own choice.`,
      'The market figure covers all online and mail-order retail in Germany, not one product category.',
      'Recent months can still be revised by Destatis.',
    ],
    source: 'Statistisches Bundesamt (Destatis), tables 45212 and 61111, via DBnomics; own calculation. Licence: dl-de/by-2-0.',
  };
}

module.exports = { CATEGORIES, InputError, NoDataError, parseInput, compare };
