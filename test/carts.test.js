const test = require('node:test');
const assert = require('node:assert');
const { createCartStore } = require('../carts');
const app = require('../server');

test('a cart expires after an hour without use', () => {
  let time = 0;
  const store = createCartStore({ now: () => time, ttlMs: 100 });
  const id = store.create();
  time = 90;
  assert.ok(store.get(id));
  time = 180;
  assert.ok(store.get(id));
  time = 281;
  assert.strictEqual(store.get(id), null);
});

test('drops the least recently used cart when full', () => {
  const store = createCartStore({ maxCarts: 2 });
  const first = store.create();
  const second = store.create();
  store.get(first);
  store.create();
  assert.ok(store.get(first));
  assert.strictEqual(store.get(second), null);
});

test('carts over HTTP', async t => {
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (path, body) => {
    const res = await fetch(base + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  await t.test('two carts do not affect each other', async () => {
    const a = (await call('/cart', {})).body.cart_id;
    const b = (await call('/cart', {})).body.cart_id;
    await call('/cart/add', { cart_id: a, product_id: 'prod_002' });
    await call('/cart/add', { cart_id: b, product_id: 'prod_008' });

    const order = await call('/checkout', { cart_id: a, email: 'agent@example.com' });
    assert.deepStrictEqual(order.body.order.items.map(i => i.product_id), ['prod_002']);
    assert.strictEqual((await call(`/cart?cart_id=${a}`)).body.item_count, 0);
    assert.strictEqual((await call(`/cart?cart_id=${b}`)).body.item_count, 1);
  });

  await t.test('calls without a cart_id still work', async () => {
    await call('/cart/add', { product_id: 'prod_002' });
    const order = await call('/checkout', { email: 'agent@example.com' });
    assert.strictEqual(order.status, 200);
    assert.strictEqual(order.body.order.total, 19.99);
  });

  await t.test('an unknown cart_id is refused', async () => {
    for (const cart_id of ['nope', '', 5, { a: 1 }]) {
      assert.strictEqual((await call('/cart/add', { cart_id, product_id: 'prod_002' })).status, 404);
      assert.strictEqual((await call('/checkout', { cart_id, email: 'agent@example.com' })).status, 404);
    }
  });
});
