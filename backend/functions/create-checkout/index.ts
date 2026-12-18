// Supabase Edge Function: create-checkout
// Creates a Stripe Checkout Session for a whole cart (or one box) and returns its URL.
// Body: {items: [{pack, mix, qty}, ...]} for a cart, or the older {pack, mix} for one box.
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

// Box choice from the browser, checked the same way as reserve_box / reserve_cart in SQL.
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

type Line = { pack: string; mix: Record<string, number>; qty: number };
const MAX_LINES = 10, MAX_QTY = 20, MAX_BOXES = 50;

// The cart from the browser: {items: [...]}, or the older one-box body {pack, mix}.
// Up to 10 lines, 1 to 20 of each, at most 50 boxes, like reserve_cart.
function cartFrom(body: Record<string, unknown>): Line[] | null {
  const raw = Array.isArray(body?.items) ? body.items as Record<string, unknown>[] : [body];
  if (raw.length < 1 || raw.length > MAX_LINES) return null;
  const lines: Line[] = [];
  for (const r of raw) {
    const box = boxFrom(r);
    const qty = r?.qty === undefined ? 1 : Number(r.qty);
    if (!box || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return null;
    lines.push({ ...box, qty });
  }
  return lines.reduce((a, l) => a + l.qty, 0) <= MAX_BOXES ? lines : null;
}

const FLAVOR_NAME: Record<string, string> = { matcha: 'matcha', acai: 'açaí', coffee: 'tiramisu coffee' };
function labelOf(l: Line) {
  const item = BOXES[l.pack];
  const only = l.pack !== 'special' ? Object.entries(l.mix).find(([, v]) => v === item.size)?.[0] : undefined;
  return only ? `${item.label} of ${FLAVOR_NAME[only]}` : item.label;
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
  const lines = cartFrom(body);
  if (!lines) return reply({ error: 'invalid_box' }, 400);
  const boxes = lines.reduce((a, l) => a + l.qty, 0);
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
        // A reward is one free box. On a cart of several boxes it takes off the priciest box,
        // so an older 100%-off code can never make a whole cart free.
        const top = Math.max(...lines.map((l) => BOXES[l.pack].cents));
        discounts = boxes > 1
          ? [{ coupon: await ensureCoupon(stripe, `normie-free-box-${top}`, { amount_off: top, currency: 'usd', duration: 'once', name: 'free normie box' }) }]
          : [{ promotion_code: reward.stripe_promo_id }];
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
      // One Stripe line per cart line, with its quantity. Prices come from BOXES, never the browser.
      line_items: lines.map((l) => ({
        quantity: l.qty,
        price_data: {
          currency: 'usd',
          unit_amount: BOXES[l.pack].cents,
          product_data: {
            name: `normie. ${labelOf(l)}`,
            description: `${l.mix.matcha} matcha, ${l.mix.acai} açaí, ${l.mix.coffee} tiramisu coffee`,
          },
        },
      })),
      customer_email: email,
      ...(discounts ? { discounts } : { allow_promotion_codes: true }),
      shipping_address_collection: { allowed_countries: ['US'] },
      success_url: test ? `${SITE}/admin/?checkout=test-success` : `${SITE}/?checkout=success#order`,
      cancel_url: test ? `${SITE}/admin/?checkout=test-cancelled` : `${SITE}/?checkout=cancelled#order`,
      // The webhook rebuilds the order from this. cart: [{p: pack, m: [matcha, acai, coffee], q: qty, c: unit cents}]
      // (about 40 characters a line, so 10 lines stay under Stripe's 500-character metadata limit).
      // pack and mix keep the first line for anything that reads one box.
      metadata: {
        user_id: userId ?? '', reward_code: rewardCode, welcome_code: welcomeCode, boxes: String(boxes),
        pack: lines[0].pack, mix: JSON.stringify(lines[0].mix),
        cart: JSON.stringify(lines.map((l) => ({ p: l.pack, m: [l.mix.matcha, l.mix.acai, l.mix.coffee], q: l.qty, c: BOXES[l.pack].cents }))),
        ...(test ? { test: '1' } : {}),
      },
    });
    return reply({ url: session.url });
  } catch (err) {
    console.error('create-checkout failed', err);
    return reply({ error: 'checkout_failed' }, 500);
  }
});
