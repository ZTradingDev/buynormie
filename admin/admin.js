// Admin dashboard: sign in with an email link, find and fulfill orders, export CSVs, run test orders.
// Access is enforced in the database (public.admins + admin_* functions in
// backend/migrations/2026-12-14-admin.sql). This page only shows what those functions return.
// Local preview with sample data: http://localhost:8080/admin/?demo (localhost only, sends nothing).
import { brand } from '../config.js?v=20261116a';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const DEMO = LOCAL && new URLSearchParams(location.search).has('demo');
const ADMIN_URL = new URL('./', import.meta.url).href;
// Read before the client strips it: a failed link otherwise lands on the sign-in form with no explanation.
const authUrl = new URLSearchParams(location.search + '&' + location.hash.slice(1));
const linkFailed = authUrl.has('code') || authUrl.has('error_description');
const sb = !DEMO && brand.supabaseUrl && brand.supabaseAnonKey && window.supabase?.createClient
  ? window.supabase.createClient(brand.supabaseUrl, brand.supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' },
    })
  : null;

const SIZES = { special: 12, 12: 12, 6: 6 };
const FLAVORS = ['matcha', 'acai', 'coffee'];
const FULFILLMENT = ['new', 'packed', 'shipped', 'delivered', 'cancelled'];
const TRACK_URL = {
  USPS: n => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`,
  UPS: n => `https://www.ups.com/track?tracknum=${n}`,
  FedEx: n => `https://www.fedex.com/fedextrack/?trknbr=${n}`,
  DHL: n => `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${n}`,
};
const money = (cents, cur = 'usd') => new Intl.NumberFormat('en-US', { style: 'currency', currency: cur.toUpperCase() }).format((cents || 0) / 100);
const when = t => (t ? new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const mixText = m => (m ? `${m.matcha ?? 0} matcha · ${m.acai ?? 0} açaí · ${m.coffee ?? 0} coffee` : '');
const packText = p => ({ special: 'the normie special', 12: '12-pack', 6: '6-pack' }[p] || p || '');
// Every line of an order. Cart orders keep them in items; older orders have one box in pack_name/mix.
function itemsOf(o) {
  if (Array.isArray(o.items) && o.items.length) {
    return o.items.map(i => ({ pack: i.pack, qty: i.qty || 1, mix: i.mix, label: i.label || packText(i.pack), unit_cents: i.unit_cents }));
  }
  if (!o.pack_name && !o.pack_size) return [];
  return [{ pack: null, qty: o.boxes || 1, mix: o.mix, label: (o.pack_name || `${o.pack_size}-pack`).replace(/^TEST · /, '') }];
}
const linesText = o => itemsOf(o).map(l => `${l.qty} × ${l.label}${/ of /.test(l.label) ? '' : ` (${mixText(l.mix)})`}`).join('; ');
const shipText = s => (s ? [s.line1, s.line2, s.city, [s.state, s.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '');
const validEmail = v => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);

let session = null;
let orders = [];
let reservations = [];
let filter = 'all';

/* ---------- small DOM helpers ---------- */
function show(view) {
  $$('[data-view]').forEach(v => { v.hidden = v.dataset.view !== view; });
  const signedIn = view === 'dash' || view === 'denied';
  $('[data-who]').hidden = !signedIn;
  $('[data-signout]').hidden = !signedIn || DEMO;
  $('[data-who]').textContent = session?.user?.email || '';
}
function notice(text) {
  const n = $('[data-notice]');
  n.textContent = text || '';
  n.hidden = !text;
}
function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter(k => k != null));
  return e;
}
const cell = (text, className = '') => el('td', { textContent: text ?? '', className });
function empty(tbody, cols, text) {
  tbody.replaceChildren(el('tr', {}, Object.assign(cell(text, 'empty'), { colSpan: cols })));
}

/* ---------- search and date range ---------- */
const searchForm = $('[data-search]');
const dayStart = s => (s ? new Date(`${s}T00:00:00`) : null);
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function query() {
  const from = dayStart($('[data-from]').value);
  const to = dayStart($('[data-to]').value);
  if (to) to.setDate(to.getDate() + 1); // the To day is included
  return {
    p_search: $('[data-q]').value.trim() || null,
    p_from: from ? from.toISOString() : null,
    p_to: to ? to.toISOString() : null,
  };
}
searchForm.addEventListener('submit', e => { e.preventDefault(); load(); });
$$('[data-range]').forEach(b => b.addEventListener('click', () => {
  const r = b.dataset.range;
  if (r === 'all') { $('[data-from]').value = ''; $('[data-to]').value = ''; }
  else {
    const from = new Date(); from.setDate(from.getDate() - Number(r));
    $('[data-from]').value = isoDay(from); $('[data-to]').value = isoDay(new Date());
  }
  load();
}));

