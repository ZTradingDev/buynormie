-- normie. migration 2026-12-16 (run once in Supabase > SQL Editor)
-- Lets the 6-pack and 12-pack be one flavor only (e.g. a 6-pack of matcha),
-- as well as the even split of all three. Safe to re-run.

-- p_pack: 'special' | '6' | '12'. p_mix: {"matcha":n,"acai":n,"coffee":n}, must add up to the pack size.
-- '6' and '12' are an even split or all one flavor; 'special' is any mix of 12.
create or replace function public.reserve_box(p_email text, p_pack text, p_mix jsonb, p_source text default 'box')
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(trim(p_email));
  v_size  int;
  v_m int; v_a int; v_c int;
begin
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
  -- the 6-pack and 12-pack are set boxes: an even split, or every stick one flavor
  if p_pack in ('6', '12')
     and not (v_m = v_size / 3 and v_a = v_size / 3 and v_c = v_size / 3)
     and v_size not in (v_m, v_a, v_c) then
    raise exception 'invalid mix' using errcode = '22023';
  end if;
  insert into public.subscribers (email, source, box_pack, box_mix, reserved_at)
  values (v_email, left(coalesce(p_source, 'box'), 40), p_pack,
          jsonb_build_object('matcha', v_m, 'acai', v_a, 'coffee', v_c), now())
  on conflict (email) do update
     set box_pack = excluded.box_pack, box_mix = excluded.box_mix,
         reserved_at = excluded.reserved_at, unsubscribed_at = null;
end;
$$;
revoke all on function public.reserve_box(text, text, jsonb, text) from public;
grant execute on function public.reserve_box(text, text, jsonb, text) to anon, authenticated;
