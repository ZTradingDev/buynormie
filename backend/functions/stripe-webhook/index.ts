// Supabase Edge Function: stripe-webhook
// Receives Stripe events, verifies the signature, records paid orders and issues free-box codes.
// Deploy with "Verify JWT" turned OFF (Stripe does not send a Supabase token); the Stripe
// signature check below is what authenticates the request.
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, REWARDS_GOAL (default 5).
// The free-box coupon ($34.99 off once, one 12-pack, so a code can't empty a cart of several boxes) is
// created automatically as 'normie-free-box-3499'; set STRIPE_FREE_BOX_COUPON only to use a different coupon.
// Test mode: add a second webhook endpoint (same URL) in Stripe's test mode and set its signing
// secret as STRIPE_TEST_WEBHOOK_SECRET. Test-mode orders are saved with is_test = true, status 'test'.
import Stripe from 'npm:stripe@17.7.0';
import { createClient } from 'npm:@supabase/supabase-js@2.116.0';

// The Stripe client throws on an empty key, so fall back to a placeholder: verifying signatures
// needs no key, and live-only calls below (coupons, promo codes) run only when the live key is set.
const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') || 'sk_unset', { httpClient: Stripe.createFetchHttpClient() });
const cryptoProvider = Stripe.createSubtleCryptoProvider();
const GOAL = Math.max(1, Number(Deno.env.get('REWARDS_GOAL') ?? 5));
// Free-box reward codes are paused: no new codes are issued. Set REWARDS_ON to 'true' in the
// function's secrets to turn them back on (create-checkout also needs its reward lookup back).
const REWARDS_ON = Deno.env.get('REWARDS_ON') === 'true';

// One order line, as saved in orders.items and listed in the order emails and admin.
type Item = { pack: string; qty: number; mix: Record<string, number>; unit_cents: number; label: string };
const SIZE: Record<string, number> = { special: 12, '12': 12, '6': 6 };
const NAME: Record<string, string> = { matcha: 'matcha', acai: 'açaí', coffee: 'tiramisu coffee' };
function itemLabel(pack: string, mix: Record<string, number>) {
  if (pack === 'special') return 'the normie special';
  const only = Object.keys(NAME).find((k) => mix[k] === SIZE[pack]);
  return `${pack}-pack${only ? ` of ${NAME[only]}` : ''}`;
}
// Cart lines from the session metadata written by create-checkout (cart), or the older one-box fields.
function itemsFrom(meta: Record<string, string> | null | undefined, fallbackCents: number): Item[] {
  try {
    const cart = JSON.parse(meta?.cart || 'null');
    if (Array.isArray(cart) && cart.length) {
      return cart.slice(0, 10).flatMap((l) => {
        const pack = String(l?.p ?? '');
        const [m, a, c] = Array.isArray(l?.m) ? l.m.map((v: unknown) => Math.max(0, Number(v) | 0)) : [0, 0, 0];
        const qty = Math.min(20, Math.max(1, Number(l?.q) | 0));
        if (!SIZE[pack]) return [];
        const mix = { matcha: m, acai: a, coffee: c };
        return [{ pack, qty, mix, unit_cents: Math.max(0, Number(l?.c) | 0), label: itemLabel(pack, mix) }];
      });
    }
  } catch (_) { /* fall back below */ }
  const pack = meta?.pack ?? '';
  if (!SIZE[pack]) return [];
  let mix: Record<string, number> = { matcha: 0, acai: 0, coffee: 0 };
  try { mix = { ...mix, ...JSON.parse(meta?.mix || '{}') }; } catch (_) { /* keep zeros */ }
  return [{ pack, qty: 1, mix, unit_cents: fallbackCents, label: itemLabel(pack, mix) }];
}

