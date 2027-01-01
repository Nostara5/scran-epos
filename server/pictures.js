// Item pictures on the till's buttons. Each is a small see-through WebP in public/items, named after the item
// ("Bacon & Sausage Sandwich" → bacon-sausage-sandwich.webp). Items match by name, so renaming an item to something
// without a picture shows a plain button rather than the wrong food.
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PICTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'items');

// The menu's other names for something we already have a picture of
const ALIASES = { 'slice-of-fried-bread': 'fried-bread-2-slices' };

export const pictureSlug = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// The address carries a fingerprint of the file, so tills can keep a picture for good yet show a new one straight away
const files = new Map(readdirSync(PICTURES_DIR).filter((f) => f.endsWith('.webp')).map((f) =>
  [f.slice(0, -5), `items/${f}?v=${createHash('sha256').update(readFileSync(join(PICTURES_DIR, f))).digest('hex').slice(0, 8)}`]));

/** The picture's address for an item's name, or null when there isn't one. */
export function pictureFor(name) {
  const slug = pictureSlug(name);
  return files.get(slug) ?? files.get(`1-${slug}`) ?? files.get(ALIASES[slug]) ?? null;
}
