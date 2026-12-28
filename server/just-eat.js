// Just Eat orders, straight onto the till and the kitchen display, through Just Eat's JET Connect API
// (https://uk.api.just-eat.io/docs/jetconnect). Just Eat posts each accepted order to /api/just-eat/webhook/order and
// cancellations to /api/just-eat/webhook/cancel. Any answer but a 2xx and Just Eat puts the order on its own tablet
// for staff to key in, so nothing is lost if the till is down.
//
// fromJetConnect() turns their order into the plain shape below.
// takeJustEatOrder() is given an order in the plain shape below and puts it on the till: matched to our menu so each
// item goes to the right kitchen screen, at the prices the customer paid on Just Eat, never refused. Just Eat has
// already promised the customer their food, so anything we don't recognise still goes to the kitchen by name.
//
// { id, ref, type: 'delivery'|'collection', customer_name, customer_phone, address, notes, due_at (ISO), asap,
//   paid (Just Eat has the money), discount_pence, delivery_fee_pence, test,
//   items: [{ name, plu, quantity, unit_price_pence (without its options), notes, options: [{ name, plu, price_pence, quantity }] }] }
import { createHmac, timingSafeEqual } from 'node:crypto';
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
    scheduled_for: due, asap: !!je.asap,
    // station 'none': on the bill, but nothing for the kitchen to make or tick
    lines: [...je.items.map((it) => readLine(items, it)), ...(pence(je.delivery_fee_pence)
      ? [{ item: { id: null, name: 'Delivery', station: 'none', vat_rate_bp: 2000, takeaway_vat_rate_bp: 2000 }, qty: 1, mods: [], notes: null, unit: pence(je.delivery_fee_pence) }] : [])],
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

// ---------- JET Connect ----------

const unmasked = (v) => (/^\**$/.test(String(v ?? '').trim()) ? '' : clip(v, 120)); // they star out what we may not see
const unix = (v) => (Number(v) > 0 ? new Date(Number(v) * 1000).toISOString() : null);

// Options can have their own options (a meal's drink, then its size): the kitchen reads them as one list
const flatOptions = (list) => (list || []).flatMap((o) => [
  { name: o.notes ? `${o.name} (${clip(o.notes, 60)})` : o.name, plu: o.plu, price_pence: o.price, quantity: o.quantity }, ...flatOptions(o.children)]);

/** Their items as ours, with the same thing listed twice made into one line of 2. */
function readItems(list) {
  const out = new Map();
  for (const it of list) {
    const line = { name: it.name, plu: it.plu, unit_price_pence: it.price, notes: it.notes || '', options: flatOptions(it.children) };
    const key = JSON.stringify(line);
    const seen = out.get(key);
    if (seen) seen.quantity += count(it.quantity); else out.set(key, { ...line, quantity: count(it.quantity) });
  }
  return [...out.values()];
}