/* ---------- data ---------- */
async function call(name, args = {}) {
  if (DEMO) return demoCall(name, args);
  const { data, error } = await sb.rpc(name, args);
  if (error) throw error;
  return data;
}

async function load() {
  const q = query();
  try {
    const [stats, list, res] = await Promise.all([
      call('admin_stats'), call('admin_orders', { p_limit: 2000, ...q }), call('admin_reservations', { p_limit: 2000, ...q }),
    ]);
    orders = list || [];
    reservations = res || [];
    renderStats(Array.isArray(stats) ? stats[0] : stats);
    renderOrders();
    renderReservations();
    show('dash');
  } catch (err) {
    if (err?.code === '42501') { $('[data-denied-email]').textContent = session?.user?.email || ''; show('denied'); return; }
    if (err?.code === 'PGRST202') { notice('The admin database functions are not installed yet. Run backend/migrations/2026-12-14-admin.sql in Supabase.'); show('dash'); return; }
    notice('Could not reach the database. Check that the Supabase project in config.js is running.');
    show('dash');
  }
}

function renderStats(s = {}) {
  const items = [
    ['To ship', s.to_ship ?? 0],
    ['Orders', s.orders ?? 0],
    ['Revenue', money(s.revenue_cents)],
    ['Boxes sold', s.boxes ?? 0],
    ['Reservations', s.reservations ?? 0],
    ['Email list', s.subscribers ?? 0],
    ['Test orders', s.test_orders ?? 0],
  ];
  $('[data-stats]').replaceChildren(...items.map(([label, value]) =>
    el('div', { className: 'stat' }, el('strong', { textContent: value }), el('span', { textContent: label }))));
}

/* ---------- orders ---------- */
function visibleOrders() {
  const ful = $('[data-ful-filter]').value;
  return orders.filter(o =>
    (filter === 'all' || (filter === 'test' ? o.is_test : !o.is_test)) &&
    (ful === 'any' || (ful === 'toship' ? ['new', 'packed'].includes(o.fulfillment || 'new') : (o.fulfillment || 'new') === ful)));
}

function renderOrders() {
  const tbody = $('[data-orders]');
  const rows = visibleOrders();
  $('[data-orders-count]').textContent = rows.length ? `(${rows.length})` : '';
  if (!rows.length) { empty(tbody, 10, orders.length ? 'No orders match these filters.' : 'No orders yet.'); return; }
  tbody.replaceChildren(...rows.map(orderRow));
}

