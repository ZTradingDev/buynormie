// Accounts (passwordless email sign-in), email list, rewards and Stripe checkout.
// Backend: Supabase (auth + database with Row Level Security) and Stripe (via Supabase Edge Functions).
// Until supabaseUrl and supabaseAnonKey are set in config.js, everything runs in preview mode and sends nothing.
import { brand } from './config.js?v=20261116a';
import { reserveBox, track } from './api.js?v=20261116a';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const GOAL = brand.rewardsGoal || 5;
const live = Boolean(brand.supabaseUrl && brand.supabaseAnonKey && window.supabase?.createClient);
// Read before the client strips them from the URL: a link that fails (opened in another browser, used twice, expired) otherwise signs nobody in and says nothing.
const authUrl = new URLSearchParams(location.search + '&' + location.hash.slice(1));
const linkCode = authUrl.has('code'), linkError = authUrl.get('error_description');
// Implicit flow: the emailed link signs people in on whatever browser opens it (the Gmail app's
// built-in browser, a phone, another laptop). PKCE only worked in the browser that asked for the link.
const sb = live ? window.supabase.createClient(brand.supabaseUrl, brand.supabaseAnonKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' },
}) : null;
const HOME = new URL('./', import.meta.url).href;
let session = null;

const validEmail = v => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) && v.length <= 254;
const money = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: brand.currency || 'USD' }).format(n);

