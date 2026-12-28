import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { openDb, importMenu, getMenu, updateSettings, setItemSoldOut, setItemStock, amendOrder, planRefund, dayReport, releaseDueOrders, recordPayment } from '../server/db.js';
import { kdsOrders, initKds } from '../server/kds.js';
import { receiptHtml } from '../server/receipt.js';
import { createApp } from '../server/app.js';
import { takeJustEatOrder, cancelJustEatOrder, fromJetConnect } from '../server/just-eat.js';

const seed = JSON.parse(readFileSync(new URL('../data/menu.seed.json', import.meta.url)));
function fresh() { const db = openDb(':memory:'); importMenu(db, seed); initKds(db); return db; }
const find = (db, name) => getMenu(db).categories.flatMap((c) => c.items).find((i) => i.name === name);
const NOW = new Date('2026-12-30T11:00:00Z');
const je = (extra = {}) => ({ id: 'abc-123', ref: '58213907', type: 'delivery', customer_name: 'Tom', paid: true,
  items: [
    { name: 'Bacon and Sausage Sandwich', quantity: 2, unit_price_pence: 700, notes: 'No sauce', options: [{ name: 'Regular Breadcake', price_pence: 0 }, { name: 'Hash Brown', price_pence: 120, quantity: 2 }] },
    { name: 'Coke', quantity: 1, unit_price_pence: 180 },
    { name: 'Just Eat Meal Deal', quantity: 1, unit_price_pence: 950 }], ...extra });

test('a Just Eat order goes on the kitchen screen, matched to our menu at their prices', () => {
  const db = fresh();
  const { order, created } = takeJustEatOrder(db, je(), NOW);
  assert.equal(created, true);
  const [o] = kdsOrders(db);
  assert.equal(o.id, order.id);
  assert.deepEqual([o.source, o.external_ref, o.status, o.order_type, o.customer_name], ['just_eat', '58213907', 'new', 'delivery', 'Tom']);
  assert.deepEqual(o.lines.map((l) => l.category), ['Hot Sandwiches', 'Cold Drinks', null]);
  assert.equal(o.lines[0].notes, 'No sauce');
  assert.deepEqual(o.lines[0].modifiers.map((m) => m.name), ['Regular Breadcake', 'Hash Brown', 'Hash Brown']);
  assert.equal(o.lines[2].name, 'Just Eat Meal Deal');
  assert.equal(o.total_pence, 2 * (700 + 240) + 180 + 950);
  assert.equal(o.payment_method, 'just_eat');
  assert.equal(o.remaining_pence, 0);
});

test('the same order sent twice is taken once', () => {
  const db = fresh();
  const a = takeJustEatOrder(db, je(), NOW), b = takeJustEatOrder(db, je(), NOW);
  assert.equal(b.created, false);
  assert.equal(a.order.id, b.order.id);
  assert.equal(kdsOrders(db).length, 1);
});

test('sold out items, stock and deliveries being off never stop a Just Eat order', () => {
  const db = fresh();
  updateSettings(db, { deliveries_enabled: false });
  setItemSoldOut(db, find(db, 'Bacon & Sausage Sandwich').id, true);
  setItemStock(db, find(db, 'Coke').id, { mode: 'count', count: 1 });
  takeJustEatOrder(db, je(), NOW);
  assert.equal(kdsOrders(db).length, 1);
  assert.equal(find(db, 'Coke').sold_out, true);
});

test('money: in the sales as Just Eat, never as cash or card, and not the till’s to refund or change', () => {
  const db = fresh();
  const { order } = takeJustEatOrder(db, je({ discount_pence: 300 }), NOW);
  assert.equal(order.total_pence, 2710);
  const r = dayReport(db, '2026-12-30');
  assert.deepEqual(r.takings_pence, { just_eat: 2710 });
  assert.equal(r.net_pence, 2710);
  assert.equal(order.refundable_pence, 0);
  assert.throws(() => planRefund(db, order.id, { reason: 'Cold' }), /Refund it in Just Eat/);
  assert.throws(() => amendOrder(db, order.id, { remove: [order.lines[0].id] }), /changed in Just Eat/);
  assert.match(receiptHtml(order, {}), /Just Eat<\/td>/);
});

