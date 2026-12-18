// Cart page: every pack added with the 6-pack / 12-pack buttons, one line per pack, with quantities.
// The cart lives in localStorage "normie-cart" (compare/cart-store.js).
// Checkout: before launch it reserves the whole cart by email and takes no payment;
// once checkoutLive is on it opens Stripe checkout for every line.
import { brand } from '../config.js?v=20261116a';
import { load, setQty, count, mixOf, NAMES, MAX_QTY, MAX_BOXES } from '../compare/cart-store.js?v=20261217a';
import { rpc, reserveBox, track, validEmail } from '../api.js?v=20261116a';

const $ = (s, el = document) => el.querySelector(s);
const PACKS = { 6: { size: 6, label: '6-pack', price: brand.pack6Price }, 12: { size: 12, label: '12-pack', price: brand.pack12Price } };
const money = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: brand.currency || 'USD' }).format(n);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const cents = n => Math.round(n * 100);
const live = $('[data-cart-live]');
const say = t => { if (live) live.textContent = t; };

const nameOf = l => `${PACKS[l.pack].label} of ${NAMES[l.flavor]}`;
const totalOf = lines => lines.reduce((a, l) => a + cents(PACKS[l.pack].price) * l.qty, 0) / 100;
const summary = lines => lines.map(l => `${l.qty} × ${nameOf(l)}`).join(', ');
const items = n => `${n} ${n === 1 ? 'item' : 'items'}`;

function render() {
  const lines = load(), full = $('[data-cart-full]'), empty = $('[data-cart-empty]');
  full.hidden = !lines.length; empty.hidden = Boolean(lines.length);
  const n = count(lines);
  document.title = n ? `your cart (${n}) · normie.` : 'your cart · normie.';
  if (!lines.length) { form && (form.hidden = true); return; }
  const room = MAX_BOXES - n;
  $('[data-cart-list]').innerHTML = lines.map(l => {
    const P = PACKS[l.pack], name = esc(nameOf(l)), href = `../products/${l.flavor}/index.html`, key = `${l.pack}:${l.flavor}`;
    return `<li class="cart-item" data-line="${key}">
    <a class="cart-thumb cart-thumb-${l.flavor}" href="${href}" tabindex="-1" aria-hidden="true"><img src="../assets/pouch-concept-${l.flavor}.webp" alt="" width="528" height="784" loading="eager" decoding="async"></a>
    <div class="cart-info"><a class="cart-name" href="${href}">${name}</a><p class="cart-detail">${P.size} sticks · all ${esc(NAMES[l.flavor])} · ${money(P.price)} each</p>
      <button type="button" class="cart-remove" data-cart-remove="${key}" aria-label="Remove ${name} from your cart">remove</button></div>
    <div class="cart-qty" role="group" aria-label="Quantity of ${name}">
      <button type="button" class="cart-step" data-cart-step="-1" data-key="${key}" aria-label="One fewer ${name}">−</button>
      <output class="cart-n">${l.qty}</output>
      <button type="button" class="cart-step" data-cart-step="1" data-key="${key}" aria-label="One more ${name}"${l.qty >= MAX_QTY || room <= 0 ? ' disabled' : ''}>+</button></div>
    <p class="cart-price">${money(cents(P.price) * l.qty / 100)}</p></li>`;
  }).join('');
  const total = money(totalOf(lines));
  $('[data-cart-subtotal]').textContent = total;
  $('[data-cart-total]').textContent = total;
  const label = $('[data-cart-items]'); if (label) label.textContent = items(n);
  // prelaunch: checkout reserves the cart by email and takes no payment
  $('[data-cart-due]').hidden = Boolean(brand.checkoutLive);
  const what = $('[data-cart-reserve-what]'); if (what) what.textContent = summary(lines);
}

