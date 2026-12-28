// Just Eat orders, straight onto the till and the kitchen display.
//
// takeJustEatOrder() is given an order in the plain shape below and puts it on the till: matched to our menu so each
// item goes to the right kitchen screen, at the prices the customer paid on Just Eat, never refused. Just Eat has
// already promised the customer their food, so anything we don't recognise still goes to the kitchen by name.
//
// { id, ref, type: 'delivery'|'collection', customer_name, customer_phone, address, notes, due_at (ISO, pre-orders only),
//   paid (Just Eat has the money), discount_pence, test,
//   items: [{ name, plu, quantity, unit_price_pence (without its options), notes, options: [{ name, plu, price_pence, quantity }] }] }
import { getMenu, getOrder, createExternalOrder, voidOrder, OrderError, stockSignature } from './db.js';

const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const plain = (v) => String(v ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const pence = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);
const count = (v) => Math.max(1, Math.round(Number(v)) || 1);

/** Our menu item for one of theirs: by the code we gave Just Eat ('item-12'), else by name. */
function findItem(items, { plu, name }) {
  const id = /^item-(\d+)$/.exec(String(plu ?? ''))?.[1];
  const named = items.filter((i) => plain(i.name) === plain(name));
  return items.find((i) => i.id === Number(id)) || (named.length === 1 ? named[0] : null);
}

function readLine(items, it) {
  const item = findItem(items, it);
  const mods = [];
  for (const o of it.options || []) {
    const name = clip(o.name, 80);
    if (!name) continue;
    const id = Number(/^option-(\d+)$/.exec(String(o.plu ?? ''))?.[1]);
    const ours = (item?.modifier_groups || []).flatMap((g) => g.modifiers.map((m) => ({ ...m, group_name: g.name })));
    const hit = ours.find((m) => m.id === id) || ours.find((m) => plain(m.name) === plain(name));
    for (let n = Math.min(count(o.quantity), 20); n > 0; n--) mods.push({ id: hit?.id ?? null, group_name: hit?.group_name ?? 'Just Eat', name, price_pence: pence(o.price_pence) });
  }
  const name = clip(it.name, 80) || item?.name || 'Unnamed item';
  return {
    // Not on our menu: to the kitchen under the name Just Eat uses, standard rated until someone says otherwise
    item: item ?? { id: null, name, station: 'kitchen', vat_rate_bp: 2000, takeaway_vat_rate_bp: 2000 },
    qty: count(it.quantity), mods, notes: clip(it.notes, 200) || null,
    unit: pence(it.unit_price_pence) + mods.reduce((t, m) => t + m.price_pence, 0),
  };
}

const findOrder = (db, id) => {
  const row = db.prepare("SELECT id FROM orders WHERE source = 'just_eat' AND external_id = ?").get(String(id));
  return row ? getOrder(db, row.id) : null;
};

/** Puts a Just Eat order on the till. The same order sent again changes nothing. Returns { order, created }. */
export function takeJustEatOrder(db, je, now = new Date()) {
  const id = clip(je?.id, 100);
  if (!id) throw new OrderError('Just Eat order has no id');
  if (!Array.isArray(je.items) || !je.items.length) throw new OrderError('Just Eat order has no items');
  const seen = findOrder(db, id);
  if (seen) return { order: seen, created: false };
  const items = getMenu(db).categories.flatMap((c) => c.items);
  const due = je.due_at && Number.isFinite(Date.parse(je.due_at)) ? new Date(je.due_at).toISOString() : null;
  const order = createExternalOrder(db, {
    source: 'just_eat', external_id: id, external_ref: clip(je.ref, 40) || id.slice(-8),
    order_type: je.type === 'collection' ? 'collection' : 'delivery',
    customer_name: clip(je.customer_name, 40) || 'Just Eat', customer_phone: clip(je.customer_phone, 40) || null,
    delivery_address: clip(je.address, 200) || null,
    notes: [je.test && 'TEST ORDER, don’t make it', clip(je.notes, 300)].filter(Boolean).join('. ') || null,
    payment_method: je.test ? 'comp' : je.paid === false ? 'unpaid' : 'just_eat',
    discount_pence: pence(je.discount_pence), discount_reason: je.test ? 'Just Eat test order' : 'Just Eat offer',
    scheduled_for: due, lines: je.items.map((it) => readLine(items, it)),
  }, now);
  return { order, created: true };
}

/** Just Eat cancelled it: the kitchen gets the red STOP. Returns the order, or null if we never had it. */
export function cancelJustEatOrder(db, id, reason, now = new Date()) {
  const order = findOrder(db, id);
  if (!order) return null;
  if (order.status === 'cancelled') return { order, changed: false };
  return { order: voidOrder(db, order.id, { reason: clip(reason, 60) ? `Just Eat: ${clip(reason, 60)}` : 'Cancelled on Just Eat' }, now), changed: true };
}

export function mountJustEat(app, db, { broadcast = () => {} } = {}) {
  /** Take an order and tell every screen, once. */
  function receive(je) {
    const before = stockSignature(db);
    const r = takeJustEatOrder(db, je);
    if (r.created) broadcast('order.created', r.order);
    if (stockSignature(db) !== before) broadcast('menu.updated', getMenu(db));
    return r;
  }

  // Admin → Just Eat on the till
  app.get('/api/just-eat', (_req, res) => {
    const last = db.prepare("SELECT number, external_ref, created_at FROM orders WHERE source = 'just_eat' AND payment_method != 'comp' ORDER BY id DESC LIMIT 1").get();
    res.json({ last_order: last ?? null });
  });
  // A pretend order, to see one arrive. It's free, so it never counts in the takings.
  app.post('/api/just-eat/test', (_req, res) => {
    const all = getMenu(db).categories.flatMap((c) => c.items).filter((i) => i.price_pence > 0);
    const food = all.find((i) => /sandwich/i.test(i.name)) || all[0];
    const drink = all.find((i) => /^(coke|tea)$/i.test(i.name));
    const line = (i) => i && ({ name: i.name, plu: `item-${i.id}`, quantity: 1, unit_price_pence: i.price_pence,
      options: i.modifier_groups.filter((g) => g.min_select).map((g) => g.modifiers.find((m) => m.is_default) || g.modifiers[0]).filter(Boolean)
        .map((m) => ({ name: m.name, plu: `option-${m.id}`, price_pence: m.price_pence })) });
    if (!food) throw new OrderError('There is nothing on the menu to order');
    const n = Date.now();
    res.status(201).json(receive({ id: `test-${n}`, ref: `TEST${String(n).slice(-4)}`, type: 'delivery', customer_name: 'Test', test: true, items: [line(food), line(drink)].filter(Boolean) }).order);
  });
  return { receive };
}