test('cash on delivery shows as not paid and can be taken on the till', () => {
  const db = fresh();
  const { order } = takeJustEatOrder(db, je({ paid: false }), NOW);
  assert.equal(order.payment_method, 'unpaid');
  assert.equal(order.remaining_pence, order.total_pence);
  assert.equal(recordPayment(db, order.id, { method: 'cash' }, NOW).order.remaining_pence, 0);
});

test('cancelled on Just Eat: off the kitchen screen, with nothing for the till to pay back', () => {
  const db = fresh();
  takeJustEatOrder(db, je(), NOW);
  const { order, changed } = cancelJustEatOrder(db, 'abc-123', 'customer changed their mind', NOW);
  assert.equal(changed, true);
  assert.equal(order.status, 'cancelled');
  assert.equal(order.void_reason, 'Just Eat: customer changed their mind');
  assert.equal(order.refund_due_pence, 0);
  assert.equal(kdsOrders(db).length, 0);
  assert.deepEqual(dayReport(db, '2026-12-30').voids.refunded_pence, {});
  assert.equal(cancelJustEatOrder(db, 'abc-123', '', NOW).changed, false);
  assert.equal(cancelJustEatOrder(db, 'never-seen', '', NOW), null);
});

test('a pre-order waits until 30 minutes before it is due', () => {
  const db = fresh();
  const { order } = takeJustEatOrder(db, je({ due_at: '2026-12-30T13:00:00Z' }), NOW);
  assert.equal(order.status, 'scheduled');
  assert.equal(kdsOrders(db).length, 0);
  assert.equal(releaseDueOrders(db, new Date('2026-12-30T12:30:00Z')).length, 1);
  assert.equal(kdsOrders(db).length, 1);
});