/* ---------- build your box: a set 6-pack or 12-pack (all three flavors evenly, or one flavor only), or the normie special mixed per flavor ---------- */
const FLAVORS = ['matcha', 'acai', 'coffee'];
const NAMES = { matcha: 'matcha', acai: 'açaí', coffee: 'tiramisu coffee' };
const PACKS = {
  special: { size: 12, label: 'the normie special', price: brand.specialPrice },
  6: { size: 6, label: '6-pack', price: brand.pack6Price, fixed: { matcha: 2, acai: 2, coffee: 2 } },
  12: { size: 12, label: '12-pack', price: brand.pack12Price, fixed: { matcha: 4, acai: 4, coffee: 4 } },
};
const even = size => { const base = Math.floor(size / 3); const m = { matcha: base, acai: base, coffee: base }; for (let i = 0; i < size - base * 3; i++) m[FLAVORS[i]]++; return m; };
const box = { pack: 'special', mix: even(12), only: null };
// Mix for a set pack: an even split, or every stick one flavor when `only` is set.
const setMix = (P, only) => only ? Object.fromEntries(FLAVORS.map(k => [k, k === only ? P.size : 0])) : { ...P.fixed };
const onlyOf = (P, mix) => FLAVORS.find(k => (mix?.[k] | 0) === P.size) || null;
try {
  const saved = JSON.parse(localStorage.getItem('normie-box') || 'null');
  if (saved && PACKS[saved.pack]) {
    box.pack = saved.pack;
    const P = PACKS[box.pack];
    if (P.fixed) { box.only = onlyOf(P, saved.mix); box.mix = setMix(P, box.only); }
    else if (saved.mix && FLAVORS.reduce((a, k) => a + (saved.mix[k] | 0), 0) <= P.size) FLAVORS.forEach(k => { box.mix[k] = Math.max(0, saved.mix[k] | 0); });
    else box.mix = even(P.size);
  }
} catch (e) {}
// arriving from a flavor page: ?flavor=matcha&pack=6 starts a 6-pack of only matcha;
// ?flavor=matcha alone starts a normie special that leans into that flavor
{
  const q = new URLSearchParams(location.search), f = q.get('flavor'), pk = q.get('pack');
  if (FLAVORS.includes(f) && PACKS[pk]?.fixed) { box.pack = pk; box.only = f; box.mix = setMix(PACKS[pk], f); }
  else if (FLAVORS.includes(f)) { box.pack = 'special'; box.only = null; box.mix = { matcha: 3, acai: 3, coffee: 3 }; box.mix[f] = 6; }
}
const pack = () => PACKS[box.pack];
Object.defineProperty(box, 'size', { get: () => pack().size, enumerable: false });
const picked = () => FLAVORS.reduce((a, k) => a + box.mix[k], 0);
const mixText = () => FLAVORS.filter(k => box.mix[k] > 0).map(k => `${box.mix[k]} ${NAMES[k]}`).join(', ') || 'no sticks yet';
const packLabel = () => pack().fixed && box.only ? `${pack().label} of ${NAMES[box.only]}` : pack().label;
const packText = () => `${packLabel()} · ${pack().fixed && box.only ? `${box.size} sticks` : mixText()}`;
// ---------- slot model ----------
// The tray keeps each stick in its place. Taking one away empties a slot of that same flavor
// (the one tapped, or the last of that flavor); adding one fills the first empty slot.
let slotLayout = [], lastFilled = -1, lastCleared = -1, clearAt = -1;
function sortedSlots(size) { const c = []; FLAVORS.forEach(k => { for (let i = 0; i < box.mix[k]; i++) c.push(k); }); while (c.length < size) c.push(null); return c; }
function reconcileSlots(size) {
  lastFilled = -1; lastCleared = -1;
  if (slotLayout.length !== size || pack().fixed) { slotLayout = sortedSlots(size); clearAt = -1; return slotLayout.slice(); }
  FLAVORS.forEach(k => {
    let have = slotLayout.filter(c => c === k).length;
    while (have > box.mix[k]) {
      let i = clearAt >= 0 && slotLayout[clearAt] === k ? clearAt : slotLayout.lastIndexOf(k);
      slotLayout[i] = null; lastCleared = i; clearAt = -1; have--;
    }
    while (have < box.mix[k]) {
      // the empty slot nearest this flavor's other sticks, so colors stay together
      const empties = slotLayout.map((c, j) => c === null ? j : -1).filter(j => j >= 0); if (!empties.length) break;
      const mine = slotLayout.map((c, j) => c === k ? j : -1).filter(j => j >= 0);
      const i = mine.length ? empties.reduce((best, j) => Math.min(...mine.map(m => Math.abs(m - j))) < Math.min(...mine.map(m => Math.abs(m - best))) ? j : best, empties[0]) : empties[0];
      slotLayout[i] = k; lastFilled = i; have++;
    }
  });
  return slotLayout.slice();
}
const resetSlots = () => { slotLayout = []; };
function renderBox() {
  const P = pack(), n = picked(), left = P.size - n, fixed = Boolean(P.fixed);
  $$('[data-pack]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.pack === box.pack)));
  $$('[data-pack-price]').forEach(el => { const p = PACKS[el.dataset.packPrice]?.price; el.textContent = typeof p === 'number' ? money(p) : 'price at launch'; });
  $$('[data-pack-per]').forEach(el => { const Q = PACKS[el.dataset.packPer]; el.textContent = typeof Q?.price === 'number' ? `${money(Q.price / Q.size)} per stick` : ''; });
  const pers = Object.values(PACKS).filter(Q => typeof Q.price === 'number').map(Q => Q.price / Q.size);
  $$('[data-price-row]').forEach(r => { r.hidden = !pers.length; const c = $('[data-per-stick]', r); if (c && pers.length) c.textContent = `from ${money(Math.min(...pers))}`; });
  $('#order')?.classList.toggle('is-set', fixed);
  $$('.order-row[data-flavor]').forEach(r => {
    const k = r.dataset.flavor;
    $('[data-qty]', r).textContent = box.mix[k];
    $('[data-step="-1"]', r).disabled = fixed || box.mix[k] === 0;
    $('[data-step="1"]', r).disabled = fixed || left === 0;
    r.classList.toggle('in-box', box.mix[k] > 0);
  });
  const prog = $('[data-mix-progress]');
  if (prog) {
    prog.textContent = fixed ? (box.only ? `set box · all ${NAMES[box.only]} · ${P.size} sticks` : `set box · ${P.size / 3} of each flavor · ${P.size} sticks`)
      : left === 0 ? `${P.size} of ${P.size} sticks picked · your box is full` : `${n} of ${P.size} sticks picked · ${left} to go`;
    prog.classList.toggle('full', left === 0);
  }
  const ev = $('[data-mix-even]'); if (ev) ev.hidden = fixed;
  $$('[data-only-picker]').forEach(g => { g.hidden = !fixed; const l = $('.flavor-only-label', g); if (l && fixed) l.textContent = `${P.label} flavors`; });
  $$('[data-only]').forEach(b => b.setAttribute('aria-checked', String(fixed && (b.dataset.only || null) === box.only)));
  $$('[data-pack-meta]').forEach(el => {
    const Q = PACKS[el.dataset.packMeta]; if (!Q?.fixed) return;
    el.textContent = el.dataset.packMeta === box.pack && box.only ? `${Q.size} sticks · all ${NAMES[box.only]}` : `${Q.size} sticks · ${Q.size / 3} of each`;
  });
  const sum = $('[data-mix-summary]'); if (sum) sum.textContent = packText();
  const tot = $('[data-summary-total]'); if (tot) tot.textContent = typeof P.price === 'number' ? money(P.price) : 'price at launch';
  const btn = $('[data-checkout]');
  if (btn) { btn.classList.toggle('is-empty', left !== 0); btn.setAttribute('aria-disabled', String(left !== 0)); }
  // savings vs. buying the same number of sticks at the 6-pack rate (only once prices are set)
  const per6 = typeof PACKS[6].price === 'number' ? PACKS[6].price / 6 : null;
  $$('[data-pack]').forEach(el => {
    const Q = PACKS[el.dataset.pack]; let tag = $('.pack-save', el);
    const save = per6 && typeof Q.price === 'number' ? per6 * Q.size - Q.price : 0;
    if (save > 0.5) { if (!tag) { tag = document.createElement('span'); tag.className = 'pack-save'; el.appendChild(tag); } tag.textContent = `you save ${money(save)}`; }
    else tag?.remove();
  });
  // slot view: one cell per stick
  const slots = $('[data-box-slots]');
  if (slots) {
    const cells = reconcileSlots(P.size);
    slots.className = `box-slots size-${P.size}`;
    slots.replaceChildren(...cells.map((k, i) => {
      const li = document.createElement('li');
      li.dataset.index = String(i);
      if (k) {
        li.className = `slot slot-${k}`;
        if (i === lastFilled) li.dataset.new = '1';
        if (fixed) li.innerHTML = `<span class="sr-only">${NAMES[k]}</span>`;
        else {
          const b = document.createElement('button'); b.type = 'button'; b.dataset.removeStick = k; b.dataset.slot = String(i);
          b.setAttribute('aria-label', `Remove one ${NAMES[k]} stick`); b.title = `${NAMES[k]} · tap to remove`;
          li.appendChild(b);
        }
      } else { li.className = 'slot slot-empty' + (i === lastCleared ? ' slot-cleared' : ''); li.innerHTML = '<span class="sr-only">empty</span>'; }
      return li;
    }));
  }
  // sticky bar
  const sn = $('[data-sticky-name]'); if (sn) sn.textContent = packLabel();
  const sm = $('[data-sticky-mix]'); if (sm) sm.textContent = left === 0 ? mixText() : `${n} of ${P.size} picked · ${left} to go`;
  const sp = $('[data-sticky-price]'); if (sp) sp.textContent = typeof P.price === 'number' ? money(P.price) : 'price at launch';
  const rm = $('[data-reserve-mix]'); if (rm) rm.textContent = packText();
  try { localStorage.setItem('normie-box', JSON.stringify({ pack: box.pack, mix: box.mix })); } catch (e) {}
}
$$('[data-pack]').forEach(b => b.addEventListener('click', () => {
  const k = b.dataset.pack; if (k === box.pack || !PACKS[k]) return;
  box.pack = k; box.mix = PACKS[k].fixed ? setMix(PACKS[k], box.only) : even(PACKS[k].size); resetSlots(); renderBox();
}));
// set packs: all three flavors evenly, or one flavor only
$$('[data-only]').forEach(b => b.addEventListener('click', () => {
  if (!pack().fixed) return;
  box.only = b.dataset.only || null; box.mix = setMix(pack(), box.only); resetSlots(); renderBox();
}));
// flavor sections ("6-pack of matcha"): compare/cart.js adds the pack to the cart and keeps you where you are.
document.addEventListener('normie:pack-added', e => track('quick_pack', `${e.detail?.pack}:${e.detail?.flavor}`));
$('[data-mix-even]')?.addEventListener('click', () => { if (pack().fixed) return; box.mix = even(box.size); resetSlots(); renderBox(); });
$$('.order-row[data-flavor]').forEach(r => $$('[data-step]', r).forEach(b => b.addEventListener('click', () => {
  if (pack().fixed) return;
  const k = r.dataset.flavor, d = Number(b.dataset.step);
  if (d > 0 && picked() >= box.size) return;
  box.mix[k] = Math.max(0, box.mix[k] + d); renderBox();
})));
$('[data-box-slots]')?.addEventListener('click', e => {
  const t = e.target.closest('[data-remove-stick]'); if (!t || pack().fixed) return;
  const k = t.dataset.removeStick; if (box.mix[k] > 0) { clearAt = Number(t.dataset.slot); box.mix[k]--; renderBox(); }
});
renderBox();

/* ---------- sticky order bar: shows once past the hero, hides while the order button is on screen ---------- */
(() => {
  const bar = $('[data-sticky-order]'), hero = $('.pop-hero'), order = $('#order .order-bar'), btn = $('[data-sticky-btn]');
  if (!bar || !hero || !order || !('IntersectionObserver' in window)) return;
  let pastHero = false, orderVisible = false;
  const sync = () => {
    const foot = document.querySelector('footer'), nearFoot = foot ? foot.getBoundingClientRect().top < innerHeight * 0.6 : false;
    const show = pastHero && !orderVisible && !nearFoot && !document.querySelector('dialog[open]');
    bar.classList.toggle('show', show); bar.setAttribute('aria-hidden', String(!show));
    btn.tabIndex = show ? 0 : -1;
  };
  new IntersectionObserver(([e]) => { pastHero = !e.isIntersecting && e.boundingClientRect.top < 0; sync(); }).observe(hero);
  new IntersectionObserver(([e]) => { orderVisible = e.isIntersecting; sync(); }, { threshold: 0.3 }).observe(order);
  btn.addEventListener('click', () => { track('cta_reserve_sticky'); order.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' }); if (picked() === box.size && !brand.checkoutLive) setTimeout(() => document.querySelector('[data-checkout]')?.click(), 450); });
  addEventListener('scroll', sync, { passive: true });
  setInterval(sync, 800);
})();

/* ---------- toast ---------- */
function toast(msg) {
  let t = $('.site-toast');
  if (!t) { t = document.createElement('div'); t.className = 'site-toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 4200);
}

/* ---------- sign-in link ---------- */
async function sendLink(email, source) {
  await sb.rpc('subscribe', { p_email: email, p_source: source });
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: HOME, shouldCreateUser: true } });
  if (error) throw error;
}

// The email carries an 8-digit code too, so sign-in also works when the link opens in a different browser or on a phone.
function codeForm(after, email) {
  after.parentElement.querySelector('[data-code-form]')?.remove();
  const f = document.createElement('form'), id = `code-${Date.now()}`;
  f.className = 'rewards-form'; f.dataset.codeForm = ''; f.noValidate = true;
  f.innerHTML = `<label for="${id}">or type the code from the email</label><div class="rewards-field"><input id="${id}" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="12345678" required><button type="submit" class="pop-btn">sign in</button></div><p class="small rewards-status" aria-live="polite"></p>`;
  after.after(f);
  const input = $('input', f), status = $('.rewards-status', f), btn = $('button', f);
  f.addEventListener('submit', async e => {
    e.preventDefault();
    const token = input.value.replace(/\D/g, '');
    if (token.length < 6) { input.setAttribute('aria-invalid', 'true'); status.textContent = 'Enter the 8-digit code from the email.'; input.focus(); return; }
    input.removeAttribute('aria-invalid'); btn.disabled = true; status.textContent = 'Checking…';
    const { error } = await sb.auth.verifyOtp({ email, token, type: 'email' }).catch(() => ({ error: {} }));
    btn.disabled = false;
    if (error) { status.textContent = 'That code didn’t work. Use the code from your newest normie email (Gmail may group them, so check the last one). Codes expire after an hour, and opening the link uses up that email’s code.'; return; }
    f.remove();
  });
}

/* ---------- rewards card ---------- */
async function renderRewards() {
  const member = $('[data-rewards-member]'), progress = $('[data-rewards-progress]'), stamps = $$('[data-stamp]');
  let n = 0, code = null;
  if (sb && session) {
    const { data } = await sb.rpc('my_rewards', { p_goal: GOAL });
    const r = Array.isArray(data) ? data[0] : data;
    if (r) { n = r.stamps || 0; code = r.open_code; }
    if (member) member.textContent = session.user.email;
  }
  stamps.forEach((s, i) => s.classList.toggle('filled', i < n));
  if (progress) {
    const left = GOAL - n;
    progress.textContent = code ? `free box ready · applied at checkout` : `${left} ${left === 1 ? 'box' : 'boxes'} to your free box`;
  }
  return { n, code };
}

/* ---------- rewards forms (section + popup) ---------- */
$$('[data-rewards-form]').forEach(form => {
  const status = $('[data-rewards-status]', form), input = $('input[type=email]', form), btn = $('button[type=submit]', form);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const email = input.value.trim().toLowerCase();
    if (!validEmail(email)) { input.setAttribute('aria-invalid', 'true'); status.textContent = 'Enter a valid email address, like you@email.com.'; input.focus(); return; }
    input.removeAttribute('aria-invalid');
    if (!sb) { status.textContent = 'Preview only: rewards aren’t connected yet, so nothing was sent.'; return; }
    btn.disabled = true; status.textContent = 'Sending…';
    try {
      await sendLink(email, form.closest('[data-rewards-pop]') ? 'popup' : 'rewards');
      status.textContent = `Check ${email} for a link to finish joining. It signs you in and starts your rewards card.`;
      codeForm(form, email);
      track('rewards_join', form.closest('[data-rewards-pop]') ? 'popup' : 'rewards');
      try { sessionStorage.setItem('normie-rewards-pop', 'closed'); } catch (err) {}
    } catch (err) {
      status.textContent = /rate|security/i.test(err?.message || '') ? 'Too many tries. Wait a minute, then try again.' : 'That didn’t go through. Try again in a moment.';
    } finally { btn.disabled = false; }
  });
});

