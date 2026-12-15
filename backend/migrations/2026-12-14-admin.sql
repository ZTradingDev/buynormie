-- normie. migration 2026-12-14 (run once in Supabase > SQL Editor, after schema.sql,
-- order-notify.sql and 2026-11-12-waitlist-contact-events.sql). Safe to re-run.
-- Adds: an admin allowlist, admin-only read functions for the /admin dashboard,
--       order fulfillment (status, carrier, tracking) with a shipping email to the customer, test orders (simulated from the dashboard, or Stripe test-mode checkouts).

-- ---------- 1. admins ----------
-- Admins sign in with the same email link as customers. Access comes only from this list.
create table if not exists public.admins (
  email      text primary key check (email = lower(email)),
  created_at timestamptz not null default now()
);
alter table public.admins enable row level security;
revoke all on public.admins from anon, authenticated;
-- Add more admins here or with: insert into public.admins (email) values ('you@example.com');
insert into public.admins (email) values ('normieszn@gmail.com') on conflict do nothing;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.admins a where a.email = lower(auth.jwt() ->> 'email'))
     and auth.role() = 'authenticated';
$$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- ---------- 2. test orders and fulfillment ----------
alter table public.orders add column if not exists is_test boolean not null default false;
-- Fulfillment: new -> packed -> shipped -> delivered (or cancelled). Customers can already read
-- their own orders, so they can see their tracking number too.
alter table public.orders add column if not exists fulfillment text not null default 'new';
alter table public.orders add column if not exists carrier     text;
alter table public.orders add column if not exists tracking    text;
alter table public.orders add column if not exists shipped_at  timestamptz;
alter table public.orders add column if not exists fulfilled_by text;
alter table public.orders add column if not exists fulfillment_updated_at timestamptz;
do $$ begin
  alter table public.orders add constraint orders_fulfillment_check
    check (fulfillment in ('new', 'packed', 'shipped', 'delivered', 'cancelled'));
exception when duplicate_object then null; end $$;
create index if not exists orders_created_idx on public.orders (created_at desc);
create index if not exists orders_fulfillment_idx on public.orders (fulfillment) where not is_test;

-- ---------- 3. admin reads ----------
-- p_search matches order number, email, customer name, tracking number or payment ref.
-- p_from / p_to bound created_at (p_to is exclusive). All optional.
drop function if exists public.admin_orders(integer);
create or replace function public.admin_orders(p_limit integer default 200, p_search text default null,
                                               p_from timestamptz default null, p_to timestamptz default null)
returns setof public.orders
language plpgsql
stable
security definer
set search_path = public
as $$
declare q text := nullif(lower(trim(coalesce(p_search, ''))), '');
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  return query
    select * from public.orders o
    where (p_from is null or o.created_at >= p_from)
      and (p_to is null or o.created_at < p_to)
      and (q is null
           or o.id::text = ltrim(q, '#')
           or position(q in o.email) > 0
           or position(q in lower(coalesce(o.customer_name, ''))) > 0
           or position(q in lower(coalesce(o.tracking, ''))) > 0
           or position(q in lower(o.stripe_session_id)) > 0)
    order by o.created_at desc
    limit least(greatest(p_limit, 1), 2000);
end;
$$;
revoke all on function public.admin_orders(integer, text, timestamptz, timestamptz) from public, anon;
grant execute on function public.admin_orders(integer, text, timestamptz, timestamptz) to authenticated;

drop function if exists public.admin_reservations(integer);
create or replace function public.admin_reservations(p_limit integer default 200, p_search text default null,
                                                     p_from timestamptz default null, p_to timestamptz default null)