function orderRow(o) {
  const ful = o.fulfillment || 'new';
  const tr = el('tr', { className: `ful-${ful}${o.is_test ? ' is-test' : ''}` });

  const who = el('td', {}, el('div', { textContent: o.customer_name || '' }), el('div', { className: 'muted', textContent: o.email }));
  const lines = itemsOf(o);
  const box = el('td', {},
    el('div', { textContent: o.pack_name || (o.pack_size ? `${o.pack_size}-pack` : `${o.boxes} box`) }),
    lines.length > 1 || (lines[0] && lines[0].qty > 1)
      ? el('ul', { className: 'lines muted' }, ...lines.map(l => el('li', { textContent: `${l.qty} × ${l.label}` })),
          ...(o.free_boxes ? [el('li', { textContent: `${o.free_boxes} free (reward)` })] : []))
      : el('div', { className: 'muted', textContent: mixText(o.mix || lines[0]?.mix) }));
  const pay = el('td', {}, el('span', { className: `pill ${o.is_test ? 'test' : o.status}`, textContent: o.free_box ? 'free box' : o.status }));

  const sel = el('select', { className: `ful ful-${ful}`, ariaLabel: `Fulfillment for order ${o.id}` },
    ...FULFILLMENT.map(f => el('option', { value: f, textContent: f, selected: f === ful })));
  sel.addEventListener('change', () => changeFulfillment(o, sel));

  const track = el('td');
  if (o.tracking) {
    const url = TRACK_URL[o.carrier]?.(encodeURIComponent(o.tracking));
    track.append(
      el('div', { className: 'muted', textContent: o.carrier || '' }),
      url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: o.tracking, className: 'mono' })
          : el('span', { className: 'mono', textContent: o.tracking }),
      el('div', { className: 'muted small', textContent: emailedText(o) }),
      el('div', {}, linkButton('edit', () => openShip(o))));
  } else if (ful !== 'cancelled') {
    track.append(linkButton('add tracking', () => openShip(o)));
  }

  const act = el('td');
  if (o.is_test) act.append(linkButton('delete', e => deleteTest(o.id, e.currentTarget), 'danger'));

  tr.append(cell(o.id), cell(when(o.created_at)), who, box, cell(money(o.amount_total, o.currency), 'num'), pay,
    el('td', {}, sel), track, cell(shipText(o.shipping)), act);
  return tr;
}
function emailedText(o) {
  if (!o.ship_emailed_at) return 'customer not emailed';
  return o.ship_emailed_tracking === o.tracking ? `emailed ${when(o.ship_emailed_at)}` : 'emailed an older number';
}
function linkButton(text, onClick, extra = '') {
  const b = el('button', { type: 'button', className: `link ${extra}`.trim(), textContent: text });
  b.addEventListener('click', onClick);
  return b;
}

async function saveFulfillment(o, fulfillment, carrier, tracking, notify = false) {
  const before = o.ship_emailed_at;
  const row = await call('admin_update_fulfillment', { p_id: o.id, p_fulfillment: fulfillment, p_carrier: carrier, p_tracking: tracking, p_notify: notify });
  Object.assign(o, Array.isArray(row) ? row[0] : row);
  if (notify && o.ship_emailed_at === before) {
    alert(`Order #${o.id} is saved, but the shipping email didn't go out. Check that the resend_api_key secret is set in Supabase Vault.`);
  }
  renderOrders();
  call('admin_stats').then(s => renderStats(Array.isArray(s) ? s[0] : s)).catch(() => {});
}

async function changeFulfillment(o, sel) {
  const next = sel.value, prev = o.fulfillment || 'new';
  // shipped needs a tracking number unless one is already saved
  if (next === 'shipped' && !o.tracking) { sel.value = prev; openShip(o); return; }
  let carrier = o.carrier, tracking = o.tracking;
  if (['new', 'packed', 'cancelled'].includes(next) && o.tracking) {
    if (!confirm(`Move order #${o.id} back to ${next}? This clears its tracking number.`)) { sel.value = prev; return; }
    carrier = null; tracking = null;
  }
  sel.disabled = true;
  try { await saveFulfillment(o, next, carrier, tracking); }
  catch (err) { sel.value = prev; sel.disabled = false; alert(`Couldn't update order #${o.id}: ${err?.message || 'unknown error'}.`); }
}

/* tracking dialog */
const shipDialog = $('[data-ship-dialog]');
const shipForm = $('[data-ship-form]');
let shipping = null;
function openShip(o) {
  shipping = o;
  $('[data-ship-id]').textContent = `#${o.id}`;
  $('[data-ship-carrier]').value = o.carrier && TRACK_URL[o.carrier] ? o.carrier : (o.carrier ? 'Other' : 'USPS');
  $('[data-ship-tracking]').value = o.tracking || '';
  $('[data-ship-status]').textContent = '';
  syncNotify();
  shipDialog.showModal();
  $('[data-ship-tracking]').focus();
}
// Check "email the customer" by default, unless they were already emailed this exact number.
function syncNotify() {
  const tracking = $('[data-ship-tracking]').value.replace(/\s+/g, '');
  const already = shipping?.ship_emailed_at && shipping.ship_emailed_tracking === tracking;
  $('[data-ship-notify]').checked = !already;
  $('[data-ship-hint]').textContent = already
    ? `${shipping.email} already got this tracking number on ${when(shipping.ship_emailed_at)}. Tick the box to send it again.`
    : `Saving a tracking number marks the order shipped. The email goes to ${shipping?.email || 'the customer'}.`;
}
$('[data-ship-tracking]').addEventListener('input', syncNotify);
shipForm.addEventListener('submit', async e => {
  if (e.submitter?.value !== 'save') return; // Cancel closes the dialog
  e.preventDefault();
  const tracking = $('[data-ship-tracking]').value.replace(/\s+/g, '');
  const status = $('[data-ship-status]');
  if (!/^[A-Za-z0-9-]{4,60}$/.test(tracking)) { status.textContent = 'Enter the tracking number (letters, numbers and dashes).'; return; }
  const btn = e.submitter; btn.disabled = true; status.textContent = 'Saving…';
  try {
    const keep = ['shipped', 'delivered'].includes(shipping.fulfillment) ? shipping.fulfillment : 'shipped';
    await saveFulfillment(shipping, keep, $('[data-ship-carrier]').value, tracking, $('[data-ship-notify]').checked);
    shipDialog.close();
  } catch (err) {
    status.textContent = `Couldn't save: ${err?.message || 'unknown error'}.`;
  } finally { btn.disabled = false; }
});