/** A JET Connect "Receive Order" body in the plain shape takeJustEatOrder() reads. */
export function fromJetConnect(b) {
  const collection = b.type === 'collection-by-customer';
  const ours = b.type === 'delivery-by-merchant'; // we take it round ourselves, so we need the address
  const who = (collection ? b.collector : b.delivery) || {};
  const promos = Array.isArray(b.promotions) ? b.promotions : [];
  const adjustments = b.payment?.adjustments || [];
  const sum = (l, f) => l.reduce((t, x) => t + (Number(f(x)) || 0), 0);
  const phone = unmasked(who.phone_number);
  const street = unmasked(who.line_one) || [who.street_number, who.street].map(unmasked).filter(Boolean).join(' ');
  const code = unmasked(who.phone_masking_code);
  return {
    id: b.id, ref: b.third_party_order_reference || b.extras?.justEatOrderReference,
    type: collection ? 'collection' : 'delivery',
    customer_name: [who.first_name, who.last_name].map(unmasked).filter(Boolean).join(' '),
    customer_phone: collection || ours ? phone : '',
    address: ours ? [who.company_name, street, who.line_two, who.city, who.postcode].map(unmasked).filter(Boolean).join(', ') : '',
    notes: [b.kitchen_notes, collection && b.collection_notes, ours && b.delivery_notes, (collection || ours) && phone && code && `Phone code ${code}`]
      .map((n) => clip(n, 200)).filter(Boolean).join('. '),
    due_at: unix(collection || !ours ? b.collect_at : b.deliver_at), asap: b.extras?.asap === 'true',
    // Cash goes to whoever hands the food over: us, unless Just Eat's own driver takes it
    paid: !(/cash/i.test(b.payment_method || '') && (collection || ours)),
    // Their own driver's delivery fee never comes to us
    delivery_fee_pence: ours ? sum(adjustments.filter((a) => /delivery/i.test(a.name)), (a) => a.price?.inc_tax) : 0,
    discount_pence: promos.length ? sum(promos, (p) => p.discount_value) : -sum(adjustments, (a) => Math.min(0, a.price?.inc_tax || 0)),
    // Free and discounted items are listed under their promotion and nowhere else
    items: readItems([...(b.items || []), ...promos.flatMap((p) => p.items || [])]),
  };
}

const CANCELLED = { custCancelledChangedMind: 'customer changed their mind', custCancelledDeliveryTooLong: 'customer said it took too long',
  custCancelledMadeMistake: 'customer made a mistake', custCancelledOther: 'customer cancelled', restCancelledOutOfStock: 'out of stock',
  restCancelledTooBusy: 'too busy', restCancelledDriversUnavailable: 'no drivers', doubleOrder: 'ordered twice', deletedTestOrder: 'test order' };

const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
/** Is this really Just Eat? Every check we've set up (the key, the signature) has to pass. */
function checkSender(req, { key, secret }) {
  if (key && !same(String(req.get('authorization') || '').replace(/^Bearer /i, ''), key)) return false;
  if (secret) {
    const signature = /(?:^|[\s,])signature=([^,\s]+)/.exec(req.get('x-jet-connect-hash') || '')?.[1] ?? '';
    if (!same(signature, createHmac('sha256', secret).update(req.rawBody || '').digest('base64'))) return false;
  }
  return true;
}

export function mountJustEat(app, db, { broadcast = () => {}, key = process.env.JUST_EAT_KEY, secret = process.env.JUST_EAT_SECRET } = {}) {
  /** Take an order and tell every screen, once. */
  function receive(je) {
    const before = stockSignature(db);
    const r = takeJustEatOrder(db, je);
    if (r.created) broadcast('order.created', r.order);
    if (stockSignature(db) !== before) broadcast('menu.updated', getMenu(db));
    return r;
  }

  // Off until at least one of the two is set, so nobody but Just Eat can send the kitchen an order
  app.use('/api/just-eat/webhook', (req, res, next) => {
    if (!key && !secret) return res.status(503).json({ errorMessage: 'Just Eat is not set up on this till' });
    if (!checkSender(req, { key, secret })) return res.status(401).json({ errorMessage: 'Unauthorized' });
    next();
  });
  app.post('/api/just-eat/webhook/order', (req, res) => {
    try {
      const { order } = receive(fromJetConnect(req.body || {}));
      res.json({ OrderId: String(order.id) });
    } catch (err) {
      console.error('Just Eat order', req.body?.id, err);
      res.status(err.status || 500).json({ errorMessage: err.status ? err.message : 'The till could not take the order' });
    }
  });
  app.post('/api/just-eat/webhook/cancel', (req, res) => {
    const { orderID, reason } = req.body || {};
    const before = stockSignature(db);
    const r = cancelJustEatOrder(db, orderID, CANCELLED[reason?.code] || '');
    if (!r) console.error('Just Eat cancelled an order the till never had', orderID);
    if (r?.changed) broadcast('order.updated', r.order);
    if (stockSignature(db) !== before) broadcast('menu.updated', getMenu(db));
    res.json(req.body); // they ask for the same body back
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
}
