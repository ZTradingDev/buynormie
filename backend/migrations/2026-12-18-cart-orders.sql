-- normie. migration 2026-12-18 (run once in Supabase > SQL Editor, after 2026-12-17-cart.sql). Safe to re-run.
-- Orders with several packs: Stripe checkout charges every cart line (create-checkout), the webhook saves
-- each line in orders.items, and the new-order email, the shipping email, the admin list and the
-- admin test orders all show every line with its quantity.

-- ---------- 1. order lines ----------
-- items: [{"pack":"6","qty":1,"mix":{"matcha":6,"acai":0,"coffee":0},"unit_cents":1799,"label":"6-pack of matcha"}, ...]
alter table public.orders add column if not exists items           jsonb;
-- Boxes in the order that a reward paid for (0 or 1). They don't earn stamps.
alter table public.orders add column if not exists free_boxes      integer not null default 0;
-- Before discounts, in cents.
alter table public.orders add column if not exists amount_subtotal integer;

-- Every line of an order, for the emails. Orders from before this migration have no items:
-- they come back as one line built from pack_name and mix.
create or replace function public.order_lines(o public.orders)
returns table (qty integer, label text, detail text, unit_cents integer)
language sql
stable
set search_path = public
as $$
  with lines as (
    select greatest(1, coalesce((i ->> 'qty')::int, 1)) as qty,
           coalesce(nullif(i ->> 'label', ''), (i ->> 'pack') || '-pack') as label,
           i -> 'mix' as mix,
           coalesce((i ->> 'unit_cents')::int, 0) as unit_cents,
           n
    from jsonb_array_elements(case when jsonb_typeof(o.items) = 'array' then o.items else '[]'::jsonb end)
         with ordinality as t(i, n)
    union all
    select 1, coalesce(nullif(regexp_replace(coalesce(o.pack_name, ''), '^TEST · ', ''), ''), o.pack_size::text || '-pack', 'box'),
           o.mix, coalesce(o.amount_subtotal, o.amount_total, 0), 1
    where o.items is null or jsonb_typeof(o.items) <> 'array' or jsonb_array_length(o.items) = 0
  )
  select qty, label,
         -- a one-flavor pack already names its flavor in the label
         case when mix is null or label like '% of %' then null else concat_ws(', ',
           nullif(coalesce((mix ->> 'matcha')::int, 0) || ' matcha', '0 matcha'),
           nullif(coalesce((mix ->> 'acai')::int, 0)   || ' açaí', '0 açaí'),
           nullif(coalesce((mix ->> 'coffee')::int, 0) || ' tiramisu coffee', '0 tiramisu coffee')) end,
         unit_cents
  from lines order by n;
$$;
revoke all on function public.order_lines(public.orders) from public, anon, authenticated;

create or replace function public.cents_text(c bigint, cur text default 'usd')
returns text language sql immutable as $$
  select '$' || to_char(coalesce(c, 0) / 100.0, 'FM999990.00') || case when lower(coalesce(cur, 'usd')) = 'usd' then '' else ' ' || upper(cur) end;
$$;

-- ---------- 2. new-order email to the team (replaces the one in order-notify.sql) ----------
create or replace function public.send_order_email(o public.orders)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  k text;
  to_addr constant text := 'normieszn@gmail.com';
  r record;
  subtotal bigint := 0;
  discount bigint;
  total text;
  title text;
  rows_html text := '';
  rows_text text := '';
  addr text;
  html text;
  plain text;