returns table (email text, box_pack text, box_mix jsonb, source text, reserved_at timestamptz, created_at timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
declare q text := nullif(lower(trim(coalesce(p_search, ''))), '');
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  return query
    select s.email, s.box_pack, s.box_mix, s.source, s.reserved_at, s.created_at
    from public.subscribers s
    where s.unsubscribed_at is null and (s.reserved_at is not null or s.source like 'box:%')
      and (p_from is null or coalesce(s.reserved_at, s.created_at) >= p_from)
      and (p_to is null or coalesce(s.reserved_at, s.created_at) < p_to)
      and (q is null or position(q in s.email) > 0)
    order by coalesce(s.reserved_at, s.created_at) desc
    limit least(greatest(p_limit, 1), 2000);
end;
$$;
revoke all on function public.admin_reservations(integer, text, timestamptz, timestamptz) from public, anon;
grant execute on function public.admin_reservations(integer, text, timestamptz, timestamptz) to authenticated;

drop function if exists public.admin_stats();
create or replace function public.admin_stats()
returns table (orders integer, revenue_cents bigint, boxes integer, to_ship integer, test_orders integer,
               subscribers integer, reservations integer, open_messages integer)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  return query select
    (select count(*)::int from public.orders where not is_test and status = 'paid'),
    (select coalesce(sum(amount_total), 0)::bigint from public.orders where not is_test and status = 'paid'),
    (select coalesce(sum(boxes), 0)::int from public.orders where not is_test and status = 'paid'),
    (select count(*)::int from public.orders where not is_test and status = 'paid' and fulfillment in ('new', 'packed')),
    (select count(*)::int from public.orders where is_test),
    (select count(*)::int from public.subscribers where unsubscribed_at is null),
    (select count(*)::int from public.subscribers where unsubscribed_at is null and (reserved_at is not null or source like 'box:%')),
    (select count(*)::int from public.contact_messages where handled_at is null);
end;
$$;
revoke all on function public.admin_stats() from public, anon;
grant execute on function public.admin_stats() to authenticated;

-- ---------- 3b. shipping email to the customer ----------
-- Sent through Resend with the same Vault secret as the other emails (resend_api_key).
-- Needs html_esc() from order-notify.sql. Returns true if the email was queued.
alter table public.orders add column if not exists ship_emailed_at timestamptz;
alter table public.orders add column if not exists ship_emailed_tracking text;

create or replace function public.tracking_url(p_carrier text, p_tracking text)
returns text language sql immutable as $$
  select case p_carrier
    when 'USPS'  then 'https://tools.usps.com/go/TrackConfirmAction?tLabels=' || p_tracking
    when 'UPS'   then 'https://www.ups.com/track?tracknum=' || p_tracking
    when 'FedEx' then 'https://www.fedex.com/fedextrack/?trknbr=' || p_tracking
    when 'DHL'   then 'https://www.dhl.com/us-en/home/tracking.html?tracking-id=' || p_tracking
  end;
$$;

create or replace function public.send_shipping_email(o public.orders)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  k text;
  v_first text := nullif(split_part(trim(coalesce(o.customer_name, '')), ' ', 1), '');
  box text;
  mix text;
  addr text;
  url text := public.tracking_url(o.carrier, o.tracking);
  subject text;
  html text;
  plain text;
begin
  if o.tracking is null or o.email is null then return false; end if;
  select decrypted_secret into k from vault.decrypted_secrets where name = 'resend_api_key' limit 1;
  if k is null or k = '' then return false; end if;

  box := coalesce(nullif(regexp_replace(coalesce(o.pack_name, ''), '^TEST · ', ''), ''), o.pack_size::text || '-pack', 'your normie. box');
  mix := case when o.mix is null then null else
           concat_ws(', ',
             nullif(coalesce((o.mix ->> 'matcha')::int, 0) || ' matcha', '0 matcha'),
             nullif(coalesce((o.mix ->> 'acai')::int, 0)   || ' açaí', '0 açaí'),
             nullif(coalesce((o.mix ->> 'coffee')::int, 0) || ' tiramisu coffee', '0 tiramisu coffee')) end;
  addr := case when o.shipping is null then null
               else concat_ws(', ', nullif(o.shipping ->> 'line1', ''), nullif(o.shipping ->> 'line2', ''),
                              nullif(o.shipping ->> 'city', ''),
                              nullif(trim(concat_ws(' ', o.shipping ->> 'state', o.shipping ->> 'postal_code')), '')) end;
  subject := case when o.is_test then '[TEST] ' else '' end || 'your normie. box is on its way';

  html := format($h$<div style="background:#f6f1e8;padding:40px 16px;font-family:Helvetica,Arial,sans-serif;color:#304236">
  <div style="max-width:480px;margin:0 auto;background:#fbf8f2;border:1px solid #e3dccf;border-radius:20px;padding:36px 32px">
    <p style="margin:0 0 28px;font-size:28px;font-weight:700;letter-spacing:-1px">normie.</p>
    %s
    <h1 style="margin:0 0 12px;font-size:26px;font-weight:400;letter-spacing:-0.5px;line-height:1.15">your box is on its way%s.</h1>
    <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:#5d6a5f">Order #%s just shipped. Here's how to follow it.</p>
    <div style="border:1px solid #e3dccf;border-radius:14px;padding:18px 20px;margin:0 0 24px">
      <p style="margin:0 0 4px;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#5d6a5f">%s tracking</p>
      <p style="margin:0;font-size:18px;font-weight:700;letter-spacing:.5px;word-break:break-all">%s</p>
    </div>
    %s
    <table style="width:100%%;border-collapse:collapse;font-size:15px;line-height:1.5;margin:0 0 8px">
      <tr><td style="padding:6px 0;color:#5d6a5f;width:90px;vertical-align:top">Box</td><td style="padding:6px 0">%s%s</td></tr>
      %s
    </table>
    <p style="margin:24px 0 0;font-size:13px;line-height:1.5;color:#7d877e">Questions about your order? Just reply to this email.</p>
  </div>
  <p style="max-width:480px;margin:18px auto 0;text-align:center;font-size:12px;color:#7d877e">normie. · a little ritual. all yours. · buynormie.com</p>
</div>$h$,
    case when o.is_test then '<p style="margin:0 0 16px;padding:8px 12px;border-radius:10px;background:#efe2cf;font-size:13px">Test order. Nothing was charged and nothing is shipping.</p>' else '' end,
    case when v_first is null then '' else ', ' || html_esc(lower(v_first)) end,
    o.id,
    html_esc(coalesce(o.carrier, 'your')),
    html_esc(o.tracking),
    case when url is null then '' else format('<a href="%s" style="display:inline-block;background:#304236;color:#f6f1e8;text-decoration:none;font-size:15px;padding:14px 28px;border-radius:100px;margin:0 0 24px">track your box</a>', html_esc(url)) end,
    html_esc(box),
    case when mix is null then '' else '<br><span style="color:#5d6a5f;font-size:14px">' || html_esc(mix) || '</span>' end,
    case when addr is null then '' else '<tr><td style="padding:6px 0;color:#5d6a5f;vertical-align:top">Ship to</td><td style="padding:6px 0">' || html_esc(addr) || '</td></tr>' end);

  plain := concat_ws(E'\n',
    case when o.is_test then E'TEST ORDER. Nothing was charged and nothing is shipping.\n' end,
    'your box is on its way' || coalesce(', ' || lower(v_first), '') || '.',
    '',
    'Order #' || o.id || ' just shipped.',
    coalesce(o.carrier, 'Tracking') || ' tracking: ' || o.tracking,
    case when url is not null then 'Track it: ' || url end,
    '',
    'Box: ' || box || coalesce(' (' || mix || ')', ''),
    case when addr is not null then 'Ship to: ' || addr end,
    '',
    'Questions about your order? Just reply to this email.',
    '',
    'normie. a little ritual. all yours. buynormie.com');

  perform net.http_post(
    url := 'https://api.resend.com/emails',
    body := jsonb_build_object(
      'from', 'normie <hello@buynormie.com>',
      'to', jsonb_build_array(o.email),
      'reply_to', 'hello@buynormie.com',
      'subject', subject,
      'html', html,
      'text', plain),
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || k,
      'Content-Type', 'application/json',
      -- one email per order, tracking number and send time, so an intentional resend goes out
      'Idempotency-Key', 'ship-' || o.id || '-' || md5(o.tracking || clock_timestamp()::text))
  );
  update public.orders set ship_emailed_at = now(), ship_emailed_tracking = o.tracking where id = o.id;
  return true;