async function freeBoxCoupon() {
  const id = Deno.env.get('STRIPE_FREE_BOX_COUPON') || 'normie-free-box-3499';
  try { await stripe.coupons.retrieve(id); }
  catch (err) {
    if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    await stripe.coupons.create({ id, amount_off: 3499, currency: 'usd', duration: 'once', name: 'free normie box' });
  }
  return id;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const signature = req.headers.get('stripe-signature');
  const body = await req.text();
  let event: Stripe.Event | null = null;
  for (const name of ['STRIPE_WEBHOOK_SECRET', 'STRIPE_TEST_WEBHOOK_SECRET']) {
    const secret = Deno.env.get(name);
    if (!secret) continue;
    try { event = await stripe.webhooks.constructEventAsync(body, signature ?? '', secret, undefined, cryptoProvider); break; }
    catch (_) { /* try the next secret */ }
  }
  if (!event) {
    console.warn('bad signature');
    return new Response('invalid signature', { status: 400 });
  }
  const test = !event.livemode;

  if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.async_payment_succeeded') {
    return new Response('ignored', { status: 200 });
  }
  const s = event.data.object as Stripe.Checkout.Session;
  if (s.payment_status !== 'paid') return new Response('not paid yet', { status: 200 });

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  const email = (s.customer_details?.email ?? s.customer_email ?? '').toLowerCase();
  if (!email) return new Response('no email', { status: 200 });
  const rewardCode = s.metadata?.reward_code || '';
  const items = itemsFrom(s.metadata, s.amount_subtotal ?? 0);
  const boxes = Math.min(50, Math.max(1, items.reduce((a, i) => a + i.qty, 0) || Number(s.metadata?.boxes ?? 1)));
  // A reward takes one box off: the whole order is free only when that was the only box.
  const freeBox = !test && Boolean(rewardCode) && (s.amount_total ?? 0) === 0;
  const freeBoxes = !test && rewardCode ? 1 : 0;
  const single = items.length === 1 && items[0].qty === 1 ? items[0] : null;
  const label = single ? single.label
    : items.length === 1 ? `${items[0].qty} × ${items[0].label}` : items.length ? `${boxes} boxes` : null;
  const ship = s.shipping_details?.address ?? s.customer_details?.address ?? null;

  // Idempotent: Stripe can deliver the same event more than once.
  const { error: insertError } = await db.from('orders').upsert({
    stripe_session_id: s.id,
    user_id: s.metadata?.user_id || null,
    email,
    boxes,
    free_boxes: freeBoxes,
    items: items.length ? items : null,
    amount_subtotal: s.amount_subtotal ?? null,
    amount_total: s.amount_total ?? 0,
    currency: s.currency ?? 'usd',
    free_box: freeBox,
    status: test ? 'test' : 'paid',
    is_test: test,
    // pack_size and mix describe a one-line order; a cart of several lines is in items.
    pack_size: items.length === 1 ? SIZE[items[0].pack] : null,
    pack_name: test ? `TEST · ${label ?? 'box'}` : label,
    mix: items.length === 1 ? items[0].mix : null,
    customer_name: s.shipping_details?.name ?? s.customer_details?.name ?? null,
    shipping: ship ? { line1: ship.line1, line2: ship.line2, city: ship.city, state: ship.state, postal_code: ship.postal_code, country: ship.country } : null,
  }, { onConflict: 'stripe_session_id', ignoreDuplicates: true });
  if (insertError) { console.error(insertError); return new Response('db error', { status: 500 }); }

  if (test) return new Response('ok (test)', { status: 200 });

  const now = new Date().toISOString();
  if (rewardCode) await db.from('reward_codes').update({ redeemed_at: now }).eq('code', rewardCode).is('redeemed_at', null);
  const welcomeCode = s.metadata?.welcome_code || '';
  if (welcomeCode) await db.from('welcome_codes').update({ redeemed_at: now }).eq('code', welcomeCode).is('redeemed_at', null);

  // Issue a free-box code each time paid boxes cross a multiple of GOAL (paused unless REWARDS_ON).
  if (REWARDS_ON && !freeBox) {
    const { data: rows } = await db.from('orders').select('boxes, free_box, free_boxes').eq('email', email).eq('status', 'paid');
    const paid = (rows ?? []).filter((r) => !r.free_box).reduce((a, r) => a + Math.max(0, r.boxes - (r.free_boxes ?? 0)), 0);
    const earned = Math.floor(paid / GOAL);
    const { count } = await db.from('reward_codes').select('id', { count: 'exact', head: true }).eq('email', email);
    const coupon = earned > (count ?? 0) ? await freeBoxCoupon() : '';
    for (let i = count ?? 0; i < earned; i++) {
      const code = `NORMIE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const promo = await stripe.promotionCodes.create({ coupon, code, max_redemptions: 1, metadata: { email } });
      await db.from('reward_codes').insert({ email, code, stripe_promo_id: promo.id });
    }
  }
  return new Response('ok', { status: 200 });
});