begin
  select decrypted_secret into k from vault.decrypted_secrets where name = 'resend_api_key' limit 1;
  if k is null or k = '' then return; end if;

  for r in select * from public.order_lines(o) loop
    subtotal := subtotal + r.qty * r.unit_cents;
    rows_html := rows_html || format(
      '<tr><td style="padding:8px 0;border-top:1px solid #e3dccf;vertical-align:top"><strong>%s × %s</strong>%s</td>'
      '<td style="padding:8px 0;border-top:1px solid #e3dccf;text-align:right;vertical-align:top;white-space:nowrap">%s</td></tr>',
      r.qty, html_esc(r.label),
      case when r.detail is null then '' else '<br><span style="color:#5d6a5f;font-size:13px">' || html_esc(r.detail) || '</span>' end,
      case when r.unit_cents > 0 then cents_text(r.qty * r.unit_cents, o.currency)
           || case when r.qty > 1 then '<br><span style="color:#5d6a5f;font-size:13px">' || cents_text(r.unit_cents, o.currency) || ' each</span>' else '' end
           else '' end);
    rows_text := rows_text || format(E'  %s × %s%s%s\n', r.qty, r.label,
      coalesce(' (' || r.detail || ')', ''),
      case when r.unit_cents > 0 then ' · ' || cents_text(r.qty * r.unit_cents, o.currency) else '' end);
  end loop;
  subtotal := coalesce(o.amount_subtotal, nullif(subtotal, 0), o.amount_total);
  discount := greatest(0, subtotal - coalesce(o.amount_total, 0));

  total := case when o.free_box then 'free box (reward)' else cents_text(o.amount_total, o.currency) end;
  title := case when o.boxes > 1 then o.boxes || ' boxes'
                else coalesce(nullif(o.pack_name, ''), o.pack_size::text || '-pack', 'order') end;
  addr := case when o.shipping is null then 'not provided'
               else concat_ws(', ', nullif(o.shipping ->> 'line1', ''), nullif(o.shipping ->> 'line2', ''),
                              nullif(o.shipping ->> 'city', ''),
                              nullif(trim(concat_ws(' ', o.shipping ->> 'state', o.shipping ->> 'postal_code')), ''),
                              nullif(o.shipping ->> 'country', '')) end;

  html := format($h$<div style="font-family:Helvetica,Arial,sans-serif;color:#304236;background:#f6f1e8;padding:28px 14px">
  <div style="max-width:520px;margin:0 auto;background:#fbf8f2;border:1px solid #e3dccf;border-radius:16px;padding:28px">
    <p style="margin:0 0 4px;font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#5d6a5f">new order%s</p>
    <h1 style="margin:0 0 20px;font-size:24px;font-weight:600">#%s · %s</h1>
    <table style="width:100%%;border-collapse:collapse;font-size:15px;line-height:1.45;margin:0 0 6px">
      %s
      <tr><td style="padding:8px 0;border-top:1px solid #e3dccf;color:#5d6a5f">Subtotal</td><td style="padding:8px 0;border-top:1px solid #e3dccf;text-align:right">%s</td></tr>
      %s
      <tr><td style="padding:4px 0 8px;font-weight:600">Total</td><td style="padding:4px 0 8px;text-align:right;font-weight:600">%s</td></tr>
    </table>
    <table style="width:100%%;border-collapse:collapse;font-size:15px;line-height:1.5">
      <tr><td style="padding:6px 0;color:#5d6a5f;width:120px">Customer</td><td style="padding:6px 0">%s</td></tr>
      <tr><td style="padding:6px 0;color:#5d6a5f">Email</td><td style="padding:6px 0">%s</td></tr>
      <tr><td style="padding:6px 0;color:#5d6a5f">Ship to</td><td style="padding:6px 0">%s</td></tr>
      <tr><td style="padding:6px 0;color:#5d6a5f">Status</td><td style="padding:6px 0">%s</td></tr>
      <tr><td style="padding:6px 0;color:#5d6a5f">Placed</td><td style="padding:6px 0">%s</td></tr>
      <tr><td style="padding:6px 0;color:#5d6a5f">Payment ref</td><td style="padding:6px 0;font-size:13px">%s</td></tr>
    </table>
    <p style="margin:20px 0 0;font-size:13px;color:#7d877e">Reply to this email to reach the customer.</p>
  </div>
</div>$h$,
    case when o.is_test then ' · test' else '' end,
    o.id, html_esc(title), rows_html, html_esc(cents_text(subtotal, o.currency)),
    case when discount > 0 then format('<tr><td style="padding:4px 0;color:#5d6a5f">Discount</td><td style="padding:4px 0;text-align:right">-%s</td></tr>', html_esc(cents_text(discount, o.currency))) else '' end,
    html_esc(total),
    html_esc(coalesce(nullif(o.customer_name, ''), '-')), html_esc(o.email), html_esc(addr), html_esc(o.status),
    to_char(o.created_at at time zone 'America/Chicago', 'Mon DD, YYYY HH12:MI AM') || ' CT', html_esc(o.stripe_session_id));

  plain := format(E'New order #%s\n\nItems:\n%sSubtotal: %s\n%sTotal: %s\n\nCustomer: %s\nEmail: %s\nShip to: %s\nStatus: %s\nPlaced: %s CT\nPayment ref: %s\n\nReply to this email to reach the customer.',
    o.id, rows_text, cents_text(subtotal, o.currency),
    case when discount > 0 then 'Discount: -' || cents_text(discount, o.currency) || E'\n' else '' end,
    total, coalesce(nullif(o.customer_name, ''), '-'), o.email, addr, o.status,
    to_char(o.created_at at time zone 'America/Chicago', 'Mon DD, YYYY HH12:MI AM'), o.stripe_session_id);

  perform net.http_post(
    url := 'https://api.resend.com/emails',
    body := jsonb_build_object(
      'from', 'normie orders <orders@buynormie.com>',
      'to', jsonb_build_array(to_addr),
      'reply_to', o.email,
      'subject', format('%snew order #%s · %s · %s', case when o.is_test then '[TEST] ' else '' end, o.id,
                        regexp_replace(title, '^TEST · ', ''), total),
      'html', html,
      'text', plain),
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || k,
      'Content-Type', 'application/json',
      'Idempotency-Key', 'order-' || o.id::text)
  );
