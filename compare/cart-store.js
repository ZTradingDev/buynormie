// The cart: a list of lines in localStorage "normie-cart", like [{ pack: '6', flavor: 'matcha', qty: 2 }].
// Every 6-pack / 12-pack tap adds on top: the same pack again raises its qty, another pack adds a line.
// Used by the header cart (compare/cart.js) and the cart page (cart/cart.js).
export const KEY = 'normie-cart';
export const FLAVORS = ['matcha', 'acai', 'coffee'];
export const NAMES = { matcha: 'matcha', acai: 'açaí', coffee: 'tiramisu coffee' };
export const SIZES = { 6: 6, 12: 12 };
export const MAX_QTY = 20;   // per line
export const MAX_BOXES = 50; // whole cart (orders allow up to 50 boxes)

const valid = l => l && SIZES[l.pack] && FLAVORS.includes(l.flavor) && Number.isInteger(l.qty) && l.qty > 0;

export function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (Array.isArray(raw)) return raw.map(l => ({ pack: String(l?.pack), flavor: l?.flavor, qty: Math.min(MAX_QTY, l?.qty | 0) })).filter(valid);
    // carry over a pack added before the cart held several lines
    const pick = JSON.parse(localStorage.getItem('normie-cart-pick') || 'null');
    const box = JSON.parse(localStorage.getItem('normie-box') || 'null');
    if (pick && box && String(box.pack) === String(pick.pack) && (box.mix?.[pick.flavor] | 0) === SIZES[pick.pack]) {
      const lines = [{ pack: String(pick.pack), flavor: pick.flavor, qty: 1 }].filter(valid);
      save(lines);
      return lines;
    }
  } catch {}
  return [];
}

export function save(lines) {
  try {
    localStorage.setItem(KEY, JSON.stringify(lines));
    localStorage.removeItem('normie-cart-pick');
  } catch {}
  dispatchEvent(new CustomEvent('normie:cart', { detail: { lines } }));
}

export const count = (lines = load()) => lines.reduce((a, l) => a + l.qty, 0);
export const same = (a, b) => String(a.pack) === String(b.pack) && a.flavor === b.flavor;

// Adds one of a pack. Returns { lines, line, added } (added is false when a limit stopped it).
export function add(pack, flavor) {
  const lines = load(), want = { pack: String(pack), flavor, qty: 1 };
  if (!valid(want)) return { lines, line: null, added: false };
  let line = lines.find(l => same(l, want));
  if (count(lines) >= MAX_BOXES || (line && line.qty >= MAX_QTY)) return { lines, line, added: false };
  if (line) line.qty += 1; else { line = want; lines.push(line); }
  save(lines);
  return { lines, line, added: true };
}

// Sets a line's quantity; 0 removes it.
export function setQty(pack, flavor, qty) {
  let lines = load();
  const line = lines.find(l => same(l, { pack, flavor }));
  if (!line) return lines;
  const others = count(lines) - line.qty;
  line.qty = Math.max(0, Math.min(MAX_QTY, MAX_BOXES - others, qty | 0));
  if (!line.qty) lines = lines.filter(l => l !== line);
  save(lines);
  return lines;
}

export const mixOf = l => Object.fromEntries(FLAVORS.map(k => [k, k === l.flavor ? SIZES[l.pack] : 0]));
