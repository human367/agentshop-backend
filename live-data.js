// Turns a DBnomics answer for DESTATIS/45212BM002 (retail turnover) into the
// online and mail-order series. Destatis renames the code dimension and moves
// the base year now and then, so both are read from the answer.

const ONLINE_RETAIL = 'WZ08-4791';

function observations(series) {
  const values = series.value ?? [];
  return (series.period ?? []).map((period, i) => ({ period, value: values[i] ?? null }));
}

function toOnlineRetailSeries(json) {
  const docs = json?.series?.docs ?? [];
  const units = Object.values(json?.dataset?.attributes_values_labels?.unit ?? {});
  const unit = units.length === 1 ? units[0] : 'Index';

  return docs
    .filter(s => Object.values(s.dimensions ?? {}).includes(ONLINE_RETAIL))
    .map(s => ({
      series_code: s.series_code,
      series_name: s.series_name,
      price_type: s.dimensions.WERTE4 === 'NOMINAL' ? 'nominal' : 'real',
      wz08_code: ONLINE_RETAIL,
      unit,
      observations: observations(s),
    }));
}

module.exports = { observations, toOnlineRetailSeries };