end;
$$;
revoke all on function public.send_order_email(public.orders) from public, anon, authenticated;

-- ---------- 3. shipping email to the customer: list every box ----------
-- Same email as 2026-12-14-admin.sql, with one line per box in place of the single Box line.
create or replace function public.send_shipping_email(o public.orders)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  k text;
  v_first text := nullif(split_part(trim(coalesce(o.customer_name, '')), ' ', 1), '');
  r record;
  boxes_html text := '';
  boxes_text text := '';
  addr text;
  url text := public.tracking_url(o.carrier, o.tracking);
  subject text;
  html text;
  plain text;
begin
  if o.tracking is null or o.email is null then return false; end if;
  select decrypted_secret into k from vault.decrypted_secrets where name = 'resend_api_key' limit 1;
  if k is null or k = '' then return false; end if;

  for r in select * from public.order_lines(o) loop
    boxes_html := boxes_html || '<div style="margin:0 0 6px">' || r.qty || ' × ' || html_esc(r.label)
      || case when r.detail is null then '' else '<br><span style="color:#5d6a5f;font-size:14px">' || html_esc(r.detail) || '</span>' end || '</div>';
    boxes_text := boxes_text || E'\n  ' || r.qty || ' × ' || r.label || coalesce(' (' || r.detail || ')', '');
  end loop;
  addr := case when o.shipping is null then null
               else concat_ws(', ', nullif(o.shipping ->> 'line1', ''), nullif(o.shipping ->> 'line2', ''),
                              nullif(o.shipping ->> 'city', ''),
                              nullif(trim(concat_ws(' ', o.shipping ->> 'state', o.shipping ->> 'postal_code')), '')) end;
  subject := case when o.is_test then '[TEST] ' else '' end
             || case when o.boxes > 1 then 'your normie. boxes are on their way' else 'your normie. box is on its way' end;

  html := format($h$<div style="background:#f6f1e8;padding:40px 16px;font-family:Helvetica,Arial,sans-serif;color:#304236">
  <div style="max-width:480px;margin:0 auto;background:#fbf8f2;border:1px solid #e3dccf;border-radius:20px;padding:36px 32px">
    <p style="margin:0 0 28px;font-size:28px;font-weight:700;letter-spacing:-1px">normie.</p>
    %s
    <h1 style="margin:0 0 12px;font-size:26px;font-weight:400;letter-spacing:-0.5px;line-height:1.15">%s%s.</h1>
    <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:#5d6a5f">Order #%s just shipped. Here's how to follow it.</p>
    <div style="border:1px solid #e3dccf;border-radius:14px;padding:18px 20px;margin:0 0 24px">
      <p style="margin:0 0 4px;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#5d6a5f">%s tracking</p>
      <p style="margin:0;font-size:18px;font-weight:700;letter-spacing:.5px;word-break:break-all">%s</p>
    </div>
    %s
    <table style="width:100%%;border-collapse:collapse;font-size:15px;line-height:1.5;margin:0 0 8px">
      <tr><td style="padding:6px 0;color:#5d6a5f;width:90px;vertical-align:top">%s</td><td style="padding:6px 0">%s</td></tr>
      %s
    </table>
    <p style="margin:24px 0 0;font-size:13px;line-height:1.5;color:#7d877e">Questions about your order? Just reply to this email.</p>
  </div>
  <p style="max-width:480px;margin:18px auto 0;text-align:center;font-size:12px;color:#7d877e">normie. · a little ritual. all yours. · buynormie.com</p>
</div>$h$,
    case when o.is_test then '<p style="margin:0 0 16px;padding:8px 12px;border-radius:10px;background:#efe2cf;font-size:13px">Test order. Nothing was charged and nothing is shipping.</p>' else '' end,
    case when o.boxes > 1 then 'your boxes are on their way' else 'your box is on its way' end,
    case when v_first is null then '' else ', ' || html_esc(lower(v_first)) end,
    o.id,
    html_esc(coalesce(o.carrier, 'your')),
    html_esc(o.tracking),
    case when url is null then '' else format('<a href="%s" style="display:inline-block;background:#304236;color:#f6f1e8;text-decoration:none;font-size:15px;padding:14px 28px;border-radius:100px;margin:0 0 24px">track your %s</a>', html_esc(url), case when o.boxes > 1 then 'boxes' else 'box' end) end,
    case when o.boxes > 1 then 'Boxes' else 'Box' end,
    boxes_html,
    case when addr is null then '' else '<tr><td style="padding:6px 0;color:#5d6a5f;vertical-align:top">Ship to</td><td style="padding:6px 0">' || html_esc(addr) || '</td></tr>' end);

  plain := concat_ws(E'\n',
    case when o.is_test then E'TEST ORDER. Nothing was charged and nothing is shipping.\n' end,
    case when o.boxes > 1 then 'your boxes are on their way' else 'your box is on its way' end || coalesce(', ' || lower(v_first), '') || '.',
    '',
    'Order #' || o.id || ' just shipped.',
    coalesce(o.carrier, 'Tracking') || ' tracking: ' || o.tracking,
    case when url is not null then 'Track it: ' || url end,
    '',
    case when o.boxes > 1 then 'Boxes:' else 'Box:' end || boxes_text,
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
      'Idempotency-Key', 'ship-' || o.id || '-' || md5(o.tracking || clock_timestamp()::text))
  );
  update public.orders set ship_emailed_at = now(), ship_emailed_tracking = o.tracking where id = o.id;
  return true;
