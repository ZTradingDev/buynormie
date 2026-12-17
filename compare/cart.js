// Home page: the 6-pack and 12-pack buttons put that pack in your box and keep you where you are.
// order.js fills the box (localStorage "normie-box") and fires "normie:pack-added"; this shows it:
// the bag flies into the header cart, the badge pops, and a note offers "view cart".
// The header cart opens the cart page (cart/), which reads the same two keys.
// The box holds one pack at a time, so another pick replaces it.
const $ = (s, el = document) => el.querySelector(s);
const NAMES = { matcha: 'matcha', acai: 'açaí', coffee: 'tiramisu coffee' };
const PRICES = { 6: '$17.99', 12: '$34.99' };
const SIZES = { 6: 6, 12: 12 };
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.reducedMotion === 'true';
const read = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

const cart = $('[data-cart]');
const count = $('[data-cart-count]');
const live = $('[data-cart-live]');

const CART_URL = new URL('../cart/', import.meta.url).href;
// What the last 6/12-pack button put in, while the box still holds exactly that.
function current() {
  const pick = read('normie-cart-pick'), box = read('normie-box');
  if (!pick || !box || String(box.pack) !== String(pick.pack)) return null;
  return (box.mix?.[pick.flavor] | 0) === SIZES[pick.pack] ? pick : null;
}
// The cart holds one box once something was added, until it is removed on the cart page.
const inCart = () => Boolean(read('normie-cart-pick') && read('normie-box'));
function paint() {
  if (!cart) return;
  const n = inCart() ? 1 : 0;
  count.textContent = String(n);
  cart.classList.toggle('has-items', Boolean(n));
  cart.setAttribute('aria-label', n ? 'Your cart, 1 item. Open your cart' : 'Your cart is empty. Open your cart');
}
paint();
addEventListener('storage', paint);

let toastTimer = 0;
function toast(lead, sub) {
  let t = $('.cmp-toast');
  if (!t) {
    t = document.createElement('div'); t.className = 'cmp-toast';
    t.innerHTML = `<p><b></b> <span></span></p><a href="${CART_URL}" data-track="cta_view_cart_home">view cart →</a>`;
    document.body.appendChild(t);
  }
  $('b', t).textContent = lead; $('span', t).textContent = sub;
  t.classList.remove('is-out'); void t.offsetWidth; t.classList.add('is-in');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove('is-in'); t.classList.add('is-out'); }, 4200);
}

function fly(from, done) {
  const src = from.closest('.cmp-card')?.querySelector('.cmp-media img');
  const rectOf = cart && cart.getBoundingClientRect();
  if (!src || !rectOf?.width || reduced()) { done(); return; }
  const a = src.getBoundingClientRect(), b = rectOf;
  if (!a.width) { done(); return; }
  const img = new Image(); img.src = src.currentSrc || src.src; img.alt = ''; img.className = 'cmp-fly';
  const w = Math.min(a.width, 160), h = w * (a.height / a.width);
  const x0 = a.left + a.width / 2 - w / 2, y0 = a.top + a.height / 2 - h / 2;
  Object.assign(img.style, { left: `${x0}px`, top: `${y0}px`, width: `${w}px`, height: `${h}px` });
  document.body.appendChild(img);
  const dx = b.left + b.width / 2 - (x0 + w / 2), dy = b.top + b.height / 2 - (y0 + h / 2);
  const end = Math.max(0.08, 26 / h);
  img.animate([
    { transform: 'translate(0,0) scale(.92) rotate(0deg)', opacity: 0, borderRadius: '18px' },
    { transform: 'translate(0,-14px) scale(1) rotate(-3deg)', opacity: 1, offset: 0.14 },
    { transform: `translate(${dx * 0.55}px, ${dy * 0.55 - 70}px) scale(.55) rotate(-10deg)`, opacity: 1, offset: 0.6 },
    { transform: `translate(${dx}px, ${dy}px) scale(${end}) rotate(-16deg)`, opacity: 0.35, borderRadius: '50%' },
  ], { duration: 900, easing: 'cubic-bezier(.45,.05,.25,1)', fill: 'forwards' }).finished.then(() => { img.remove(); done(); }, () => { img.remove(); done(); });
}

document.addEventListener('normie:pack-added', e => {
  const { pack, flavor, button } = e.detail || {};
  if (!SIZES[pack] || !NAMES[flavor]) return;
  const before = current(), had = inCart();
  const same = before && String(before.pack) === String(pack) && before.flavor === flavor;
  const pick = { pack: String(pack), flavor };
  write('normie-cart-pick', { ...pick, at: Date.now() });

  if (button) { button.classList.add('is-added'); setTimeout(() => button.classList.remove('is-added'), 1400); }
  fly(button || document.body, () => {
    paint();
    if (cart && !reduced()) { cart.classList.remove('is-bump'); void cart.offsetWidth; cart.classList.add('is-bump'); }
  });
  const name = `${pack}-pack of ${NAMES[flavor]}`;
  const lead = same ? `Your ${name} is already in your cart.` : had ? `${name[0].toUpperCase()}${name.slice(1)} is now in your cart, in place of your last pick.` : `${name[0].toUpperCase()}${name.slice(1)} added to your cart.`;
  toast(lead, `${PRICES[pack]} · reserve now, no payment until launch.`);
  if (live) live.textContent = `${lead} Your cart holds one box at a time.`;
});
