// Home page: every 6-pack and 12-pack button adds that pack to the cart on top of what is there,
// and keeps you where you are: the bag flies into the header cart, the badge pops, and a note offers "view cart".
// The header cart opens the cart page (cart/), which reads the same cart (compare/cart-store.js).
import { add, count, load, NAMES, SIZES, MAX_QTY } from './cart-store.js?v=20261217a';
const $ = (s, el = document) => el.querySelector(s);
const PRICES = { 6: '$17.99', 12: '$34.99' };
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.reducedMotion === 'true';

const cart = $('[data-cart]');
const badge = $('[data-cart-count]');
const live = $('[data-cart-live]');

const CART_URL = new URL('../cart/', import.meta.url).href;
function paint() {
  if (!cart) return;
  const n = count();
  badge.textContent = n > 99 ? '99+' : String(n);
  cart.classList.toggle('has-items', n > 0);
  cart.setAttribute('aria-label', n ? `Your cart, ${n} ${n === 1 ? 'item' : 'items'}. Open your cart` : 'Your cart is empty. Open your cart');
}
paint();
addEventListener('storage', paint);
addEventListener('normie:cart', paint);
addEventListener('pageshow', paint);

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

function fly(from, flavor, done) {
  const src = from.closest('.cmp-card')?.querySelector('.cmp-media img');
  const b = cart && cart.getBoundingClientRect();
  if (!b?.width || reduced()) { done(); return; }
  // a button outside the pack cards (the story) flies its flavor's bag from the button itself
  const a = src ? src.getBoundingClientRect() : (() => { const r = from.getBoundingClientRect(); return { left: r.left + r.width / 2 - 60, top: r.top - 150, width: 120, height: 178 }; })();
  if (!a.width) { done(); return; }
  const img = new Image(); img.src = src ? (src.currentSrc || src.src) : new URL(`../assets/pouch-concept-${flavor}.webp`, import.meta.url).href; img.alt = ''; img.className = 'cmp-fly';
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

// Any 6-pack / 12-pack button on the page. Without JavaScript the link goes to the builder instead.
document.addEventListener('click', e => {
  const button = e.target.closest('[data-quick-pack]');
  if (!button || e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const pack = String(button.dataset.quickPack), flavor = button.dataset.quickFlavor;
  if (!SIZES[pack] || !NAMES[flavor]) return;
  e.preventDefault();
  const { line, added } = add(pack, flavor);
  const name = `${pack}-pack of ${NAMES[flavor]}`, n = count();
  if (!added) {
    const why = line && line.qty >= MAX_QTY ? `You have the most ${name}s one cart can hold (${MAX_QTY}).` : 'Your cart is full (50 boxes).';
    toast(why, 'Open your cart to change quantities.');
    if (live) live.textContent = why;
    return;
  }
  button.classList.add('is-added'); setTimeout(() => button.classList.remove('is-added'), 1400);
  fly(button, flavor, () => {
    paint();
    if (cart && !reduced()) { cart.classList.remove('is-bump'); void cart.offsetWidth; cart.classList.add('is-bump'); }
  });
  const lead = line.qty > 1 ? `${line.qty} × ${name} in your cart.` : `${name[0].toUpperCase()}${name.slice(1)} added to your cart.`;
  toast(lead, `${PRICES[pack]} each · ${n} ${n === 1 ? 'item' : 'items'} in your cart.`);
  if (live) live.textContent = `${lead} ${n} ${n === 1 ? 'item' : 'items'} in your cart.`;
  document.dispatchEvent(new CustomEvent('normie:pack-added', { detail: { pack, flavor, qty: line.qty } }));
});
