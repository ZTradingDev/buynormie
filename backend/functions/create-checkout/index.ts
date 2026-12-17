// Supabase Edge Function: create-checkout
// Creates a Stripe Checkout Session for one normie box and returns its URL.
// The price of each box is set here on the server (PRICES), never taken from the browser,
// so no Stripe products or prices need to be created by hand.
// Secrets (set in Supabase > Edge Functions > Secrets, never in the site code):
//   STRIPE_SECRET_KEY (sk_live_... or sk_test_...), SITE_URL (https://buynormie.com)
// Admin test checkouts (from /admin, body {test: true}) always use Stripe test mode:
//   STRIPE_TEST_SECRET_KEY (sk_test_...)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
// Deploy with "Verify JWT" OFF: guests can check out; a signed-in customer's token is checked below.
import Stripe from 'npm:stripe@17.7.0';
import { createClient } from 'npm:@supabase/supabase-js@2.116.0';

const SITE = Deno.env.get('SITE_URL') ?? 'https://buynormie.com';
const ALLOWED = new Set([SITE, SITE.replace('https://', 'https://www.')]);

// Box sizes and prices in cents. Keep in sync with the prices shown on the site (config.js).
const BOXES: Record<string, { size: number; cents: number; label: string }> = {
  special: { size: 12, cents: 3499, label: 'the normie special' },
  '12': { size: 12, cents: 3499, label: '12-pack' },
  '6': { size: 6, cents: 1799, label: '6-pack' },
};

// Box choice from the browser, checked the same way as reserve_box in SQL.
function boxFrom(body: Record<string, unknown>): { pack: string; mix: Record<string, number> } | null {
  const pack = String(body?.pack ?? '');
  const size = BOXES[pack]?.size;
  const mix = body?.mix as Record<string, unknown> | undefined;
  if (!size || !mix) return null;
  const n = ['matcha', 'acai', 'coffee'].map((k) => Number(mix[k] ?? 0));
  if (n.some((v) => !Number.isInteger(v) || v < 0) || n[0] + n[1] + n[2] !== size) return null;
  // 6-packs and 12-packs are an even split of all three flavors, or one flavor only
  if (pack !== 'special' && n.some((v) => v !== size / 3) && !n.includes(size)) return null;
  return { pack, mix: { matcha: n[0], acai: n[1], coffee: n[2] } };
}

// Coupons are created on first use with fixed IDs, so they never need setting up by hand.
async function ensureCoupon(stripe: Stripe, id: string, params: Stripe.CouponCreateParams) {
  try { await stripe.coupons.retrieve(id); }
  catch (err) {
    if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    await stripe.coupons.create({ id, ...params });
  }
  return id;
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
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
  if (req.method === 'OPTIONS') return new Response('ok', { headers });
  if (req.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);
  if (!origin || !ALLOWED.has(origin)) return reply({ error: 'forbidden_origin' }, 403);

  const body = await req.json().catch(() => ({}));
  const test = body?.test === true;
  const key = Deno.env.get(test ? 'STRIPE_TEST_SECRET_KEY' : 'STRIPE_SECRET_KEY') ?? '';
  if (!/^sk_(live|test)_/.test(key) || (test && !key.startsWith('sk_test_'))) {
    return reply({ error: test ? 'test_checkout_not_configured' : 'checkout_not_configured' }, 503);
  }
  const box = boxFrom(body);
  if (!box) return reply({ error: 'invalid_box' }, 400);
  const item = BOXES[box.pack];
  const only = box.pack !== 'special' ? Object.entries(box.mix).find(([, v]) => v === item.size)?.[0] : undefined;
  const label = only ? `${item.label} of ${only === 'acai' ? 'açaí' : only === 'coffee' ? 'tiramisu coffee' : 'matcha'}` : item.label;
  const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient() });

  try {
    // Optional signed-in customer: verify their token server-side, never trust the body.
    let email: string | undefined;
    let userId: string | undefined;
    const auth = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    if (auth) {
      const { data } = await db.auth.getUser(auth);
      if (data?.user?.email) { email = data.user.email.toLowerCase(); userId = data.user.id; }
    }

    // Test checkouts are for admins only.
    if (test) {
      const { data: isAdmin } = email ? await db.from('admins').select('email').eq('email', email).maybeSingle() : { data: null };
      if (!isAdmin) return reply({ error: 'forbidden' }, 403);
    }

    // Discounts for signed-in customers, applied automatically: a free box (rewards) first,
    // otherwise their welcome code on their first paid order.
    let discounts: Stripe.Checkout.SessionCreateParams.Discount[] | undefined;
    let rewardCode = '';
    let welcomeCode = '';
    if (email && !test) {
      const { data: reward } = await db.from('reward_codes').select('code, stripe_promo_id')
        .eq('email', email).is('redeemed_at', null).order('created_at').limit(1).maybeSingle();
      if (reward) {
        discounts = [{ promotion_code: reward.stripe_promo_id }];
        rewardCode = reward.code;
      } else if (userId) {
        const { data: welcome } = await db.from('welcome_codes').select('code, percent_off')
          .eq('user_id', userId).is('redeemed_at', null).maybeSingle();
        const { count: paid } = await db.from('orders').select('id', { count: 'exact', head: true })
          .eq('email', email).eq('status', 'paid');
        if (welcome && !paid) {
          const pct = Math.min(100, Math.max(1, welcome.percent_off));
          const coupon = await ensureCoupon(stripe, `normie-welcome-${pct}`, { percent_off: pct, duration: 'once', name: `welcome ${pct}% off` });
          discounts = [{ coupon }];
          welcomeCode = welcome.code;
        }
      }
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: item.cents,
          product_data: {
            name: `normie. ${label}`,
            description: `${box.mix.matcha} matcha, ${box.mix.acai} açaí, ${box.mix.coffee} tiramisu coffee`,
          },
        },
      }],
      customer_email: email,
      ...(discounts ? { discounts } : { allow_promotion_codes: true }),
      shipping_address_collection: { allowed_countries: ['US'] },
      success_url: test ? `${SITE}/admin/?checkout=test-success` : `${SITE}/?checkout=success#order`,
      cancel_url: test ? `${SITE}/admin/?checkout=test-cancelled` : `${SITE}/?checkout=cancelled#order`,
      metadata: {
        user_id: userId ?? '', reward_code: rewardCode, welcome_code: welcomeCode, boxes: '1',
        pack: box.pack, mix: JSON.stringify(box.mix), ...(test ? { test: '1' } : {}),
      },
    });
    return reply({ url: session.url });
  } catch (err) {
    console.error('create-checkout failed', err);
    return reply({ error: 'checkout_failed' }, 500);
  }
});
