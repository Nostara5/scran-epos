import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { openDb, importMenu, getMenu } from '../server/db.js';
import { createApp } from '../server/app.js';
import { pictureFor } from '../server/pictures.js';
import { setStaff, setStaffPictures, teamWithSettings } from '../server/kds.js';

const fresh = () => { const db = openDb(':memory:'); importMenu(db, JSON.parse(readFileSync('data/menu.seed.json', 'utf8'))); return db; };

test('every item on the starting menu has a picture', () => {
  const missing = getMenu(fresh()).categories.flatMap((c) => c.items).filter((i) => !i.picture).map((i) => i.name);
  assert.deepEqual(missing, []);
});

test('pictures match by name, and an unknown item has none rather than the wrong one', () => {
  assert.match(pictureFor('  BACON & sausage  sandwich '), /^items\/bacon-sausage-sandwich\.webp\?v=[0-9a-f]{8}$/);
  assert.equal(pictureFor('Rasher of Bacon'), pictureFor('1 Rasher of Bacon'));
  assert.ok(pictureFor('Slice of Fried Bread'));
  assert.equal(pictureFor('Dr Pepper'), null);
  assert.equal(pictureFor(''), null);
});

test('each person switches pictures off for themselves only, and it survives editing the team', async () => {
  const db = fresh(); const events = [];
  const server = createServer(createApp(db, (t, d) => events.push([t, d]))).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = (id, body) => fetch(`${base}/api/kds/staff/${id}/pictures`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const off = (list) => list.filter((p) => !p.pictures).map((p) => p.id);
  try {
    assert.deepEqual(off(await (await fetch(`${base}/api/kds/staff`)).json()), [], 'on for everyone to start with');
    assert.deepEqual(off(await (await put('eden', { on: false })).json()), ['eden']);
    assert.deepEqual(off(events.find(([t]) => t === 'kds.staff')[1]), ['eden'], 'the other tills are told');
    setStaff(db, teamWithSettings(db).map((p) => ({ ...p, colour: '#123456' })));
    assert.deepEqual(off(teamWithSettings(db)), ['eden']);
    setStaffPictures(db, 'eden', true);
    assert.deepEqual(off(teamWithSettings(db)), []);
    assert.equal((await put('nobody', { on: false })).status, 400);
    assert.equal((await put('eden', {})).status, 400);
    const res = await fetch(`${base}/${pictureFor('Tea')}`);
    assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), 'image/webp');
    assert.match(res.headers.get('cache-control'), /immutable/);
  } finally { server.close(); }
});
