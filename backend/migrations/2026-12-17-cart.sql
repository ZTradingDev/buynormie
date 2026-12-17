-- normie. migration 2026-12-17 (run once in Supabase > SQL Editor). Safe to re-run.
-- The cart page can hold several packs with quantities (2 × 6-pack of matcha, 1 × 12-pack of açaí, ...).
-- reserve_cart saves the whole cart with the reservation. Until this runs, the site falls back to
-- reserve_box, which keeps only one box per email.

alter table public.subscribers add column if not exists box_cart jsonb;  -- [{"pack":"6","mix":{...},"qty":2}, ...]

-- p_items: up to 10 lines of {"pack": "6"|"12"|"special", "mix": {"matcha":n,"acai":n,"coffee":n}, "qty": 1..20},
-- at most 50 boxes in all. Each line is checked the same way as reserve_box.
create or replace function public.reserve_cart(p_email text, p_items jsonb, p_source text default 'cart')
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(trim(p_email));
  v_item jsonb;
  v_clean jsonb := '[]'::jsonb;
  v_pack text; v_size int; v_qty int; v_total int := 0;
  v_m int; v_a int; v_c int;
begin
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
    v_qty := (v_item ->> 'qty')::int;
    if v_qty is null or v_qty not between 1 and 20 then raise exception 'invalid qty' using errcode = '22023'; end if;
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
    v_total := v_total + v_qty;
    v_clean := v_clean || jsonb_build_array(jsonb_build_object(
      'pack', v_pack, 'qty', v_qty, 'mix', jsonb_build_object('matcha', v_m, 'acai', v_a, 'coffee', v_c)));
  end loop;
  if v_total > 50 then raise exception 'invalid cart' using errcode = '22023'; end if;

  -- box_pack / box_mix keep the first line, so the admin list and anything reading one box still work.
  insert into public.subscribers (email, source, box_pack, box_mix, box_cart, reserved_at)
  values (v_email, left(coalesce(p_source, 'cart'), 40), v_clean -> 0 ->> 'pack', v_clean -> 0 -> 'mix', v_clean, now())
  on conflict (email) do update
     set box_pack = excluded.box_pack, box_mix = excluded.box_mix, box_cart = excluded.box_cart,
         reserved_at = excluded.reserved_at, unsubscribed_at = null;
end;
$$;
revoke all on function public.reserve_cart(text, jsonb, text) from public;
grant execute on function public.reserve_cart(text, jsonb, text) to anon, authenticated;