async function deleteTest(id, btn) {
  if (!confirm(`Delete test order #${id}?`)) return;
  btn.disabled = true;
  try { await call('admin_delete_test_order', { p_id: id }); await load(); }
  catch (err) { btn.disabled = false; alert('Could not delete that order.'); }
}

$$('[data-filter]').forEach(b => b.addEventListener('click', () => {
  filter = b.dataset.filter;
  $$('[data-filter]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  renderOrders();
}));
$('[data-ful-filter]').addEventListener('change', renderOrders);
$('[data-refresh]').addEventListener('click', load);

/* ---------- reservations ---------- */
function reservationBox(r) {
  // older reservations saved the box in the source field: box:special:m4-a4-c4
  const m = !r.box_pack && /^box:(\w+):m(\d+)-a(\d+)-c(\d+)$/.exec(r.source || '');
  return m ? { pack: m[1], mix: { matcha: +m[2], acai: +m[3], coffee: +m[4] } } : { pack: r.box_pack, mix: r.box_mix };
}
function renderReservations() {
  const tbody = $('[data-reservations]');
  $('[data-res-count]').textContent = reservations.length ? `(${reservations.length})` : '';
  if (!reservations.length) { empty(tbody, 4, 'No reservations match.'); return; }
  tbody.replaceChildren(...reservations.map(r => {
    const { pack, mix } = reservationBox(r);
    return el('tr', {}, cell(when(r.reserved_at || r.created_at)), cell(r.email), cell(packText(pack)), cell(mixText(mix)));
  }));
}

/* ---------- CSV export ---------- */
// Cells that start with = + - @ are prefixed with ' so spreadsheets don't run them as formulas.
const csvCell = v => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function download(name, header, rows) {
  const text = [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿', text], { type: 'text/csv;charset=utf-8' }));
  const a = el('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const stamp = () => isoDay(new Date());
// Sticks of each flavor across the whole order (qty × mix), for the packing columns.
function sticks(o) {
  const t = { matcha: 0, acai: 0, coffee: 0 };
  for (const l of itemsOf(o)) for (const k of FLAVORS) t[k] += (l.mix?.[k] || 0) * l.qty;
  return t;
}
const localTime = t => { if (!t) return ''; const d = new Date(t); return `${isoDay(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
$('[data-export=orders]').addEventListener('click', () => {
  const rows = visibleOrders();
  if (!rows.length) { alert('No orders to export with these filters.'); return; }
  download(`normie-orders-${stamp()}.csv`,
    ['order', 'placed', 'customer', 'email', 'box', 'boxes', 'items', 'matcha', 'acai', 'coffee', 'total', 'currency', 'payment', 'test',
     'fulfillment', 'carrier', 'tracking', 'shipped_at', 'customer_emailed', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'country', 'payment_ref'],
    rows.map(o => { const t = sticks(o); return [o.id, localTime(o.created_at), o.customer_name, o.email, o.pack_name || (o.pack_size ? `${o.pack_size}-pack` : ''),
      o.boxes || 1, linesText(o), t.matcha, t.acai, t.coffee, ((o.amount_total || 0) / 100).toFixed(2), (o.currency || 'usd').toUpperCase(),
      o.free_box ? 'free box' : o.status, o.is_test ? 'yes' : 'no', o.fulfillment || 'new', o.carrier, o.tracking, localTime(o.shipped_at), localTime(o.ship_emailed_at),
      o.shipping?.line1, o.shipping?.line2, o.shipping?.city, o.shipping?.state, o.shipping?.postal_code, o.shipping?.country, o.stripe_session_id]; }));
});
$('[data-export=reservations]').addEventListener('click', () => {
  if (!reservations.length) { alert('No reservations to export.'); return; }
  download(`normie-reservations-${stamp()}.csv`, ['reserved', 'email', 'box', 'matcha', 'acai', 'coffee'],
    reservations.map(r => { const { pack, mix } = reservationBox(r); return [localTime(r.reserved_at || r.created_at), r.email, packText(pack), mix?.matcha, mix?.acai, mix?.coffee]; }));
});

/* ---------- test orders ---------- */
// A test cart: one row per pack, each with a flavor choice and a quantity.
const form = $('[data-test-form]');
const testStatus = $('[data-test-status]', form);
const testList = $('[data-test-lines]', form);
const TEST_PACKS = { 6: { label: '6-pack', cents: 1799 }, 12: { label: '12-pack', cents: 3499 }, special: { label: 'the normie special', cents: 3499 } };
const TEST_MIXES = { even: 'even mix', matcha: 'all matcha', acai: 'all açaí', coffee: 'all tiramisu coffee' };
function mixFor(pack, kind) {
  const size = SIZES[pack];
  if (kind === 'even') return { matcha: size / 3, acai: size / 3, coffee: size / 3 };
  return { matcha: 0, acai: 0, coffee: 0, [kind]: size };
}
function addTestLine(pack = '6', kind = 'even', qty = 1) {
  if (testList.children.length >= 10) { testStatus.textContent = 'A test cart holds up to 10 lines.'; return; }
  const n = testList.children.length + 1;
  const packSel = el('select', { ariaLabel: `Pack ${n}` }, ...Object.entries(TEST_PACKS).map(([v, p]) => el('option', { value: v, textContent: `${p.label} · ${money(p.cents)}`, selected: v === pack })));
  const mixSel = el('select', { ariaLabel: `Flavor ${n}` }, ...Object.entries(TEST_MIXES).map(([v, t]) => el('option', { value: v, textContent: t, selected: v === kind })));
  const qtyIn = el('input', { type: 'number', min: 1, max: 20, value: qty, ariaLabel: `Quantity ${n}` });
  const rm = el('button', { type: 'button', className: 'secondary remove', textContent: 'remove' });
  const li = el('li', { className: 'test-line' }, el('label', {}, 'Pack', packSel), el('label', {}, 'Flavor', mixSel), el('label', {}, 'Qty', qtyIn), rm);
  rm.addEventListener('click', () => { li.remove(); syncTest(); });
  [packSel, mixSel, qtyIn].forEach(i => i.addEventListener('input', syncTest));
  testList.append(li);
  syncTest();
}
function readTestLines() {
  return [...testList.children].map(li => {
    const [packSel, mixSel] = li.querySelectorAll('select'), qty = Math.floor(Number(li.querySelector('input').value) || 0);
    return { pack: packSel.value, mix: mixFor(packSel.value, mixSel.value), qty };
  });
}
function syncTest() {
  const lines = readTestLines(), boxes = lines.reduce((a, l) => a + l.qty, 0);
  const total = lines.reduce((a, l) => a + TEST_PACKS[l.pack].cents * l.qty, 0);
  $('[data-test-sum]', form).textContent = lines.length ? `${boxes} ${boxes === 1 ? 'box' : 'boxes'} · ${money(total)}` : '';
  return { lines, boxes, total };
}
$('[data-test-add]', form).addEventListener('click', () => addTestLine());
// Starts as one 6-pack of each flavor.
addTestLine('6', 'matcha'); addTestLine('6', 'acai'); addTestLine('6', 'coffee');

function testInput() {
  const email = $('[data-test-email]', form).value.trim().toLowerCase();
  if (email && !validEmail(email)) { testStatus.textContent = 'Enter a valid email, or leave it blank to use yours.'; return null; }
  const { lines, boxes, total } = syncTest();
  if (!lines.length) { testStatus.textContent = 'Add at least one pack.'; return null; }
  if (lines.some(l => !(l.qty >= 1 && l.qty <= 20))) { testStatus.textContent = 'Each quantity must be from 1 to 20.'; return null; }
  if (boxes > 50) { testStatus.textContent = 'An order holds up to 50 boxes.'; return null; }
  const raw = $('[data-test-amount]', form).value;
  const amount = raw === '' ? null : Math.round(Number(raw) * 100);
  if (amount !== null && !(amount >= 0 && amount <= 1000000)) { testStatus.textContent = 'Amount must be between $0 and $10,000.'; return null; }
  return { email, lines, amount, total };
}

form.addEventListener('submit', async e => {
  e.preventDefault();
  const t = testInput(); if (!t) return;
  const btn = $('[data-test-sim]', form);
  btn.disabled = true; testStatus.textContent = 'Creating test order…';
  try {
    const row = await call('admin_create_test_cart', { p_email: t.email || null, p_items: t.lines, p_amount_cents: t.amount });
    const o = Array.isArray(row) ? row[0] : row;
    testStatus.textContent = `Test order #${o?.id ?? ''} created (${money(o?.amount_total ?? t.total)}). The new-order email goes to ${brand.contactEmail}.`;
    await load();
  } catch (err) {
    const missing = /admin_create_test_cart/.test(err?.message || '') && /find|exist/i.test(err?.message || '');
    testStatus.textContent = missing ? 'The database needs backend/migrations/2026-12-18-cart-orders.sql first.' : `That didn't work: ${err?.message || 'unknown error'}.`;
  } finally { btn.disabled = false; }
});

$('[data-test-stripe]', form).addEventListener('click', async () => {
  const t = testInput(); if (!t) return;
  const btn = $('[data-test-stripe]', form);
  if (DEMO) { testStatus.textContent = `Demo mode: this would open Stripe test checkout for ${t.lines.length} lines, ${money(t.total)}.`; return; }
  btn.disabled = true; testStatus.textContent = 'Opening Stripe test checkout…';
  try {
    const r = await fetch(`${brand.supabaseUrl}/functions/v1/create-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: brand.supabaseAnonKey, Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ test: true, items: t.lines }),
    });
    const out = await r.json().catch(() => ({}));
    if (r.status === 503) { testStatus.textContent = 'Stripe test mode isn’t set up yet. Add STRIPE_TEST_SECRET_KEY in Supabase (see backend/SETUP.md).'; return; }
    if (r.status === 403) { testStatus.textContent = LOCAL ? 'Stripe checkout only opens from buynormie.com, not localhost.' : 'Not allowed.'; return; }
    if (!r.ok || !/^https:\/\/checkout\.stripe\.com\//.test(out.url || '')) throw new Error(out.error || 'no url');
    location.href = out.url;
  } catch (err) {
    testStatus.textContent = 'Stripe test checkout didn’t open. Try again in a moment.';
  } finally { btn.disabled = false; }
});

/* ---------- auth ---------- */
$('[data-signin]').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#admin-email'), status = $('[data-signin-status]'), btn = $('[data-signin] button');
  const email = input.value.trim().toLowerCase();
  if (!validEmail(email)) { status.textContent = 'Enter a valid email address.'; input.focus(); return; }
  btn.disabled = true; status.textContent = 'Sending…';
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: ADMIN_URL, shouldCreateUser: true } })
    .catch(() => ({ error: { message: 'network' } }));
  btn.disabled = false;
  status.textContent = error
    ? (/rate|security/i.test(error.message || '') ? 'Too many tries. Wait a minute, then try again.' : 'Couldn’t send the link. Check the database connection and try again.')
    : `Check ${email} for your sign-in link. If it opens in another browser or on your phone, type the email's code below instead.`;
  if (!error) { codeEmail = email; $('[data-code]').hidden = false; }
});
// The email also carries an 8-digit code, which works in any browser (links only work in the browser that asked for them).
let codeEmail = '';
$('[data-code]').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#admin-code'), status = $('[data-code-status]'), btn = $('[data-code] button');
  const token = input.value.replace(/\D/g, '');
  if (token.length < 6) { status.textContent = 'Enter the 8-digit code from the email.'; input.focus(); return; }
  btn.disabled = true; status.textContent = 'Checking…';
  const { error } = await sb.auth.verifyOtp({ email: codeEmail, token, type: 'email' }).catch(() => ({ error: {} }));
  btn.disabled = false;
  status.textContent = error ? 'That code didn’t work. Use the code from your newest normie email (Gmail may group them, so check the last one). Codes expire after an hour, and opening the link uses up that email’s code.' : '';
});
$('[data-signout]').addEventListener('click', async () => {
  if (DEMO) return;
  await sb.auth.signOut().catch(() => {});
  session = null; orders = []; reservations = [];
  show('signin');
});

const params = new URLSearchParams(location.search);
if (params.has('checkout')) {
  testStatus.textContent = params.get('checkout') === 'test-success'
    ? 'Stripe test checkout finished. The order shows up once Stripe’s webhook arrives (a few seconds).'
    : 'Stripe test checkout was cancelled.';
  history.replaceState(null, '', location.pathname);
}

if (DEMO) {
  session = { user: { email: 'admin@demo.test' } };
  notice('Demo mode: sample data, nothing is saved or sent.');
  load();
} else if (!sb) {
  notice('The database isn’t configured. Set supabaseUrl and supabaseAnonKey in config.js.');
  show('signin');
} else {
  sb.auth.onAuthStateChange((_event, s) => {
    const changed = (s?.user?.id || null) !== (session?.user?.id || null);
    session = s;
    if (!changed) return;
    if (s) load(); else show('signin');
  });
  sb.auth.getSession().then(({ data }) => {
    if (data.session) return;
    show('signin');
    if (linkFailed) $('[data-signin-status]').textContent = 'That link expired or was already used. Send a new one, then open it or type its code.';
  })
    .catch(() => { notice('Could not reach the database.'); show('signin'); });
}

/* ---------- demo data (localhost ?demo only), mirrors the SQL functions ---------- */
function demoCall(name, args) {
  const ago = h => new Date(Date.now() - h * 36e5).toISOString();
  const addr = (line1, city, state, postal_code, line2) => ({ line1, line2, city, state, postal_code, country: 'US' });
  const db = demoCall.db ||= {
    orders: [
      { id: 5, created_at: ago(1), customer_name: 'Maya Lopez', email: 'maya@example.com', pack_name: 'the normie special', pack_size: 12, mix: { matcha: 6, acai: 3, coffee: 3 }, amount_total: 2800, status: 'paid', fulfillment: 'new', shipping: addr('41 Elm St', 'Austin', 'TX', '78704') },
      { id: 4, created_at: ago(20), customer_name: 'Chris Park', email: 'chris@example.com', pack_name: '6-pack', pack_size: 6, mix: { matcha: 2, acai: 2, coffee: 2 }, amount_total: 1500, status: 'paid', fulfillment: 'packed', shipping: addr('7 Pine Ave', 'Denver', 'CO', '80203') },
      { id: 3, created_at: ago(24), customer_name: 'Test Customer', email: 'admin@demo.test', pack_name: 'TEST · 6-pack', pack_size: 6, mix: { matcha: 2, acai: 2, coffee: 2 }, amount_total: 0, status: 'test', is_test: true, fulfillment: 'new', shipping: addr('123 Test St', 'Austin', 'TX', '78701') },
      { id: 2, created_at: ago(72), customer_name: 'Jordan Kim', email: 'jordan@example.com', pack_name: '12-pack', pack_size: 12, mix: { matcha: 4, acai: 4, coffee: 4 }, amount_total: 2800, status: 'paid', fulfillment: 'shipped', carrier: 'USPS', tracking: '9400111899223344556677', shipped_at: ago(48), ship_emailed_at: ago(48), ship_emailed_tracking: '9400111899223344556677', shipping: addr('9 Bay Rd', 'Brooklyn', 'NY', '11201', 'Apt 2') },
      { id: 1, created_at: ago(24 * 12), customer_name: 'Ana Ruiz', email: 'ana@example.com', pack_name: 'the normie special', pack_size: 12, mix: { matcha: 2, acai: 8, coffee: 2 }, amount_total: 0, status: 'paid', free_box: true, fulfillment: 'delivered', carrier: 'UPS', tracking: '1Z999AA10123456784', shipped_at: ago(24 * 10), shipping: addr('300 Oak Ln', 'Chicago', 'IL', '60614') },
    ].map(o => ({ currency: 'usd', boxes: 1, is_test: false, free_box: false, stripe_session_id: `cs_demo_${o.id}`, ...o })),
    reservations: [
      { email: 'sam@example.com', box_pack: 'special', box_mix: { matcha: 8, acai: 2, coffee: 2 }, reserved_at: ago(2) },
      { email: 'lee@example.com', source: 'box:6:m2-a2-c2', created_at: ago(48) },
      { email: 'robin@example.com', box_pack: '12', box_mix: { matcha: 4, acai: 4, coffee: 4 }, reserved_at: ago(24 * 20) },
    ],
    next: 6,
  };
  const inRange = t => (!args.p_from || t >= args.p_from) && (!args.p_to || t < args.p_to);
  const q = (args.p_search || '').trim().toLowerCase();
  const real = db.orders.filter(o => !o.is_test && o.status === 'paid');
  switch (name) {
    case 'admin_stats': return { orders: real.length, revenue_cents: real.reduce((a, o) => a + o.amount_total, 0), boxes: real.length, to_ship: real.filter(o => ['new', 'packed'].includes(o.fulfillment)).length, test_orders: db.orders.length - real.length, subscribers: 214, reservations: db.reservations.length, open_messages: 0 };
    case 'admin_orders': return db.orders.filter(o => inRange(o.created_at) && (!q || String(o.id) === q.replace(/^#/, '') || [o.email, o.customer_name, o.tracking, o.stripe_session_id].some(v => (v || '').toLowerCase().includes(q))));
    case 'admin_reservations': return db.reservations.filter(r => inRange(r.reserved_at || r.created_at) && (!q || r.email.includes(q)));
    case 'admin_update_fulfillment': {
      const o = db.orders.find(x => x.id === args.p_id);
      let f = args.p_fulfillment;
      if (args.p_tracking && ['new', 'packed'].includes(f)) f = 'shipped';
      Object.assign(o, { fulfillment: f, carrier: args.p_tracking ? args.p_carrier : null, tracking: args.p_tracking || null, shipped_at: ['shipped', 'delivered'].includes(f) ? (o.shipped_at || new Date().toISOString()) : null });
      if (args.p_notify && f === 'shipped' && o.tracking) Object.assign(o, { ship_emailed_at: new Date().toISOString(), ship_emailed_tracking: o.tracking });
      return { ...o };
    }
    case 'admin_create_test_order': {
      const o = { id: db.next++, created_at: new Date().toISOString(), customer_name: 'Test Customer', email: args.p_email || 'admin@demo.test', pack_name: `TEST · ${packText(args.p_pack)}`, pack_size: SIZES[args.p_pack], mix: args.p_mix, amount_total: args.p_amount_cents, currency: 'usd', status: 'test', is_test: true, free_box: false, boxes: 1, fulfillment: 'new', stripe_session_id: `test_demo_${Date.now()}`, shipping: addr('123 Test St', 'Austin', 'TX', '78701') };
      db.orders.unshift(o);
      return o;
    }
    case 'admin_create_test_cart': {
      const items = args.p_items.map(i => ({ pack: i.pack, qty: i.qty, mix: i.mix, unit_cents: i.pack === '6' ? 1799 : 3499,
        label: i.pack === 'special' ? 'the normie special' : `${SIZES[i.pack]}-pack${FLAVORS.find(k => i.mix[k] === SIZES[i.pack]) ? ` of ${{ matcha: 'matcha', acai: 'açaí', coffee: 'tiramisu coffee' }[FLAVORS.find(k => i.mix[k] === SIZES[i.pack])]}` : ''}` }));
      const boxes = items.reduce((a, i) => a + i.qty, 0), sub = items.reduce((a, i) => a + i.unit_cents * i.qty, 0);
      const one = items.length === 1 && items[0].qty === 1;
      const o = { id: db.next++, created_at: new Date().toISOString(), customer_name: 'Test Customer', email: args.p_email || 'admin@demo.test', pack_name: `TEST · ${one ? items[0].label : `${boxes} boxes`}`, pack_size: one ? SIZES[items[0].pack] : null, mix: one ? items[0].mix : null, items, amount_subtotal: sub, amount_total: args.p_amount_cents ?? sub, currency: 'usd', status: 'test', is_test: true, free_box: false, free_boxes: 0, boxes, fulfillment: 'new', stripe_session_id: `test_demo_${Date.now()}`, shipping: addr('123 Test St', 'Austin', 'TX', '78701') };
      db.orders.unshift(o);
      return o;
    }
    case 'admin_delete_test_order': db.orders = db.orders.filter(o => !(o.id === args.p_id && o.is_test)); return true;
  }
  return null;
}
