-- Отклики доступны в течение двух часов после начала смены, в том числе если окно переходит через полночь.
create or replace function _shift_feed_open(s shifts) returns boolean language sql stable as $$
  select (s.date::timestamp + s.start_time + interval '2 hours') > localtimestamp
$$;

create or replace function _shift_json(s shifts, me bigint, olat double precision default null, olng double precision default null) returns jsonb language plpgsql stable as $$
declare j jsonb; a applications;
begin
  j := jsonb_build_object('id', s.id, 'contractor_id', s.contractor_id, 'title', s.title, 'category_id', s.category_id, 'category_name', (select name from categories where id = s.category_id),
    'description', s.description, 'address', s.address, 'lat', s.lat, 'lng', s.lng, 'date', s.date, 'start', to_char(s.start_time, 'HH24:MI'), 'end', to_char(s.end_time, 'HH24:MI'),
    'pay', s.pay, 'people', s.people, 'requirements', to_jsonb(s.requirements), 'status', s.status, 'hidden', s.hidden,
    'until_done', s.until_done, 'pay_type', s.pay_type, 'region', s.region, 'total', _shift_total(s), 'ended', _shift_ended(s),
    'applications_open', _shift_feed_open(s),
    'payout_kind', s.payout_kind, 'payout_date', s.payout_date, 'completed_at', s.completed_at,
    'boosted', coalesce(s.boosted_until > now(), false),
    'saved', exists (select 1 from shift_favs v where v.shift_id = s.id and v.user_id = me),
    'contractor', _contractor_json(s.contractor_id), 'accepted_count', (select count(*) from shift_members m where m.shift_id = s.id and m.role <> 'owner'));
  if olat is not null and s.lat is not null then
    j := j || jsonb_build_object('distance_km', 6371 * 2 * asin(sqrt(sin(radians(s.lat - olat) / 2) ^ 2 + cos(radians(olat)) * cos(radians(s.lat)) * sin(radians(s.lng - olng) / 2) ^ 2)));
  end if;
  select * into a from applications where shift_id = s.id and worker_id = me;
  if found then j := j || jsonb_build_object('my_status', a.status, 'my_application_id', a.id); end if;
  return j;
end $$;

create or replace function api_feed(me bigint, a jsonb) returns jsonb language plpgsql stable as $$
declare f jsonb := coalesce(a->0, '{}'); off int := coalesce((f->>'offset')::int, 0); lim int := least(coalesce((f->>'limit')::int, 20), 200);
  geo text := coalesce(f->>'geo', 'any'); minpay int := coalesce(_int(f->>'min_pay'), 0);
  cats int[] := coalesce(array(select jsonb_array_elements_text(coalesce(f->'categories','[]'))::int), '{}'); res jsonb; v_total int;
  sim_cat int := (select category_id from shifts where id = _bigint(f->>'similar_to'));
begin
  with base as (
    select s.id, s.date as d, s.start_time as st, coalesce(s.boosted_until > now(), false) as bst, _is_pro(s.contractor_id) as pro
    from shifts s
    where s.status = 'open' and not s.hidden and s.contractor_id <> me and not _shift_ended(s) and _shift_feed_open(s)
      and not exists (select 1 from applications x where x.shift_id = s.id and x.worker_id = me)
      and (coalesce((f->>'include_skipped')::boolean, false) or not exists (select 1 from skips k where k.shift_id = s.id and k.user_id = me))
      and (coalesce((f->>'include_saved')::boolean, false) or not exists (select 1 from shift_favs v where v.shift_id = s.id and v.user_id = me))
      and (geo not in ('msk','mo') or s.region = geo)
      and (coalesce(f->>'date','any') = 'any' or (f->>'date' = 'today' and s.date = current_date) or (f->>'date' = 'tomorrow' and s.date = current_date + 1) or (f->>'date' = 'weekend' and extract(isodow from s.date) in (6,7)))
      and _shift_total(s) >= minpay and (cardinality(cats) = 0 or s.category_id is null or s.category_id = any(cats))
      and (f->>'similar_to' is null or (s.id <> _bigint(f->>'similar_to') and (sim_cat is null or s.category_id = sim_cat)))
  ), filt as (select *, count(*) over () as tot from base),
  page as (select * from filt order by bst desc, d, pro desc, st, id desc limit lim offset off)
  select coalesce(jsonb_agg(_shift_json(s, me) order by p.bst desc, p.d, p.pro desc, p.st, p.id desc), '[]'), coalesce((select max(tot) from filt), 0)
    into res, v_total from page p join shifts s on s.id = p.id;
  return jsonb_build_object('items', res, 'total', v_total, 'next', case when off + lim < v_total then off + lim end);
end $$;

