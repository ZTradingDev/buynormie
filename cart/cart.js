// Cart page: shows the box picked with the 6-pack / 12-pack buttons as a cart line.
// The box holds one pack (localStorage "normie-box"); "normie-cart-pick" says something was added.
// order.js on this page runs checkout from the same box: today the reserve email step, Stripe once checkout is live.
import { brand } from '../config.js?v=20261116a';

const $ = (s, el = document) => el.querySelector(s);
const FLAVORS = ['matcha', 'acai', 'coffee'];
const NAMES = { matcha: 'matcha', acai: 'açaí', coffee: 'tiramisu coffee' };
const PACKS = {
  special: { size: 12, label: 'the normie special', price: brand.specialPrice },
  6: { size: 6, label: '6-pack', price: brand.pack6Price },
  12: { size: 12, label: '12-pack', price: brand.pack12Price },
};
const money = n => typeof n === 'number' ? new Intl.NumberFormat('en-US', { style: 'currency', currency: brand.currency || 'USD' }).format(n) : 'price at launch';
const read = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function item() {
  const pick = read('normie-cart-pick'), box = read('normie-box');
  if (!pick || !box || !PACKS[box.pack]) return null;
  const P = PACKS[box.pack], mix = box.mix || {};
  const only = FLAVORS.find(k => (mix[k] | 0) === P.size) || null;
  const parts = FLAVORS.filter(k => (mix[k] | 0) > 0).map(k => `${mix[k]} ${NAMES[k]}`);
  return {
    name: only ? `${P.label} of ${NAMES[only]}` : P.label,
    detail: only ? `${P.size} sticks · all ${NAMES[only]}` : `${P.size} sticks · ${parts.join(', ')}`,
    only, price: P.price, mix,
  };
}

function render() {
  const it = item(), full = $('[data-cart-full]'), empty = $('[data-cart-empty]');
  full.hidden = !it; empty.hidden = Boolean(it);
  if (!it) { document.title = 'your cart · normie.'; return; }
  const media = it.only
    ? `<img src="../assets/pouch-concept-${it.only}.webp" alt="" width="640" height="800" loading="eager" decoding="async">`
    : `<span class="cart-swatch" aria-hidden="true">${FLAVORS.filter(k => it.mix[k] > 0).map(k => `<i class="sw-${k}"></i>`).join('')}</span>`;
  const href = it.only ? `../products/${it.only}/index.html` : '../compare/index.html';
  $('[data-cart-list]').innerHTML = `<li class="cart-item">
    <a class="cart-thumb${it.only ? ` cart-thumb-${it.only}` : ''}" href="${href}" tabindex="-1" aria-hidden="true">${media}</a>
    <div class="cart-info"><a class="cart-name" href="${href}">${esc(it.name)}</a><p class="cart-detail">${esc(it.detail)}</p>
      <button type="button" class="cart-remove" data-cart-remove aria-label="Remove ${esc(it.name)} from your cart">remove</button></div>
    <p class="cart-qty"><span class="sr-only">quantity</span>1</p>
    <p class="cart-price">${money(it.price)}</p></li>`;
  const total = money(it.price);
  $('[data-cart-subtotal]').textContent = total;
  $('[data-cart-total]').textContent = total;
  // prelaunch: checkout reserves the box by email and takes no payment
  $('[data-cart-due]').hidden = Boolean(brand.checkoutLive);
  document.title = 'your cart (1) · normie.';
}

document.addEventListener('click', e => {
  if (!e.target.closest('[data-cart-remove]')) return;
  try { localStorage.removeItem('normie-cart-pick'); } catch {}
  render();
  dispatchEvent(new StorageEvent('storage', { key: 'normie-cart-pick' }));
  $('[data-cart-live]') && ($('[data-cart-live]').textContent = 'Removed. Your cart is empty.');
  $('[data-cart-empty] a')?.focus({ preventScroll: true });
});
addEventListener('storage', e => { if (!e.key || e.key === 'normie-cart-pick' || e.key === 'normie-box') render(); });
render();
