// Side-by-side page: the 6-pack and 12-pack buttons put that pack in your box
// without leaving the page. The box is the same one the home page builder uses
// (localStorage "normie-box"), so "view box" opens it ready to reserve.
const $ = (s, el = document) => el.querySelector(s);
const NAMES = { matcha: 'matcha', acai: 'açaí', coffee: 'tiramisu coffee' };
const PRICES = { 6: '$17.99', 12: '$34.99' };
const SIZES = { 6: 6, 12: 12 };
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.reducedMotion === 'true';
const read = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };

const cart = $('[data-cart]');
const count = $('[data-cart-count]');
const live = $('[data-cart-live]');

// The badge shows a pack only when the box still holds the pack picked here.
function current() {
  const pick = read('normie-cart-pick'), box = read('normie-box');
  if (!pick || !box || String(box.pack) !== String(pick.pack)) return null;
  return (box.mix?.[pick.flavor] | 0) === SIZES[pick.pack] ? pick : null;
}
function paint(pick) {
  if (!cart) return;
  count.textContent = pick ? '1' : '0';
  cart.classList.toggle('has-items', Boolean(pick));
  cart.setAttribute('aria-label', pick ? `Your box: ${pick.pack}-pack of ${NAMES[pick.flavor]}. Open your box` : 'Your box is empty. Open the box builder');
}
paint(current());

let toastTimer = 0;
function toast(html) {
  let t = $('.cmp-toast');
  if (!t) { t = document.createElement('div'); t.className = 'cmp-toast'; document.body.appendChild(t); }
  t.innerHTML = html;
  t.classList.remove('is-out'); void t.offsetWidth; t.classList.add('is-in');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove('is-in'); t.classList.add('is-out'); }, 4200);
}

function fly(card, done) {
  const src = $('.cmp-media img', card);
  if (!src || !cart || reduced()) { done(); return; }
  const a = src.getBoundingClientRect(), b = cart.getBoundingClientRect();
  if (!b.width || !a.width) { done(); return; }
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

document.addEventListener('click', e => {
  const btn = e.target.closest('[data-add-pack]');
  if (!btn) return;
  e.preventDefault();
  const pack = btn.dataset.addPack, flavor = btn.dataset.addFlavor;
  if (!SIZES[pack] || !NAMES[flavor]) return;
  const before = current();
  const mix = { matcha: 0, acai: 0, coffee: 0 }; mix[flavor] = SIZES[pack];
  write('normie-box', { pack, mix });
  write('normie-cart-pick', { pack, flavor, at: Date.now() });
  const pick = { pack, flavor };
  const same = before && before.pack === pack && before.flavor === flavor;
  const swapped = before && !same;

  btn.classList.add('is-added');
  setTimeout(() => btn.classList.remove('is-added'), 1400);

  fly(btn.closest('.cmp-card'), () => {
    paint(pick);
    if (cart && !reduced()) { cart.classList.remove('is-bump'); void cart.offsetWidth; cart.classList.add('is-bump'); }
  });
  const name = `${pack}-pack of ${NAMES[flavor]}`;
  const lead = same ? `Your ${name} is already in your box.` : swapped ? `Your box is now a ${name}.` : `${name[0].toUpperCase()}${name.slice(1)} added to your box.`;
  toast(`<p><b>${lead}</b> <span>${PRICES[pack]} · reserve now, no payment until launch.</span></p><a href="../index.html#order" data-track="cta_view_box_compare">view box ↗</a>`);
  if (live) live.textContent = `${lead} Your box holds one pack at a time.`;
});