-- Прямой вызов отклика также закрывается после истечения окна. Уже существующий отклик остаётся идемпотентным.
create or replace function api_apply(me bigint, a jsonb) returns jsonb language plpgsql as $$
declare sid bigint := _bigint(a->>0); s shifts;
begin
  if not exists (select 1 from worker_profiles where user_id = me) then return _api_apply_core(me, a); end if;
  if exists (select 1 from worker_profiles where user_id = me and age < 18) then perform _fail('profile_required', 'Сервис только для тех, кому исполнилось 18 лет: проверьте возраст в профиле'); end if;
  select * into s from shifts where id = sid;
  if not found then perform _fail('not_found', 'Смена не найдена'); end if;
  if not _shift_feed_open(s) and not exists (select 1 from applications where shift_id = sid and worker_id = me and not (status = 'cancelled' and withdrawn)) then
    perform _fail('closed', 'Время для отклика на смену уже прошло');
  end if;
  return _api_apply_core(me, a);
end $$;

create or replace function api_mySkips(me bigint, a jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(_shift_json(s, me) || jsonb_build_object('skipped_at', (extract(epoch from k.created_at) * 1000)::bigint) order by k.created_at desc), '[]')
  from skips k join shifts s on s.id = k.shift_id
  where k.user_id = me and s.status = 'open' and not s.hidden and not _shift_ended(s) and _shift_feed_open(s)
    and not exists (select 1 from applications x where x.shift_id = s.id and x.worker_id = me) $$;

create or replace function api_savedShifts(me bigint, a jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(_shift_json(s, me) order by v.created_at desc), '[]')
  from shift_favs v join shifts s on s.id = v.shift_id
  where v.user_id = me and s.status = 'open' and not s.hidden and not _shift_ended(s) and _shift_feed_open(s)
    and not exists (select 1 from applications x where x.shift_id = s.id and x.worker_id = me) $$;

create or replace function api_favorites(me bigint, a jsonb) returns jsonb language plpgsql stable as $$
begin
  if a->>0 = 'worker' then
    return (select coalesce(jsonb_agg(_worker_json(f.target_id)), '[]') from favorites f join worker_profiles w on w.user_id = f.target_id where f.user_id = me and _worker_visible(me, f.target_id));
  end if;
  return (select coalesce(jsonb_agg(_contractor_json(f.target_id) || jsonb_build_object('open_shifts', (select count(*) from shifts s where s.contractor_id = f.target_id and s.status = 'open' and not s.hidden and not _shift_ended(s) and _shift_feed_open(s)))), '[]')
          from favorites f join contractor_profiles c on c.user_id = f.target_id where f.user_id = me);
end $$;

create or replace function api_contractorPage(me bigint, a jsonb) returns jsonb language plpgsql stable as $$
begin
  if not exists (select 1 from contractor_profiles where user_id = (a->>0)::bigint) then perform _fail('not_found', 'Подрядчик не найден'); end if;
  return jsonb_build_object('contractor', _contractor_json((a->>0)::bigint),
    'shifts', coalesce((select jsonb_agg(_shift_json(s, me) order by s.date, s.start_time) from shifts s where s.contractor_id = (a->>0)::bigint and s.status = 'open' and not s.hidden and not _shift_ended(s) and _shift_feed_open(s)), '[]'),
    'active_count', (select count(*) from shifts s where s.contractor_id = (a->>0)::bigint and s.status = 'open' and not s.hidden and not _shift_ended(s) and _shift_feed_open(s)),
    'completed_count', (select count(*) from shifts s where s.contractor_id = (a->>0)::bigint and s.status = 'completed' and not s.hidden),
    'completed', coalesce((select jsonb_agg(_shift_json(s, me) order by s.date desc, s.start_time desc) from (select * from shifts x where x.contractor_id = (a->>0)::bigint and x.status = 'completed' and not x.hidden order by x.date desc, x.start_time desc limit 30) s), '[]'),
    'reviews', _reviews_as((a->>0)::bigint, 'contractor'), 'is_fav', exists (select 1 from favorites where user_id = me and target_id = (a->>0)::bigint));
end $$;

create or replace function api_adminShifts(me bigint, a jsonb) returns jsonb language plpgsql stable as $$
begin perform _admin(me);
  return (select coalesce(jsonb_agg(_shift_json(s, null) || jsonb_build_object(
    'application_count', (select count(*) from applications x where x.shift_id = s.id),
    'skip_count', (select count(*) from skips k where k.shift_id = s.id)
  ) order by (select u.is_fake from users u where u.id = s.contractor_id), s.id desc), '[]')
    from (select * from shifts order by (select u.is_fake from users u where u.id = shifts.contractor_id), id desc limit 300) s);
end $$;