end;
$$;
revoke all on function public.send_shipping_email(public.orders) from public, anon, authenticated;

-- ---------- 3c. fulfillment updates ----------
-- Changes only the fulfillment fields. Adding a tracking number to a new or packed order marks it shipped.
-- p_notify: email the customer their tracking (only when the order is shipped with a tracking number).
-- A failed email never blocks the update.
drop function if exists public.admin_update_fulfillment(bigint, text, text, text);
create or replace function public.admin_update_fulfillment(p_id bigint, p_fulfillment text,
                                                           p_carrier text default null, p_tracking text default null,
                                                           p_notify boolean default false)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_carrier  text := nullif(left(trim(coalesce(p_carrier, '')), 20), '');
  v_tracking text := nullif(left(regexp_replace(coalesce(p_tracking, ''), '\s+', '', 'g'), 60), '');
  v_status   text := p_fulfillment;
  v_row public.orders;
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  if v_status is null or v_status not in ('new', 'packed', 'shipped', 'delivered', 'cancelled') then
    raise exception 'invalid fulfillment' using errcode = '22023';
  end if;
  if v_tracking is not null and v_tracking !~ '^[A-Za-z0-9-]{4,60}$' then
    raise exception 'invalid tracking number' using errcode = '22023';
  end if;
  if v_tracking is not null and v_status in ('new', 'packed') then v_status := 'shipped'; end if;
  update public.orders o
     set fulfillment = v_status,
         carrier = v_carrier,
         tracking = v_tracking,
         shipped_at = case when v_status in ('shipped', 'delivered') then coalesce(o.shipped_at, now()) else null end,
         fulfilled_by = lower(auth.jwt() ->> 'email'),
         fulfillment_updated_at = now()
   where o.id = p_id
  returning * into v_row;
  if v_row.id is null then raise exception 'order not found' using errcode = 'P0002'; end if;

  if p_notify and v_row.fulfillment = 'shipped' and v_row.tracking is not null then
    begin
      if public.send_shipping_email(v_row) then
        select * into v_row from public.orders where id = p_id;
      end if;
    exception when others then
      raise warning 'shipping email failed for %: %', p_id, sqlerrm;
    end;
  end if;
  return v_row;
