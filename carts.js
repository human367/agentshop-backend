const { randomUUID } = require('crypto');

const TTL_MS = 60 * 60 * 1000;
const MAX_CARTS = 5000;

// Carts live in memory. A client that sends no cart_id gets the shared cart,
// so that clients written before cart_id existed keep working.
function createCartStore({ now = Date.now, ttlMs = TTL_MS, maxCarts = MAX_CARTS } = {}) {
  const sharedCart = [];
  const carts = new Map(); // ordered by last use, oldest first

  function removeExpired() {
    for (const [id, entry] of carts) {
      if (now() - entry.usedAt <= ttlMs) break;
      carts.delete(id);
    }
  }

  function create() {
    removeExpired();
    if (carts.size >= maxCarts) carts.delete(carts.keys().next().value);
    const id = randomUUID();
    carts.set(id, { items: [], usedAt: now() });
    return id;
  }

  // Returns the cart's items, or null if the cart_id is unknown or expired.
  function get(id) {
    if (id === undefined || id === null) return sharedCart;
    removeExpired();
    const entry = carts.get(id);
    if (!entry) return null;
    entry.usedAt = now();
    carts.delete(id);
    carts.set(id, entry);
    return entry.items;
  }

  return { create, get };
}

module.exports = { createCartStore };
