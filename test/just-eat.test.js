import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu, updateSettings, setItemSoldOut, setItemStock, amendOrder, planRefund, dayReport, releaseDueOrders, recordPayment } from '../server/db.js';
import { kdsOrders, initKds } from '../server/kds.js';
import { receiptHtml } from '../server/receipt.js';
import { createApp } from '../server/app.js';
import { takeJustEatOrder, cancelJustEatOrder } from '../server/just-eat.js';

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