test('Admin’s test order reaches every screen and is free', async () => {
  const db = fresh(); const sent = [];
  const server = createApp(db, (type, data) => sent.push([type, data])).listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/just-eat/test`, { method: 'POST' });
    const o = await res.json();
    assert.equal(res.status, 201);
    assert.equal(o.total_pence, 0);
    assert.match(o.notes, /TEST ORDER/);
    assert.deepEqual(sent.map(([t]) => t), ['order.created']);
    assert.equal(kdsOrders(db)[0].source, 'just_eat');
  } finally { server.close(); }
});

// ---------- JET Connect: Just Eat's own examples, from its published API description ----------

const examples = JSON.parse(readFileSync(new URL('./fixtures/jet-connect-orders.json', import.meta.url)));
const sign = (body, secret) => `HMAC-SHA256 t=1673428038618,signature=${createHmac('sha256', secret).update(body).digest('base64')}`;

async function withTill(options, fn) {
  const db = fresh(); const sent = [];
  const server = createApp(db, (type, data) => sent.push([type, data]), undefined, { justEat: options }).listen(0);
  const post = async (path, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/just-eat/webhook/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } });
    return { status: r.status, body: await r.json() };
  };
  try { await fn({ db, sent, post }); } finally { server.close(); }
}

test('Just Eat’s driver collects: promotion item included, no masked details, their discount', () => {
  const o = fromJetConnect(examples['Delivery by partner']);
  assert.deepEqual([o.id, o.ref, o.type, o.paid, o.asap], ['38bbeb45-f520-4438-a44f-0fcdbb29e166', '22721763', 'delivery', true, true]);
  assert.deepEqual([o.customer_name, o.customer_phone, o.address], ['', '', '']);
  assert.deepEqual(o.items.map((i) => i.name), ['Cheeseburger', 'Crispy Chicken Twist']);
  const db = fresh();
  const { order } = takeJustEatOrder(db, o, new Date(1606780145000));
  assert.equal(order.customer_name, 'Just Eat');
  assert.equal(order.total_pence, 1700 + 100); // the promotion's item is free
  assert.equal(order.status, 'new');
});

test('we deliver it: address, phone, and cash to collect including the delivery fee', () => {
  const db = fresh();
  const { order } = takeJustEatOrder(db, fromJetConnect(examples['Delivery by restaurant']), new Date(1606780145000));
  assert.equal(order.delivery_address, '1234 Spicy Street, Winnipeg, R3B 0P4');
  assert.equal(order.customer_phone, '555-113-0000');
  assert.match(order.notes, /blue house/);
  assert.equal(order.payment_method, 'unpaid');
  assert.equal(order.remaining_pence, 500 + 240);
  // The fee is on the bill but isn't something to cook
  assert.deepEqual(kdsOrders(db)[0].lines.map((l) => [l.name, l.done]), [['Cheesy Pasta', false], ['Delivery', true]]);
});

test('customer collects: name, phone and code, and the time they are coming', () => {
  const db = fresh();
  const { order } = takeJustEatOrder(db, fromJetConnect(examples['Pick-up']), new Date(1606780145000));
  assert.deepEqual([order.order_type, order.customer_name, order.payment_method], ['collection', 'John Doe', 'just_eat']);
  assert.match(order.notes, /extra cheese to the pizza.*Phone code 1234567890/);
  assert.equal(order.scheduled_for, new Date(1606780980000).toISOString());
  assert.equal(order.status, 'new'); // 14 minutes away
});

test('an as-soon-as-possible order goes straight to the kitchen even if delivery is an hour off', () => {
  const b = { ...examples['Delivery by restaurant'], deliver_at: '1606783745', extras: { asap: 'true' } };
  assert.equal(takeJustEatOrder(fresh(), fromJetConnect(b), new Date(1606780145000)).order.status, 'new');
  assert.equal(takeJustEatOrder(fresh(), fromJetConnect({ ...b, extras: {} }), new Date(1606780145000)).order.status, 'scheduled');
});

test('the same item listed twice is one line of 2', () => {
  const b = examples['Pick-up'];
  assert.deepEqual(fromJetConnect({ ...b, items: [b.items[0], b.items[0]] }).items.map((i) => i.quantity), [2]);
});

test('webhook: order in, answered with our id, cancelled later', async () => {
  await withTill({ key: 'k1', secret: 's1' }, async ({ db, sent, post }) => {
    const b = examples['Pick-up'];
    const auth = (x) => ({ authorization: 'k1', 'x-jet-connect-hash': sign(JSON.stringify(x), 's1') });
    const r = await post('order', b, auth(b));
    assert.equal(r.status, 200);
    assert.equal(r.body.OrderId, String(kdsOrders(db)[0]?.id ?? db.prepare('SELECT id FROM orders').get().id));
    assert.equal((await post('order', b, auth(b))).body.OrderId, r.body.OrderId); // a retry
    assert.deepEqual(sent.map(([t]) => t), ['order.created']);
    const c = { orderID: b.id, reason: { code: 'custCancelledMadeMistake' }, happenedAt: '2022-08-15T10:12:56.371917Z' };
    const x = await post('cancel', c, auth(c));
    assert.deepEqual([x.status, x.body], [200, c]);
    assert.equal(sent.at(-1)[1].void_reason, 'Just Eat: customer made a mistake');
    const never = { ...c, orderID: 'nope' };
    assert.equal((await post('cancel', never, auth(never))).status, 200);
    const bad = { id: 'x' };
    assert.equal((await post('order', bad, auth(bad))).status, 400); // Just Eat's tablet takes over
  });
});

test('webhook: closed to everyone but Just Eat', async () => {
  const b = examples['Pick-up'], good = sign(JSON.stringify(b), 's1');
  await withTill({ key: '', secret: '' }, async ({ post }) => assert.equal((await post('order', b)).status, 503));
  await withTill({ key: 'k1', secret: 's1' }, async ({ db, post }) => {
    for (const h of [{}, { authorization: 'k1' }, { 'x-jet-connect-hash': good }, { authorization: 'k2', 'x-jet-connect-hash': good }, { authorization: 'k1', 'x-jet-connect-hash': sign('other', 's1') }]) {
      assert.equal((await post('order', b, h)).status, 401);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  });
  // Just Eat's own worked example of the signature
  assert.match(sign('example', 'key'), /signature=FGwot7AqiDIthEv6TippJm35DaRpRac5NSLd\/wSp9go=$/);
});