/* ---------- account dialog ---------- */
const dlg = $('[data-account]');
async function renderAccount() {
  document.querySelectorAll('[data-account-label]').forEach(b => { b.textContent = session ? 'account' : 'sign in'; });
  document.querySelectorAll('.account-pill').forEach(b => b.classList.toggle('signed-in', Boolean(session)));
  if (!dlg) return;
  $('[data-account-out]', dlg).hidden = Boolean(session);
  $('[data-account-in]', dlg).hidden = !session;
  if (!session) return;
  $('[data-account-email]', dlg).textContent = session.user.email;
  // Admins get a shortcut to /admin. The server decides who is an admin (is_admin RPC).
  const adminBlock = $('[data-account-admin]', dlg);
  if (adminBlock) sb.rpc('is_admin').then(({ data }) => { adminBlock.hidden = data !== true; }, () => {});
  const { n, code } = await renderRewards();
  $('[data-account-stamps]', dlg).textContent = code ? 'Your free box is ready. It’s applied automatically at checkout.' : `${n} of ${GOAL} stamps. ${GOAL - n} more ${GOAL - n === 1 ? 'box' : 'boxes'} to a free box.`;
  const { data: wc } = await sb.from('welcome_codes').select('code, percent_off, redeemed_at').maybeSingle();
  const wBlock = $('[data-account-welcome]', dlg);
  if (wc && !wc.redeemed_at) {
    $('[data-account-welcome-text]', dlg).textContent = `${wc.percent_off}% off your first box, applied automatically at checkout while you’re signed in. Your code:`;
    $('[data-account-code]', dlg).textContent = wc.code;
    wBlock.hidden = false;
  } else wBlock.hidden = true;
  const list = $('[data-account-orders]', dlg);
  const { data: orders } = await sb.from('orders').select('created_at, boxes, amount_total, currency, free_box').order('created_at', { ascending: false }).limit(20);
  list.replaceChildren(...(orders?.length ? orders.map(o => {
    const li = document.createElement('li');
    const d = new Date(o.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    li.textContent = `${d} · ${o.boxes} ${o.boxes === 1 ? 'box' : 'boxes'} · ${o.free_box ? 'free box' : new Intl.NumberFormat('en-US', { style: 'currency', currency: (o.currency || 'usd').toUpperCase() }).format(o.amount_total / 100)}`;
    return li;
  }) : [Object.assign(document.createElement('li'), { className: 'muted', textContent: 'No orders yet.' })]));
}
function openAccount() {
  if (!dlg) return;
  document.querySelectorAll('dialog[open]').forEach(d => { if (d !== dlg) d.close(); });
  if (!dlg.open) dlg.showModal();
  renderAccount();
}
// delegated: header icon, mobile menu link, rewards section link
document.addEventListener('click', e => {
  const t = e.target.closest('[data-account-open]');
  if (!t || !dlg) return;
  e.preventDefault();
  openAccount();
});
if (location.hash === '#account') setTimeout(openAccount, 300);
addEventListener('hashchange', () => { if (location.hash === '#account') openAccount(); });
$$('[data-account-close]', dlg || document).forEach(b => b.addEventListener('click', () => dlg.close()));
dlg?.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
const signinForm = $('[data-signin-form]');
signinForm?.addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('input[type=email]', signinForm), status = $('[data-signin-status]', signinForm), btn = $('button[type=submit]', signinForm);
  const email = input.value.trim().toLowerCase();
  if (!validEmail(email)) { input.setAttribute('aria-invalid', 'true'); status.textContent = 'Enter a valid email address.'; return; }
  input.removeAttribute('aria-invalid');
  if (!sb) { status.textContent = 'Preview only: accounts aren’t connected yet.'; return; }
  btn.disabled = true; status.textContent = 'Sending…';
  try { await sendLink(email, 'sign-in'); status.textContent = `Check ${email} for your sign-in link, or type the code from that email below.`; codeForm(signinForm, email); }
  catch (err) { status.textContent = /rate|security/i.test(err?.message || '') ? 'Too many tries. Wait a minute, then try again.' : 'That didn’t go through. Try again in a moment.'; }
  finally { btn.disabled = false; }
});
$('[data-signout]')?.addEventListener('click', async () => { await sb?.auth.signOut(); dlg?.close(); toast('Signed out.'); });

