-- Список личных чатов больше не собирает полную карточку смены и анкету на каждую строку.
-- Экрану списка нужны только имя, аватар, статус отклика и короткие поля смены.
create or replace function api_myDialogs(me bigint, a jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(d.j order by d.t desc), '[]') from (
    select jsonb_build_object(
        'app_id', x.id,
        'archived', _dm_archived(x, s),
        'unread', exists (select 1 from notifications n where n.user_id = me and not n.read and n.type = 'message' and n.link = '#/chat/' || x.id),
        'last', case when l.id is null then null else jsonb_build_object(
          'id', l.id, 'text', l.text, 'user_id', l.user_id,
          'at', (extract(epoch from l.created_at) * 1000)::bigint,
          'name', case when l.user_id = s.contractor_id then coalesce(cp.name, 'Подрядчик') else coalesce(wp.name, 'Исполнитель') end) end,
        'info', jsonb_build_object(
          'title', case when me = x.worker_id then coalesce(cp.name, 'Подрядчик') else coalesce(wp.name, 'Исполнитель') end,
          'can_manage', _can_manage(s.id, me, 'applications'),
          'application', jsonb_build_object('id', x.id, 'status', x.status, 'worker_id', x.worker_id, 'withdrawn', x.withdrawn),
          'worker', jsonb_build_object('avatar', wp.avatar, 'name', wp.name),
          'shift', jsonb_build_object('id', s.id, 'title', s.title, 'date', s.date, 'status', s.status, 'contractor_id', s.contractor_id,
            'start', to_char(s.start_time, 'HH24:MI'), 'end', to_char(s.end_time, 'HH24:MI'), 'pay', s.pay, 'pay_type', s.pay_type, 'until_done', s.until_done))) as j,
      coalesce(l.created_at, x.updated_at) as t
    from applications x
    join shifts s on s.id = x.shift_id
    left join contractor_profiles cp on cp.user_id = s.contractor_id
    left join worker_profiles wp on wp.user_id = x.worker_id
    left join lateral (select * from messages m where m.scope = 'dm:' || x.id order by m.id desc limit 1) l on true
    where case a->>0 when 'contractor' then s.contractor_id = me when 'worker' then x.worker_id = me else (x.worker_id = me or s.contractor_id = me) end
      and (l.id is not null or x.status in ('pending', 'accepted'))
    order by coalesce(l.created_at, x.updated_at) desc limit 300) d $$;
