// Supabase Edge Function: stripe-webhook
// Receives Stripe events, verifies the signature, records paid orders and issues free-box codes.
// Deploy with "Verify JWT" turned OFF (Stripe does not send a Supabase token); the Stripe
// signature check below is what authenticates the request.
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, REWARDS_GOAL (default 5).
// The free-box coupon (100% off, once) is created automatically as 'normie-free-box'; set
// STRIPE_FREE_BOX_COUPON only to use a different coupon.
// Test mode: add a second webhook endpoint (same URL) in Stripe's test mode and set its signing
// secret as STRIPE_TEST_WEBHOOK_SECRET. Test-mode orders are saved with is_test = true, status 'test'.
import Stripe from 'npm:stripe@17.7.0';
import { createClient } from 'npm:@supabase/supabase-js@2.116.0';

// The Stripe client throws on an empty key, so fall back to a placeholder: verifying signatures
// needs no key, and live-only calls below (coupons, promo codes) run only when the live key is set.
const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') || 'sk_unset', { httpClient: Stripe.createFetchHttpClient() });
const cryptoProvider = Stripe.createSubtleCryptoProvider();
const GOAL = Math.max(1, Number(Deno.env.get('REWARDS_GOAL') ?? 5));

async function freeBoxCoupon() {
  const id = Deno.env.get('STRIPE_FREE_BOX_COUPON') || 'normie-free-box';
  try { await stripe.coupons.retrieve(id); }
  catch (err) {
    if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    await stripe.coupons.create({ id, percent_off: 100, duration: 'once', name: 'free normie box' });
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
  const boxes = Math.min(50, Math.max(1, Number(s.metadata?.boxes ?? 1)));
  const freeBox = !test && Boolean(rewardCode) && (s.amount_total ?? 0) === 0;
  const pack = s.metadata?.pack ?? '';
  let mix: Record<string, number> | null = null;
  try { mix = s.metadata?.mix ? JSON.parse(s.metadata.mix) : null; } catch (_) { mix = null; }
  const label = pack === 'special' ? 'the normie special' : pack ? `${pack}-pack` : null;
  const ship = s.shipping_details?.address ?? s.customer_details?.address ?? null;

  // Idempotent: Stripe can deliver the same event more than once.
  const { error: insertError } = await db.from('orders').upsert({
    stripe_session_id: s.id,
    user_id: s.metadata?.user_id || null,
    email,
    boxes,
    amount_total: s.amount_total ?? 0,
    currency: s.currency ?? 'usd',
    free_box: freeBox,
    status: test ? 'test' : 'paid',
    is_test: test,
    pack_size: pack === 'special' ? 12 : pack ? Number(pack) : null,
    pack_name: test ? `TEST · ${label ?? 'box'}` : label,
    mix,
    customer_name: s.shipping_details?.name ?? s.customer_details?.name ?? null,
    shipping: ship ? { line1: ship.line1, line2: ship.line2, city: ship.city, state: ship.state, postal_code: ship.postal_code, country: ship.country } : null,
  }, { onConflict: 'stripe_session_id', ignoreDuplicates: true });
  if (insertError) { console.error(insertError); return new Response('db error', { status: 500 }); }

  if (test) return new Response('ok (test)', { status: 200 });

  const now = new Date().toISOString();
  if (rewardCode) await db.from('reward_codes').update({ redeemed_at: now }).eq('code', rewardCode).is('redeemed_at', null);
  const welcomeCode = s.metadata?.welcome_code || '';
  if (welcomeCode) await db.from('welcome_codes').update({ redeemed_at: now }).eq('code', welcomeCode).is('redeemed_at', null);

  // Issue a free-box code each time paid boxes cross a multiple of GOAL.
  if (!freeBox) {
    const { data: rows } = await db.from('orders').select('boxes, free_box').eq('email', email).eq('status', 'paid');
    const paid = (rows ?? []).filter((r) => !r.free_box).reduce((a, r) => a + r.boxes, 0);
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
