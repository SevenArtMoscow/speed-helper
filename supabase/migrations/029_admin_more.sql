-- Админка: больше цифр на главной, в карточке пользователя и у смены.
-- Номер телефона по-прежнему не отдаётся отдельно: в списке он и так только как «подтверждён».

create or replace function api_adminStats(me bigint, a jsonb) returns jsonb language plpgsql stable as $$
begin perform _admin(me);
  return jsonb_build_object(
    'users', (select count(*) from users where not is_fake and deleted_at is null),
    'workers', (select count(*) from worker_profiles w join users u on u.id = w.user_id where not u.is_fake and u.deleted_at is null),
    'contractors', (select count(*) from contractor_profiles c join users u on u.id = c.user_id where not u.is_fake and u.deleted_at is null),
    'shifts', (select count(*) from shifts s join users u on u.id = s.contractor_id where not u.is_fake),
    'open_shifts', (select count(*) from shifts s join users u on u.id = s.contractor_id where not u.is_fake and s.status = 'open' and not s.hidden),
    'full_shifts', (select count(*) from shifts s join users u on u.id = s.contractor_id where not u.is_fake and s.status = 'full'),
    'applications', (select count(*) from applications x join users w on w.id = x.worker_id join shifts s on s.id = x.shift_id join users c on c.id = s.contractor_id where not w.is_fake and not c.is_fake),
    'pending_applications', (select count(*) from applications x join users w on w.id = x.worker_id join shifts s on s.id = x.shift_id join users c on c.id = s.contractor_id where not w.is_fake and not c.is_fake and x.status = 'pending'),
    'accepted', (select count(*) from applications x join users w on w.id = x.worker_id join shifts s on s.id = x.shift_id join users c on c.id = s.contractor_id where not w.is_fake and not c.is_fake and x.status in ('accepted','completed')),
    'completed_shifts', (select count(*) from shifts s join users u on u.id = s.contractor_id where not u.is_fake and s.status = 'completed'),
    'reports_new', (select count(*) from reports where status = 'new'),
    'active_24h', (select count(distinct e.user_id) from events e where e.created_at > now() - interval '1 day' and not exists (select 1 from users u where u.id = e.user_id and u.is_fake)),
    'errors_24h', (select count(*) from events where event = 'error' and created_at > now() - interval '1 day'),
    'new_1d', (select count(*) from users where not is_fake and created_at > now() - interval '1 day'),
    'new_7d', (select count(*) from users where not is_fake and created_at > now() - interval '7 days'),
    'shifts_1d', (select count(*) from shifts s join users u on u.id = s.contractor_id where not u.is_fake and s.created_at > now() - interval '1 day'),
    'messages_1d', (select count(*) from messages m where m.created_at > now() - interval '1 day' and not exists (select 1 from users u where u.id = m.user_id and u.is_fake)),
    'fake_users', (select count(*) from users where is_fake),
    'fake_open_shifts', (select count(*) from shifts s join users u on u.id = s.contractor_id where u.is_fake and s.status = 'open'),
    'fake_applications', (select count(*) from applications x join users w on w.id = x.worker_id where w.is_fake));
end $$;

create or replace function api_adminUsers(me bigint, a jsonb) returns jsonb language plpgsql stable as $$
begin perform _admin(me);
  return (select coalesce(jsonb_agg(to_jsonb(u) || jsonb_build_object(
    'name', coalesce((select name from worker_profiles where user_id = u.id), (select name from contractor_profiles where user_id = u.id), u.first_name),
    'verified', coalesce((select verified from contractor_profiles where user_id = u.id), false),
    'pro', _is_pro(u.id),
    'city', coalesce((select city from worker_profiles where user_id = u.id), (select city from contractor_profiles where user_id = u.id)),
    'company', (select company from contractor_profiles where user_id = u.id),
    'age', (select age from worker_profiles where user_id = u.id),
    'apps', (select count(*) from applications a where a.worker_id = u.id),
    'shifts_owned', (select count(*) from shifts s where s.contractor_id = u.id),
    'last_seen', (select (extract(epoch from max(e.created_at)) * 1000)::bigint from events e where e.user_id = u.id)
  ) order by u.is_fake, u.id desc), '[]')
    from (select * from users order by is_fake, id desc limit 500) u);
end $$;

create or replace function api_adminShifts(me bigint, a jsonb) returns jsonb language plpgsql stable as $$
begin perform _admin(me);
  return (select coalesce(jsonb_agg(_shift_json(s, null) || jsonb_build_object(
    'application_count', (select count(*) from applications x where x.shift_id = s.id),
    'pending_count', (select count(*) from applications x where x.shift_id = s.id and x.status = 'pending'),
    'accepted_apps', (select count(*) from applications x where x.shift_id = s.id and x.status in ('accepted', 'completed')),
    'rejected_count', (select count(*) from applications x where x.shift_id = s.id and x.status = 'rejected'),
    'skip_count', (select count(*) from skips k where k.shift_id = s.id)
  ) order by (select u.is_fake from users u where u.id = s.contractor_id), s.id desc), '[]')
    from (select * from shifts order by (select u.is_fake from users u where u.id = shifts.contractor_id), id desc limit 300) s);
end $$;