end;
$$;
revoke all on function public.admin_update_fulfillment(bigint, text, text, text, boolean) from public, anon;
grant execute on function public.admin_update_fulfillment(bigint, text, text, text, boolean) to authenticated;

-- ---------- 4. simulated test order ----------
-- Writes a row flagged is_test with status 'test', so it never counts toward revenue or rewards
-- (my_rewards only counts status 'paid'). The new-order email still fires, so the whole
-- notification path gets exercised; its subject and box line start with "TEST".
create or replace function public.admin_create_test_order(p_email text, p_pack text, p_mix jsonb, p_amount_cents integer default 0)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(trim(coalesce(nullif(p_email, ''), auth.jwt() ->> 'email')));
  v_size int;
  v_m int; v_a int; v_c int;
  v_label text;
  v_row public.orders;
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  if v_email is null or length(v_email) > 254 or v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'invalid email' using errcode = '22023';
  end if;
  v_size := case p_pack when 'special' then 12 when '12' then 12 when '6' then 6 else null end;
  if v_size is null then raise exception 'invalid pack' using errcode = '22023'; end if;
  v_m := coalesce((p_mix ->> 'matcha')::int, 0);
  v_a := coalesce((p_mix ->> 'acai')::int, 0);
  v_c := coalesce((p_mix ->> 'coffee')::int, 0);
  if least(v_m, v_a, v_c) < 0 or v_m + v_a + v_c <> v_size then
    raise exception 'invalid mix' using errcode = '22023';
  end if;
  if p_amount_cents is null or p_amount_cents < 0 or p_amount_cents > 100000 then
    raise exception 'invalid amount' using errcode = '22023';
  end if;
  v_label := case p_pack when 'special' then 'the normie special' else p_pack || '-pack' end;

  insert into public.orders (stripe_session_id, email, boxes, amount_total, currency, free_box, status, is_test,
                             pack_size, pack_name, mix, customer_name, shipping)
  values ('test_' || replace(gen_random_uuid()::text, '-', ''), v_email, 1, p_amount_cents, 'usd', false, 'test', true,
          v_size, 'TEST · ' || v_label, jsonb_build_object('matcha', v_m, 'acai', v_a, 'coffee', v_c),
          'Test Customer',
          jsonb_build_object('line1', '123 Test St', 'city', 'Austin', 'state', 'TX', 'postal_code', '78701', 'country', 'US'))
  returning * into v_row;
  return v_row;
end;
$$;
revoke all on function public.admin_create_test_order(text, text, jsonb, integer) from public, anon;
grant execute on function public.admin_create_test_order(text, text, jsonb, integer) to authenticated;

-- Only test orders can be deleted from the dashboard. Real orders are never deletable here.
create or replace function public.admin_delete_test_order(p_id bigint)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare n int;
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  delete from public.orders where id = p_id and is_test;
  get diagnostics n = row_count;
  return n > 0;
end;
$$;
revoke all on function public.admin_delete_test_order(bigint) from public, anon;
grant execute on function public.admin_delete_test_order(bigint) to authenticated;