const lineFrom = key => { const [pack, flavor] = String(key).split(':'); return { pack, flavor }; };
document.addEventListener('click', e => {
  const step = e.target.closest('[data-cart-step]'), rm = e.target.closest('[data-cart-remove]');
  if (!step && !rm) return;
  const key = step ? step.dataset.key : rm.dataset.cartRemove, { pack, flavor } = lineFrom(key);
  const line = load().find(l => l.pack === pack && l.flavor === flavor);
  if (!line) return;
  const lines = setQty(pack, flavor, rm ? 0 : line.qty + Number(step.dataset.cartStep));
  render();
  const name = nameOf({ pack, flavor }), left = lines.find(l => l.pack === pack && l.flavor === flavor);
  say(left ? `${left.qty} × ${name}. ${items(count(lines))} in your cart.` : `Removed ${name}. ${lines.length ? `${items(count(lines))} in your cart.` : 'Your cart is empty.'}`);
  // keep focus on the same control after the list is redrawn
  if (left && step) $(`[data-cart-step="${step.dataset.cartStep}"][data-key="${key}"]`)?.focus({ preventScroll: true });
  else if (lines.length) $('.cart-name')?.focus({ preventScroll: true });
  else $('[data-cart-empty] a')?.focus({ preventScroll: true });
});
addEventListener('storage', e => { if (!e.key || e.key === 'normie-cart') render(); });
addEventListener('pageshow', render);

/* ---------- checkout: reserve the whole cart (prelaunch) ---------- */
const btn = $('[data-cart-checkout]'), status = $('[data-cart-status]'), form = $('[data-cart-reserve]');
btn?.addEventListener('click', () => {
  if (!load().length) return;
  if (brand.checkoutLive) { payCart(); return; }
  form.hidden = false;
  render();
  $('input[type=email]', form).focus();
  track('reserve_open', 'cart');
});

// After launch: Stripe checkout for the whole cart. create-checkout sets every price itself;
// the browser only sends which packs and how many.
async function payCart() {
  const lines = load();
  btn.disabled = true; status.textContent = 'Opening secure checkout…';
  try {
    const r = await fetch(`${brand.supabaseUrl}/functions/v1/create-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: brand.supabaseAnonKey, Authorization: `Bearer ${brand.supabaseAnonKey}` },
      body: JSON.stringify({ items: lines.map(l => ({ pack: l.pack, mix: mixOf(l), qty: l.qty })) }),
    });
    const out = await r.json().catch(() => ({}));
    if (r.status === 503) { status.textContent = 'Checkout opens at launch. Nothing was charged.'; return; }
    if (!r.ok || !/^https:\/\/checkout\.stripe\.com\//.test(out.url || '')) throw new Error(out.error || 'no url');
    track('checkout_open', `${lines.length}l:${count(lines)}b`);
    location.href = out.url;
  } catch (err) {
    status.textContent = 'Checkout didn’t open. Try again in a moment.';
  } finally { btn.disabled = false; }
}

// The whole cart goes to reserve_cart. Until that database function is installed
// (backend/migrations/2026-12-17-cart.sql), the older reserve_box saves the email and the first line only.
async function reserveCart(email, lines) {
  const r = await rpc('reserve_cart', { p_email: email, p_items: lines.map(l => ({ pack: l.pack, mix: mixOf(l), qty: l.qty })), p_source: 'cart' });
  if (!r.missing) return { ok: r.ok, saved: lines };
  const first = lines[0];
  const old = await reserveBox(email, first.pack, mixOf(first), 'cart');
  return { ok: old.ok, saved: [{ ...first, qty: 1 }] };
}

form?.addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('input[type=email]', form), note = $('[data-cart-reserve-status]', form), submit = $('button[type=submit]', form);
  const email = input.value.trim().toLowerCase(), lines = load();
  if (!validEmail(email)) { input.setAttribute('aria-invalid', 'true'); note.textContent = 'Enter a valid email address, like you@email.com.'; input.focus(); return; }
  if (!lines.length) { note.textContent = 'Your cart is empty.'; return; }
  input.removeAttribute('aria-invalid');
  submit.disabled = true; note.textContent = 'Saving your cart…';
  const r = await reserveCart(email, lines);
  submit.disabled = false;
  if (!r.ok) { note.textContent = 'That didn’t go through. Try again in a moment.'; return; }
  note.textContent = `Reserved: ${summary(r.saved)}. We’ll email ${email} first when boxes ship. No payment taken.`;
  status.textContent = 'Your cart is reserved. Change it anytime and save again.';
  try { localStorage.setItem('normie-reserved', JSON.stringify({ email, items: r.saved, at: Date.now() })); } catch {}
  track('cart_reserved', `${lines.length}l:${count(lines)}b${r.saved === lines ? '' : ':partial'}`);
});

render();