end;
$$;
revoke all on function public.send_shipping_email(public.orders) from public, anon, authenticated;

-- ---------- 4. rewards: a box a reward paid for earns no stamp ----------
create or replace function public.my_rewards(p_goal integer default 5)
returns table (paid_boxes integer, stamps integer, free_boxes_earned integer, open_code text)
language sql
stable
security definer
set search_path = public
as $$
  with me as (select lower(auth.jwt() ->> 'email') as email),
  b as (
    select coalesce(sum(greatest(0, o.boxes - coalesce(o.free_boxes, 0))) filter (where not o.free_box), 0)::int as paid
    from public.orders o, me where o.email = me.email and o.status = 'paid'
  )
  select b.paid,
         (b.paid % greatest(p_goal, 1))::int,
         (b.paid / greatest(p_goal, 1))::int,
         (select rc.code from public.reward_codes rc, me
           where rc.email = me.email and rc.redeemed_at is null
           order by rc.created_at limit 1)
  from b
  where (select email from me) is not null;
$$;
revoke all on function public.my_rewards(integer) from public, anon;
grant execute on function public.my_rewards(integer) to authenticated;

-- ---------- 5. admin test orders with several lines ----------
-- p_items: [{"pack":"6","mix":{"matcha":6,"acai":0,"coffee":0},"qty":1}, ...], checked like reserve_cart.
-- p_amount_cents: null charges the cart's own prices (6-pack $17.99, 12-pack and special $34.99).
create or replace function public.admin_create_test_cart(p_email text, p_items jsonb, p_amount_cents integer default null)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(trim(coalesce(nullif(p_email, ''), auth.jwt() ->> 'email')));
  v_item jsonb;
  v_items jsonb := '[]'::jsonb;
  v_pack text; v_size int; v_qty int; v_cents int; v_boxes int := 0; v_sub int := 0;
  v_m int; v_a int; v_c int;
  v_label text;
  v_row public.orders;
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  if v_email is null or length(v_email) > 254 or v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'invalid email' using errcode = '22023';
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) not between 1 and 10 then
    raise exception 'invalid cart' using errcode = '22023';
  end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    v_pack := v_item ->> 'pack';
    v_size := case v_pack when 'special' then 12 when '12' then 12 when '6' then 6 else null end;
    if v_size is null then raise exception 'invalid pack' using errcode = '22023'; end if;
    v_qty := coalesce((v_item ->> 'qty')::int, 1);
    if v_qty not between 1 and 20 then raise exception 'invalid qty' using errcode = '22023'; end if;
    v_m := coalesce((v_item -> 'mix' ->> 'matcha')::int, 0);
    v_a := coalesce((v_item -> 'mix' ->> 'acai')::int, 0);
    v_c := coalesce((v_item -> 'mix' ->> 'coffee')::int, 0);
    if least(v_m, v_a, v_c) < 0 or v_m + v_a + v_c <> v_size then
      raise exception 'invalid mix' using errcode = '22023';
    end if;
    if v_pack in ('6', '12')
       and not (v_m = v_size / 3 and v_a = v_size / 3 and v_c = v_size / 3)
       and v_size not in (v_m, v_a, v_c) then
      raise exception 'invalid mix' using errcode = '22023';
    end if;
    v_cents := case v_pack when '6' then 1799 else 3499 end;
    v_label := case when v_pack = 'special' then 'the normie special'
                    else v_pack || '-pack' || case when v_m = v_size then ' of matcha' when v_a = v_size then ' of açaí'
                                                   when v_c = v_size then ' of tiramisu coffee' else '' end end;
    v_boxes := v_boxes + v_qty;
    v_sub := v_sub + v_qty * v_cents;
    v_items := v_items || jsonb_build_array(jsonb_build_object('pack', v_pack, 'qty', v_qty,
      'mix', jsonb_build_object('matcha', v_m, 'acai', v_a, 'coffee', v_c), 'unit_cents', v_cents, 'label', v_label));
  end loop;
  if v_boxes > 50 then raise exception 'invalid cart' using errcode = '22023'; end if;
  if p_amount_cents is not null and (p_amount_cents < 0 or p_amount_cents > 100000) then
    raise exception 'invalid amount' using errcode = '22023';
  end if;

  insert into public.orders (stripe_session_id, email, boxes, items, amount_subtotal, amount_total, currency, free_box, status, is_test,
                             pack_size, pack_name, mix, customer_name, shipping)
  values ('test_' || replace(gen_random_uuid()::text, '-', ''), v_email, v_boxes, v_items, v_sub, coalesce(p_amount_cents, v_sub),
          'usd', false, 'test', true,
          case when jsonb_array_length(v_items) = 1 then (case v_items -> 0 ->> 'pack' when '6' then 6 else 12 end) end,
          'TEST · ' || case when v_boxes = 1 then v_items -> 0 ->> 'label'
                            when jsonb_array_length(v_items) = 1 then v_boxes || ' × ' || (v_items -> 0 ->> 'label')
                            else v_boxes || ' boxes' end,
          case when jsonb_array_length(v_items) = 1 then v_items -> 0 -> 'mix' end,
          'Test Customer',
          jsonb_build_object('line1', '123 Test St', 'city', 'Austin', 'state', 'TX', 'postal_code', '78701', 'country', 'US'))
  returning * into v_row;
  return v_row;
end;
$$;
revoke all on function public.admin_create_test_cart(text, jsonb, integer) from public, anon;
grant execute on function public.admin_create_test_cart(text, jsonb, integer) to authenticated;
