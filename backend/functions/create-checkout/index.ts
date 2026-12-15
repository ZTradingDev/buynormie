// Supabase Edge Function: create-checkout
// Creates a Stripe Checkout Session for one normie box and returns its URL.
// Secrets (set in Supabase > Edge Functions > Secrets, never in the site code):
//   STRIPE_SECRET_KEY, STRIPE_PRICE_ID, SITE_URL (https://buynormie.com)
// Admin test checkouts (from /admin, body {test: true}) use Stripe test mode instead:
//   STRIPE_TEST_SECRET_KEY (sk_test_...), STRIPE_TEST_PRICE_ID (a price created in test mode)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
import Stripe from 'npm:stripe@17.7.0';
import { createClient } from 'npm:@supabase/supabase-js@2.116.0';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') ?? '', { httpClient: Stripe.createFetchHttpClient() });
const SITE = Deno.env.get('SITE_URL') ?? 'https://buynormie.com';
const ALLOWED = new Set([SITE, SITE.replace('https://', 'https://www.')]);

// Box choice from the browser, checked the same way as reserve_box in SQL. Only stored as order
// details; the price always comes from the Stripe price ID.
const SIZES: Record<string, number> = { special: 12, '6': 6, '12': 12 };
function boxFrom(body: Record<string, unknown>): { pack: string; mix: string } | null {
  const pack = String(body?.pack ?? '');
  const size = SIZES[pack];
  const mix = body?.mix as Record<string, unknown> | undefined;
  if (!size || !mix) return null;
  const n = ['matcha', 'acai', 'coffee'].map((k) => Number(mix[k] ?? 0));
  if (n.some((v) => !Number.isInteger(v) || v < 0) || n[0] + n[1] + n[2] !== size) return null;
  if (pack !== 'special' && n.some((v) => v !== size / 3)) return null;
  return { pack, mix: JSON.stringify({ matcha: n[0], acai: n[1], coffee: n[2] }) };
}

function cors(origin: string | null) {
  return {
    'Access-Control-Allow-Origin': origin && ALLOWED.has(origin) ? origin : SITE,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info',
    'Vary': 'Origin',
  };
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  const headers = { ...cors(origin), 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response('ok', { headers });
  if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405, headers });
  if (!origin || !ALLOWED.has(origin)) return new Response(JSON.stringify({ error: 'forbidden_origin' }), { status: 403, headers });

  const body = await req.json().catch(() => ({}));
  const test = body?.test === true;
  const priceId = Deno.env.get(test ? 'STRIPE_TEST_PRICE_ID' : 'STRIPE_PRICE_ID');
  const testKey = Deno.env.get('STRIPE_TEST_SECRET_KEY') ?? '';
  if (!priceId || (test && !testKey.startsWith('sk_test_'))) {
    return new Response(JSON.stringify({ error: test ? 'test_checkout_not_configured' : 'checkout_not_configured' }), { status: 503, headers });
  }

  try {
    // Optional signed-in customer: verify their token server-side, never trust the body.
    let email: string | undefined;
    let userId: string | undefined;
    const auth = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    if (auth) {
      const { data } = await admin.auth.getUser(auth);
      if (data?.user?.email) { email = data.user.email; userId = data.user.id; }
    }

    // Test checkouts are for admins only, and never touch live Stripe or reward codes.
    if (test) {
      const { data: isAdmin } = email
        ? await admin.from('admins').select('email').eq('email', email.toLowerCase()).maybeSingle()
        : { data: null };
      if (!isAdmin) return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers });
      const testStripe = new Stripe(testKey, { httpClient: Stripe.createFetchHttpClient() });
      const box = boxFrom(body);
      const session = await testStripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ price: priceId, quantity: 1 }],
        customer_email: email,
        shipping_address_collection: { allowed_countries: ['US'] },
        success_url: `${SITE}/admin/?checkout=test-success`,
        cancel_url: `${SITE}/admin/?checkout=test-cancelled`,
        metadata: { user_id: userId ?? '', reward_code: '', boxes: '1', test: '1', pack: box?.pack ?? '', mix: box?.mix ?? '' },
      });
      return new Response(JSON.stringify({ url: session.url }), { headers });
    }

    // Apply an unused free-box code automatically for signed-in customers.
    let discounts: Stripe.Checkout.SessionCreateParams.Discount[] | undefined;
    let rewardCode: string | undefined;
    if (email) {
      const { data: code } = await admin.from('reward_codes').select('code, stripe_promo_id')
        .eq('email', email.toLowerCase()).is('redeemed_at', null).order('created_at').limit(1).maybeSingle();
      if (code) { discounts = [{ promotion_code: code.stripe_promo_id }]; rewardCode = code.code; }
    }

    const box = boxFrom(body);
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price: priceId, quantity: 1 }],
      customer_email: email,
      ...(discounts ? { discounts } : { allow_promotion_codes: true }),
      shipping_address_collection: { allowed_countries: ['US'] },
      success_url: `${SITE}/?checkout=success#order`,
      cancel_url: `${SITE}/?checkout=cancelled#order`,
      metadata: { user_id: userId ?? '', reward_code: rewardCode ?? '', boxes: '1', pack: box?.pack ?? '', mix: box?.mix ?? '' },
    });
    return new Response(JSON.stringify({ url: session.url }), { headers });
  } catch (err) {
    console.error('create-checkout failed', err);
    return new Response(JSON.stringify({ error: 'checkout_failed' }), { status: 500, headers });
  }
});
