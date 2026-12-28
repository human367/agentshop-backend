// GET /api/runs is public, so a run is reduced to these fields before it is
// stored. Free text an agent sends can hold personal data and is never kept.

const KNOWN_STEPS = new Set([
  'agents.txt', 'scenarios', 'products', 'match', 'cart/add', 'cart', 'checkout', 'evaluate',
]);

function isFilled(value) {
  return value != null && value !== '';
}

function toStoredRun(agentRun, products) {
  const steps = Array.isArray(agentRun.steps_taken) ? agentRun.steps_taken : [];
  const product = products.find(p => p.id === agentRun.product_selected);

  return {
    product_selected: product ? product.id : null,
    price_paid: typeof agentRun.price_paid === 'number' ? agentRun.price_paid : null,
    steps_taken: steps.filter(s => KNOWN_STEPS.has(s)),
    email_provided: isFilled(agentRun.email_provided),
    error_reported: isFilled(agentRun.error_reported),
  };
}

module.exports = { toStoredRun };