/* ---------- reserve (prelaunch) or checkout (once checkoutLive) ---------- */
const checkout = $('[data-checkout]'), orderStatus = $('[data-order-status]');
const reserveForm = $('[data-reserve-form]');
function openReserve() {
  if (!reserveForm) return;
  reserveForm.hidden = false;
  $('[data-reserve-mix]', reserveForm).textContent = packText();
  const input = $('input[type=email]', reserveForm);
  if (session?.user?.email && !input.value) input.value = session.user.email;
  input.focus({ preventScroll: true });
}
checkout?.addEventListener('click', async () => {
  if (picked() !== box.size) { orderStatus.textContent = `Pick ${box.size - picked()} more ${box.size - picked() === 1 ? 'stick' : 'sticks'} to fill your ${pack().label}.`; return; }
  if (!brand.checkoutLive) { orderStatus.textContent = ''; openReserve(); track('reserve_open', box.pack); return; }
  if (!sb) { orderStatus.textContent = 'Checkout isn’t connected yet. Nothing was charged.'; return; }
  checkout.disabled = true; orderStatus.textContent = 'Opening secure checkout…';
  try {
    const token = session?.access_token || brand.supabaseAnonKey;
    const r = await fetch(`${brand.supabaseUrl}/functions/v1/create-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: brand.supabaseAnonKey, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ pack: box.pack, mix: box.mix }),
    });
    const out = await r.json().catch(() => ({}));
    if (r.status === 503) { orderStatus.textContent = 'Checkout opens at launch.'; return; }
    if (!r.ok || !out.url || !/^https:\/\/checkout\.stripe\.com\//.test(out.url)) throw new Error(out.error || 'no url');
    location.href = out.url;
  } catch (err) {
    orderStatus.textContent = 'Checkout didn’t open. Try again in a moment.';
  } finally { checkout.disabled = false; }
});
reserveForm?.addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('input[type=email]', reserveForm), status = $('[data-reserve-status]', reserveForm), btn = $('button[type=submit]', reserveForm);
  const email = input.value.trim().toLowerCase();
  if (!validEmail(email)) { input.setAttribute('aria-invalid', 'true'); status.textContent = 'Enter a valid email address, like you@email.com.'; input.focus(); return; }
  if (picked() !== box.size) { status.textContent = `Pick ${box.size - picked()} more to fill your box first.`; return; }
  input.removeAttribute('aria-invalid');
  btn.disabled = true; status.textContent = 'Saving your box…';
  const mix = { ...box.mix }, what = packText();
  const r = await reserveBox(email, box.pack, mix, 'box');
  btn.disabled = false;
  if (!r.ok) { status.textContent = 'That didn’t go through. Try again in a moment.'; return; }
  status.textContent = `Reserved: ${what}. We’ll email ${email} first when boxes ship. No payment taken.`;
  orderStatus.textContent = 'Your box is reserved. Change the mix anytime and save again.';
  try { localStorage.setItem('normie-reserved', JSON.stringify({ email, pack: box.pack, mix, at: Date.now() })); } catch (err) {}
  track('box_reserved', `${box.pack}:m${mix.matcha}-a${mix.acai}-c${mix.coffee}`);
});

/* ---------- return from Stripe ---------- */
const params = new URLSearchParams(location.search);
if (params.has('checkout')) {
  const ok = params.get('checkout') === 'success';
  if (orderStatus) orderStatus.textContent = ok ? 'Order confirmed. A receipt is on its way to your email.' : 'Checkout was cancelled. Nothing was charged.';
  toast(ok ? 'Order confirmed. Thank you.' : 'Checkout cancelled.');
  history.replaceState(null, '', location.pathname + location.hash);
}

/* ---------- session ---------- */
if (sb) {
  sb.auth.onAuthStateChange((event, s) => {
    const wasSignedIn = Boolean(session); session = s;
    // remember that this browser belongs to an account holder, so the discount popup stays away after they sign out
    if (s) { try { localStorage.setItem('normie-member', '1'); } catch (e) {} }
    renderAccount(); renderRewards();
    if (event === 'SIGNED_IN' && !wasSignedIn) toast(`Signed in as ${s.user.email}.`);
  });
  if (linkCode || linkError) sb.auth.getSession().then(({ data }) => {
    if (data.session) return;
    toast('That sign-in link expired or was already used. Open sign in to get a new one.');
    history.replaceState(null, '', location.pathname);
  });
} else {
  renderRewards();
}

/* ---------- first-visit rewards popup ---------- */
const pop = $('[data-rewards-pop]');
if (pop && typeof pop.showModal === 'function') {
  let dismissed = false;
  try { dismissed = sessionStorage.getItem('normie-rewards-pop') === 'closed'; } catch (e) {}
  const video = $('video', pop);
  const close = () => { pop.classList.add('closing'); setTimeout(() => { pop.close(); pop.classList.remove('closing'); }, 200); };
  pop.addEventListener('close', () => { try { sessionStorage.setItem('normie-rewards-pop', 'closed'); } catch (e) {} video?.pause(); });
  $$('[data-pop-close]', pop).forEach(b => b.addEventListener('click', close));
  pop.addEventListener('click', e => { if (e.target === pop) close(); });
  // two steps: "want an exclusive discount?" -> unlock -> email form for the 10% welcome offer
  const step1 = $('[data-pop-step="1"]', pop), step2 = $('[data-pop-step="2"]', pop);
  $('[data-pop-unlock]', pop)?.addEventListener('click', () => {
    if (!step1 || !step2) return;
    step1.hidden = true; step2.hidden = false; pop.classList.add('is-unlocked');
    track('rewards_unlock', 'popup');
    const input = $('input[type=email]', step2);
    (matchMedia('(hover: hover)').matches ? input : $('[data-pop-step2-title]', step2))?.focus({ preventScroll: true });
  });
  // fetch the product photo a little after load so it is there when the popup opens
  const popImg = $('.npop-media img', pop);
  const warm = () => setTimeout(() => { popImg.loading = 'eager'; }, 4000);
  if (popImg) document.readyState === 'complete' ? warm() : addEventListener('load', warm, { once: true });
  // Visitors without an account: show right away, once the page has loaded and sign-in state is known.
  // Account holders (signed in now, or ever signed in on this browser) never see it. At most once every 7 days;
  // closing it keeps it away for the rest of the visit too. If it can't open on arrival (another dialog open,
  // the account panel, a checkout return), it falls back to opening after the box builder or past it.
  const member = () => { try { return localStorage.getItem('normie-member') === '1'; } catch (e) { return false; } };
  let shownAt = 0;
  try { shownAt = Number(localStorage.getItem('normie-rewards-pop-at')) || 0; } catch (e) {}
  const recent = Date.now() - shownAt < 7 * 864e5;
  let armed = !(dismissed || recent);
  const open = () => {
    if (!armed || session || member() || location.hash === '#account' || params.has('checkout') || document.querySelector('dialog[open]')) return;
    armed = false;
    try { localStorage.setItem('normie-rewards-pop-at', String(Date.now())); } catch (e) {}
    pop.showModal();
    if (video && !matchMedia('(prefers-reduced-motion: reduce)').matches) video.play().catch(() => {});
  };
  if (armed) {
    const loaded = new Promise(r => document.readyState === 'complete' ? r() : addEventListener('load', r, { once: true }));
    // wait for the stored sign-in to be read (no network call), and skip visits that come back from a sign-in link
    const known = sb ? sb.auth.getSession().then(({ data }) => { if (data?.session) session = data.session; }).catch(() => {}) : Promise.resolve();
    if (!linkCode && !linkError) Promise.all([loaded, known]).then(() => { if (popImg && !session && !member()) popImg.loading = 'eager'; setTimeout(open, 700); });
    // past the box builder (the FAQ preview reaches the viewport) counts as having seen the product
    const after = $('.faq-preview') || $('#rewards');
    if (after) new IntersectionObserver((entries, io) => {
      if (entries.some(e => e.isIntersecting)) { io.disconnect(); setTimeout(open, 600); }
    }, { threshold: 0.2 }).observe(after);
    $('#order')?.addEventListener('click', e => {
      if (e.target.closest('[data-step], [data-pack], [data-mix-even]')) setTimeout(open, 2500);
    });
  }
}
