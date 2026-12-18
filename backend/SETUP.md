# normie. backend setup

Stack: GitHub Pages (site) + Supabase (accounts, email list, orders, rewards) + Stripe (payments).
Secrets live only in Supabase Edge Function secrets. The site holds only the public Supabase URL and anon key.

## 1. Supabase project
1. Create a project at supabase.com (region: US East or US Central).
2. SQL Editor: run `backend/schema.sql`.
3. Authentication > URL Configuration
   - Site URL: `https://buynormie.com`
   - Redirect URLs: `https://buynormie.com/**`, `https://www.buynormie.com/**`
4. Authentication > Sign In / Providers > Email: enabled, "Confirm email" on.
5. Authentication > Emails > SMTP: connect a sending service (Resend, Postmark, SendGrid).
   Supabase's built-in mailer only delivers to your own team's addresses and a few per hour.
6. Settings > API: copy the Project URL and the anon public key into `config.js`
   (`supabaseUrl`, `supabaseAnonKey`). Never copy the service_role key anywhere.

## 2. Stripe
No products, prices or coupons to create by hand: box prices live in
`backend/functions/create-checkout/index.ts` (`BOXES`, keep in sync with `config.js`), and the
welcome coupon (10% off once, whole first order) is created automatically on first use. Free-box
reward codes are paused: checkout ignores them and the webhook issues none (REWARDS_ON). One checkout can hold up to 10 lines, 20 of a line and 50 boxes in all.
1. Developers > API keys: copy the secret key (`sk_test_...` in test mode, `sk_live_...` once live).
2. Developers > Webhooks > Add endpoint:
   `https://<project-ref>.supabase.co/functions/v1/stripe-webhook`
   Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`.
   Copy the signing secret (`whsec_...`). Do this once in test mode and once in live mode.

## 3. Edge Functions (Supabase > Edge Functions)
- `create-checkout`: code in `backend/functions/create-checkout/index.ts`, Verify JWT OFF
  (guests can check out; the function verifies a signed-in user's token itself).
- `stripe-webhook`: code in `backend/functions/stripe-webhook/index.ts`, Verify JWT OFF
  (Stripe signs its requests; the function verifies that signature).

Secrets (Edge Functions > Secrets), entered by the account owner:
| name | value |
|---|---|
| STRIPE_SECRET_KEY | `sk_live_...` (or `sk_test_...` while testing) |
| STRIPE_WEBHOOK_SECRET | `whsec_...` from the live-mode webhook |
| STRIPE_TEST_SECRET_KEY | `sk_test_...` (admin test checkouts) |
| STRIPE_TEST_WEBHOOK_SECRET | `whsec_...` from the test-mode webhook |
| SITE_URL | `https://buynormie.com` |
| REWARDS_GOAL | `5` |

## 4. Admin dashboard (buynormie.com/admin)
1. SQL Editor: run `backend/order-notify.sql`, then the files in `backend/migrations/` in date order
   (the last one, `2026-12-14-admin.sql`, adds the admin list and dashboard functions).
2. Admins: `normieszn@gmail.com` is added by the migration. Add more with
   `insert into public.admins (email) values ('someone@example.com');`
3. Sign in at `/admin/` with the email link. Anyone not on the list sees "Not an admin" and gets no data.
4. Preview with sample data, nothing sent: `http://localhost:8080/admin/?demo` (localhost only).
5. Shipping: set an order's status, or add a tracking number (that marks it shipped). With
   "Email the customer" ticked, the customer gets "your normie. box is on its way" with a tracking
   link, from hello@buynormie.com. Uses the same `resend_api_key` Vault secret as the other emails;
   if it's missing, the order still saves and the dashboard says the email didn't go out.
   Test orders get the email too, marked [TEST], so you can check it by using your own address.

Multi-pack orders (cart): run `backend/migrations/2026-12-18-cart-orders.sql` after
`2026-12-17-cart.sql`. It adds `items`, `free_boxes` and `amount_subtotal` to orders, lists every
pack in the new-order and shipping emails, and adds `admin_create_test_cart`. Then redeploy
`create-checkout` and `stripe-webhook` from this repo. Older one-box orders keep working.

Test orders from the dashboard (one row per pack, with flavor and quantity):
- Simulated: writes an order with `is_test = true`, status `test`, and fires the new-order email
  (subject starts with "TEST"). Never counts toward revenue or rewards. Deletable from the dashboard.
- Stripe test checkout: opens Stripe in test mode. Needs `STRIPE_TEST_SECRET_KEY` and
  `STRIPE_TEST_WEBHOOK_SECRET` (see section 2, test mode). Pay with card 4242 4242 4242 4242,
  any future date, any CVC. Only works from buynormie.com.

## Security notes
- Row Level Security on every table. The browser can: add an email to the list (no read-back),
  read its own orders and reward codes after signing in. Nothing else.
- Orders are written only by `stripe-webhook` after Stripe's signature check, so they can't be faked.
- `create-checkout` only accepts requests from buynormie.com, verifies the signed-in user server-side,
  and the price comes from the server (`BOXES`), never from the browser.
- Welcome codes (10% off) apply automatically for a signed-in customer's first paid order.
- Sign-in is passwordless (email link, PKCE flow): no passwords stored or to leak.
- Content-Security-Policy meta tag limits scripts to the site itself and network calls to Supabase.
- Test everything with Stripe test keys first, then swap to live keys.
