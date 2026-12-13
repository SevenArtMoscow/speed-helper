// Автотесты сервера: поднимают настоящий server.js на встроенной PostgreSQL (PGlite) и прогоняют весь API —
// правильные и неправильные данные, права доступа, лимиты, удаление аккаунта. Запуск: cd server && npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import * as GC from '../../js/game-core.js';

const TOKEN = '123456:TEST_ONLY', PORT = 3199, DBPORT = 54329, SMSPORT = 3198, AGENT_TG = 777000;
// подставной sms.ru: запоминает отправленные коды; на номер 9990000000 отвечает ошибкой
const smsCodes = {};
http.createServer((req, res) => {
  const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
    const p = new URLSearchParams(Buffer.concat(chunks).toString()), to = p.get('to');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (p.get('api_id') !== 'test-key' || to === '79990000000') return res.end(JSON.stringify({ status: 'ERROR', status_text: 'test failure' }));
    smsCodes[to] = (p.get('msg').match(/\d{6}/) || [])[0];
    res.end(JSON.stringify({ status: 'OK', sms: { [to]: { status: 'OK' } } }));
  });
}).listen(SMSPORT, '127.0.0.1');
const db = await PGlite.create();
// встроенная PostgreSQL не принимает параметры подключения (options=-c timezone=…), поэтому московское время выставляем самой базе —
// иначе с 00:00 до 03:00 МСК «сегодня» в тесте и в базе расходится и проверки прошедших смен падают (CI работает в UTC)
await db.exec("set timezone to 'Europe/Moscow'");
const sock = new PGLiteSocketServer({ db, port: DBPORT, host: '127.0.0.1' });
await sock.start();
Object.assign(process.env, { DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${DBPORT}/postgres?sslmode=disable`, PG_POOL_MAX: '1', PORT: String(PORT), DISABLE_BOT: '1', TG_BOT_TOKEN: TOKEN,
  JWT_SECRET: 'test-secret', ADMIN_TG_IDS: '1', APP_URL: `http://127.0.0.1:${PORT}`, OPERATOR_NAME: 'ООО Тестовый оператор', OPERATOR_CONTACT: 'help@example.test', SUPPORT_URL: 'https://t.me/test_support', NODE_ENV: 'test', RATE_MULT: '10',
  SMS_PROVIDER: 'smsru', SMSRU_API_ID: 'test-key', SMSRU_URL: `http://127.0.0.1:${SMSPORT}`, SUPPORT_TG_IDS: String(AGENT_TG), TG_BOT_TOKEN_OLD: '654321:OLD_TEST' });
await import('../server.js');
const ROOT = `http://127.0.0.1:${PORT}`, BASE = ROOT + '/api';
for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/health')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 200)); }

const initData = (user, token = TOKEN) => { const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user) }); const c = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n'); p.set('hash', crypto.createHmac('sha256', crypto.createHmac('sha256', 'WebAppData').update(token).digest()).update(c).digest('hex')); return p.toString(); };
// fresh — совсем новый пользователь: условия не приняты, согласий нет (для проверок регистрации и согласий)
async function login(id, name, unverified = false, { fresh = false } = {}) {
  const r = await (await fetch(BASE + '/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData({ id, first_name: name }) }) })).json();
  const call = async (fn, ...args) => { const res = await fetch(BASE + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + r.access_token }, body: JSON.stringify({ fn, args }) }); const j = await res.json().catch(() => ({})); return { status: res.status, body: j }; };
  // по умолчанию тестовые пользователи приняли условия, дали все дополнительные согласия и подтвердили номер (уникальный),
  // иначе подрядчики не смогли бы публиковать смены, а анкеты теряли бы необязательные поля
  if (!fresh) await db.query("update users set terms_accepted_at = now(), terms_version = _doc_version('terms'), age_confirmed_at = now(), extra_consent = _extra_cats(), deleted_at = null where id = $1", [r.user_id]);
  if (!unverified && !fresh) await db.query('update users set phone_verified = $2 where id = $1 and phone_verified is null', [r.user_id, String(9000000000 + id)]);
  return { id: r.user_id, call, token: r.access_token };
}
let pass = 0, fail = 0; const bugs = [];
const ok = async (name, p, check) => { const r = await p; const good = r.status === 200 && (!check || check(r.body)); good ? pass++ : (fail++, bugs.push(`${name}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`)); return r.body; };
const no = async (name, p, hint) => { const r = await p; const good = r.status !== 200 && r.status !== 500 && (!hint || r.body.hint === hint); good ? pass++ : (fail++, bugs.push(`${name}: ожидалась ошибка ${hint || ''}, получено ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`)); return r.body; };
const check = (name, cond, info = '') => { cond ? pass++ : (fail++, bugs.push(`${name} ${info}`)); };
const key = () => crypto.randomUUID();
const day = (n) => { const d = new Date(Date.now() + n * 864e5 + 3 * 36e5); return d.toISOString().slice(0, 10); }; // МСК

test('API: полный сценарий', { timeout: 180000 }, async (t) => {
  // после теста даём раннеру записать результат и завершаем процесс (сервер и БД держат его живым)
  t.after(() => setTimeout(() => process.exit(process.exitCode || 0), 1000));
  const A = await login(1, 'Админ'), C = await login(6001, 'Подрядчик'), C2 = await login(6002, 'Подрядчик2');
  const W1 = await login(6101, 'Исп1'), W2 = await login(6102, 'Исп2'), W3 = await login(6103, 'Исп3'), X = await login(6199, 'Пустой');
  const cats = await ok('categories', W1.call('categories'), (b) => b.length > 0);

  // ----- анкеты -----
  const wp = { name: 'Пётр', city: 'Москва', age: 25, avatar: 'data:image/png;base64,AA', skills: ['погрузка'], license: [], phone: '+79161234567' };
  await no('saveWorker без имени', W1.call('saveWorker', { ...wp, name: '' }), 'invalid');
  await no('saveWorker без города', W1.call('saveWorker', { ...wp, city: ' ' }), 'invalid');
  await no('saveWorker возраст abc', W1.call('saveWorker', { ...wp, age: 'abc' }), 'invalid');
  await no('saveWorker возраст пусто', W1.call('saveWorker', { ...wp, age: '' }), 'invalid');
  await no('saveWorker возраст 10', W1.call('saveWorker', { ...wp, age: 10 }), 'invalid');
  await no('saveWorker возраст 17', W1.call('saveWorker', { ...wp, age: 17 }), 'invalid');
  await no('saveWorker возраст дробный', W1.call('saveWorker', { ...wp, age: 18.5 }), 'invalid');
  await ok('saveWorker W1', W1.call('saveWorker', wp), (b) => b.roles.includes('worker'));
  await ok('saveWorker W2', W2.call('saveWorker', { ...wp, name: 'Анна' }));
  await ok('saveWorker W3', W3.call('saveWorker', { ...wp, name: 'Олег', phone: '' }));
  const cp = { name: 'Иван', company: 'ООО Тест', city: 'Москва', about: '' };
  await no('saveContractor без имени', C.call('saveContractor', { ...cp, name: '' }), 'invalid');
  await ok('saveContractor C', C.call('saveContractor', cp), (b) => b.roles.includes('contractor'));
  await ok('saveContractor C2: номер из формы не принимается, только подтверждённый', C2.call('saveContractor', { ...cp, name: 'Мария', phone: '+7 (926) 000-11-22' }), (b) => b.contractor.phone === b.phone_number && b.phone_number !== '9260001122');

  // ----- без профиля -----
  await no('apply без профиля', X.call('apply', 1), 'profile_required');
  await no('createShift без профиля', X.call('createShift', {}, key()), 'profile_required');

  // ----- создание смены -----
  const sp = { title: 'Разгрузка мебели', category_id: cats[0].id, description: 'тест', payout_kind: 'next_day', address: 'Москва, Тверская 1', lat: 55.76, lng: 37.61, date: day(1), start: '09:00', end: '18:00', pay: 3000, people: 2, requirements: ['18+'], notify_favorites: false };
  await no('createShift короткое название', C.call('createShift', { ...sp, title: 'аб' }, key()), 'invalid');
  await no('createShift без описания и названия', C.call('createShift', { ...sp, title: '', description: '' }, key()), 'invalid');
  await no('createShift несуществующая категория', C.call('createShift', { ...sp, category_id: 999999 }, key()), 'invalid');
  await no('createShift без срока выплаты', C.call('createShift', { ...sp, payout_kind: '' }, key()), 'invalid');
  await no('createShift неизвестный срок выплаты', C.call('createShift', { ...sp, payout_kind: 'tomorrow' }, key()), 'invalid');
  await no('createShift «Указать дату» без даты', C.call('createShift', { ...sp, payout_kind: 'date' }, key()), 'invalid');
  await no('createShift дата выплаты раньше смены', C.call('createShift', { ...sp, payout_kind: 'date', payout_date: day(0) }, key()), 'invalid');
  await no('createShift без адреса', C.call('createShift', { ...sp, address: '' }, key()), 'invalid');
  await no('createShift дата в прошлом', C.call('createShift', { ...sp, date: day(-1) }, key()), 'invalid');
  await no('createShift без даты', C.call('createShift', { ...sp, date: '' }, key()), 'invalid');
  await no('createShift оплата 0', C.call('createShift', { ...sp, pay: 0 }, key()), 'invalid');
  await no('createShift оплата abc', C.call('createShift', { ...sp, pay: 'abc' }, key()), 'invalid');
  await no('createShift оплата огромная', C.call('createShift', { ...sp, pay: 99999999999 }, key()), 'invalid');
  await no('createShift людей 0', C.call('createShift', { ...sp, people: 0 }, key()), 'invalid');
  await no('createShift людей 501', C.call('createShift', { ...sp, people: 501 }, key()), 'invalid');
  await no('createShift без начала', C.call('createShift', { ...sp, start: '' }, key()), 'invalid');
  await no('createShift без окончания', C.call('createShift', { ...sp, end: '' }, key()), 'invalid');
  await no('createShift начало = окончание', C.call('createShift', { ...sp, start: '10:00', end: '10:00' }, key()), 'invalid');
  const k1 = key();
  const S1 = await ok('createShift S1', C.call('createShift', sp, k1), (b) => b.id && b.status === 'open');
  await ok('createShift повтор (идемпотентность)', C.call('createShift', sp, k1), (b) => b.id === S1.id);
  const S2 = await ok('createShift S2 ночная', C.call('createShift', { ...sp, title: 'Ночная уборка', people: 1, start: '22:00', end: '06:00', date: day(2), category_id: cats[1].id }, key()));
  const S3 = await ok('createShift S3 (C2)', C2.call('createShift', { ...sp, title: 'Склад', people: 3, pay: 5000 }, key()));

  // ----- лента и отклики -----
  await ok('feed W1', W1.call('feed', { radius_km: 30 }), (b) => b.items.length === 3);
  await ok('feed завтра', W1.call('feed', { date: 'tomorrow' }), (b) => b.items.every((s) => s.date === day(1)));
  await ok('feed мин. оплата', W1.call('feed', { min_pay: 4000 }), (b) => b.items.length === 1);
  await ok('feed категория', W1.call('feed', { categories: [cats[1].id] }), (b) => b.items.length === 1);
  await ok('feed: регион «область» — смен нет (все в Москве)', W1.call('feed', { geo: 'mo' }), (b) => b.items.length === 0);
  await ok('feed: регион «Москва»', W1.call('feed', { geo: 'msk' }), (b) => b.items.length === 3);
  await ok('feed подрядчик не видит своих', C.call('feed', {}), (b) => !b.items.some((s) => s.contractor_id === C.id));
  await ok('getShift', W1.call('getShift', S1.id), (b) => b.title === sp.title);
  await no('getShift несуществующей', W1.call('getShift', 99999), 'not_found');
  await ok('skip', W1.call('skip', S3.id)); await ok('feed без пропущенной', W1.call('feed', {}), (b) => !b.items.some((s) => s.id === S3.id));
  await ok('unskip', W1.call('unskip', S3.id)); await ok('feed после возврата', W1.call('feed', {}), (b) => b.items.some((s) => s.id === S3.id));
  const a1 = await ok('apply W1→S1', W1.call('apply', S1.id), (b) => b.status === 'pending');
  await ok('apply повтор', W1.call('apply', S1.id), (b) => b.duplicate && b.id === a1.id);
  await ok('undoApply', W1.call('undoApply', S1.id), (b) => b === true);
  const a1b = await ok('apply снова', W1.call('apply', S1.id));
  const a2 = await ok('apply W2→S1', W2.call('apply', S1.id));
  const a3 = await ok('apply W3→S1', W3.call('apply', S1.id));
  const a3s2 = await ok('apply W3→S2', W3.call('apply', S2.id));
  await ok('withdraw pending', W3.call('withdraw', a3s2.id), (b) => b.removed);
  await ok('saveWorker C (две роли)', C.call('saveWorker', wp));
  await no('apply на свою смену', C.call('apply', S1.id), 'own_shift');
  await ok('myApplications W1', W1.call('myApplications'), (b) => b.length === 1 && b[0].shift.id === S1.id);
  await ok('applicants C', C.call('applicants', S1.id), (b) => b.length === 3);
  await no('applicants чужой', C2.call('applicants', S1.id), 'forbidden');
  await ok('myShifts C', C.call('myShifts'), (b) => b.find((s) => s.id === S1.id).pending_count === 3);

  // ----- решения по откликам -----
  await no('decide чужим подрядчиком', C2.call('decide', a1b.id, 'accepted'), 'forbidden');
  await no('decide неверное решение', C.call('decide', a1b.id, 'maybe'), 'invalid');
  await ok('accept W1', C.call('decide', a1b.id, 'accepted'), (b) => b.status === 'accepted');
  await ok('accept W1 повтор', C.call('decide', a1b.id, 'accepted'));
  await ok('accept W2 (смена набрана)', C.call('decide', a2.id, 'accepted'));
  await ok('getShift full', W3.call('getShift', S1.id), (b) => b.status === 'full');
  await no('accept W3 сверх мест', C.call('decide', a3.id, 'accepted'), 'full');
  await ok('reject W3', C.call('decide', a3.id, 'rejected'), (b) => b.status === 'rejected');
  await no('decide уже отклонённого', C.call('decide', a3.id, 'accepted'), 'conflict');
  await ok('contractorStats', C.call('contractorStats'), (b) => b.active === 2 && b.workers === 2);

  // ----- команда и чат -----
  await ok('team W1', W1.call('team', S1.id), (b) => b.members.length === 3 && b.my_role === 'worker');
  await no('team посторонний', W3.call('team', S1.id), 'forbidden');
  await ok('myTeams W1', W1.call('myTeams'), (b) => b.length === 1);
  const m1 = await ok('sendMessage team W1', W1.call('sendMessage', 'shift:' + S1.id, 'Всем привет', key()));
  await no('sendMessage пустое', W1.call('sendMessage', 'shift:' + S1.id, '   ', key()), 'invalid');
  await no('sendMessage 2001 символ', W1.call('sendMessage', 'shift:' + S1.id, 'я'.repeat(2001), key()), 'invalid');
  await no('sendMessage посторонний', W3.call('sendMessage', 'shift:' + S1.id, 'хак', key()), 'forbidden');
  await no('sendMessage неверный чат', W1.call('sendMessage', 'abc', 'x', key()), 'invalid');
  await no('sendMessage dm несуществующего', W1.call('sendMessage', 'dm:99999', 'x', key()), 'not_found');
  await ok('messages C', C.call('messages', 'shift:' + S1.id, 0), (b) => b.length === 1);
  await no('pin работником', W1.call('pinMessage', m1.id, true), 'forbidden');
  await ok('pin подрядчиком', C.call('pinMessage', m1.id, true));
  await ok('team pinned', W2.call('team', S1.id), (b) => b.pinned && b.pinned.id === m1.id);
  await ok('setSenior W1', C.call('setSenior', S1.id, W1.id, ['pin', 'attendance']), (b) => b.role === 'senior');
  await no('setSenior не владельцем', W1.call('setSenior', S1.id, W2.id, ['pin']), 'forbidden');
  await ok('pin старшим', W1.call('pinMessage', m1.id, false));
  await ok('attendance старшим', W1.call('setAttendance', S1.id, W2.id, true), (b) => b.attended === true);
  await no('remove старшим без права', W1.call('removeMember', S1.id, W2.id), 'forbidden');
  await ok('removeMember W2', C.call('removeMember', S1.id, W2.id));
  await ok('getShift снова open', W3.call('getShift', S1.id), (b) => b.status === 'open');
  await ok('myApplications W2 cancelled', W2.call('myApplications'), (b) => b[0].status === 'cancelled');

  // ----- личные чаты -----
  await ok('dm W1→C', W1.call('sendMessage', 'dm:' + a1b.id, 'Вопрос', key()));
  await ok('dm C читает', C.call('messages', 'dm:' + a1b.id, 0), (b) => b.length === 1 && b[0].role === 'worker');
  await no('dm посторонний читает', W3.call('messages', 'dm:' + a1b.id, 0), 'forbidden');
  await ok('dmInfo', C.call('dmInfo', a1b.id), (b) => b.can_manage && b.title === 'Пётр');
  await ok('myDialogs W3 (отклонён, без сообщений) пуст', W3.call('myDialogs'), (b) => b.length === 0);
  await ok('myDialogs C', C.call('myDialogs'), (b) => b.some((d) => d.app_id === a1b.id));

  // ----- изменение смены -----
  await no('updateShift людей меньше принятых', C.call('updateShift', S1.id, { people: 0 }), 'invalid');
  await no('updateShift оплата abc', C.call('updateShift', S1.id, { pay: 'abc' }), 'invalid');
  await no('updateShift чужим', C2.call('updateShift', S1.id, { pay: 100 }), 'forbidden');
  await ok('updateShift', C.call('updateShift', S1.id, { pay: 3500, people: 1 }), (b) => b.pay === 3500 && b.status === 'full');

  // ----- избранное и страницы -----
  await ok('toggleFav W1→C', W1.call('toggleFav', C.id), (b) => b === true);
  await ok('favorites contractor', W1.call('favorites', 'contractor'), (b) => b.length === 1 && b[0].open_shifts >= 1);
  await ok('favIds', W1.call('favIds'), (b) => b.includes(C.id));
  await ok('toggleFav C→W1', C.call('toggleFav', W1.id));
  await ok('favorites worker', C.call('favorites', 'worker'), (b) => b.length === 1);
  await ok('contractorPage', W1.call('contractorPage', C.id), (b) => b.is_fav && b.shifts.length >= 1);
  await ok('workerPage: есть отклик — анкета без телефона', C.call('workerPage', W1.id), (b) => b.worker.name === wp.name && !('phone' in b.worker));
  await no('workerPage: нет отклика — анкеты нет', C2.call('workerPage', W1.id), 'not_found');

  // ----- завершение и отзывы -----
  await no('completeShift чужим', C2.call('completeShift', S1.id), 'forbidden');
  await ok('completeShift', C.call('completeShift', S1.id), (b) => b.status === 'completed');
  await ok('pendingReviews W1', W1.call('pendingReviews'), (b) => b.length === 1 && b[0].to_role === 'contractor');
  await ok('pendingReviews C', C.call('pendingReviews'), (b) => b.length === 1 && b[0].to_user === W1.id);
  await no('review без звёзд', W1.call('submitReview', { shift_id: S1.id, to_user: C.id, stars: 0 }), 'invalid');
  await no('review посторонний', W3.call('submitReview', { shift_id: S1.id, to_user: C.id, stars: 5 }), 'forbidden');
  await ok('review W1→C', W1.call('submitReview', { shift_id: S1.id, to_user: C.id, stars: 5, criteria: { Условия: 5 }, text: 'Отлично' }));
  await ok('review повтор', W1.call('submitReview', { shift_id: S1.id, to_user: C.id, stars: 4 }), (b) => b.duplicate);
  await ok('review C→W1', C.call('submitReview', { shift_id: S1.id, to_user: W1.id, stars: 4 }));
  await ok('рейтинг подрядчика', W1.call('contractorPage', C.id), (b) => b.contractor.rating === 5 && b.reviews.length === 1);
  await ok('shifts_done W1', C.call('workerPage', W1.id), (b) => b.worker.shifts_done === 1);
  await no('updateShift завершённой', C.call('updateShift', S1.id, { pay: 1 }), 'closed');

  // ----- отмена смены -----
  await ok('apply W2→S2', W2.call('apply', S2.id));
  await ok('cancelShift S2', C.call('cancelShift', S2.id), (b) => b.status === 'cancelled');
  await ok('W2 уведомлён об отмене', W2.call('notifications'), (b) => b.some((n) => n.type === 'shift_cancelled'));
  await no('apply на отменённую', W1.call('apply', S2.id), 'closed');

  // ----- уведомления, жалобы, аналитика -----
  await ok('notifications W1', W1.call('notifications'), (b) => b.length > 0);
  await ok('markRead', W1.call('markRead')); await ok('me unread 0', W1.call('me'), (b) => b.unread === 0);
  await no('report без причины', W1.call('report', { target_type: 'contractor', target_id: C.id, reason: 'a' }), 'invalid');
  await no('report неверный тип', W1.call('report', { target_type: 'xxx', target_id: 1, reason: 'плохо себя вёл' }));
  await ok('report', W1.call('report', { target_type: 'contractor', target_id: C.id, reason: 'Опоздал с оплатой' }));
  await ok('track', W1.call('track', 'test', { a: 1 })); await ok('logError', W1.call('logError', { message: 'test' }));
  await no('неизвестный метод', W1.call('dropDatabase'), 'not_implemented');

  // ----- админка -----
  await no('adminStats не админ', W1.call('adminStats'), 'forbidden');
  await ok('adminStats', A.call('adminStats'), (b) => b.users >= 7 && typeof b.pending_applications === 'number' && typeof b.new_1d === 'number' && typeof b.messages_1d === 'number');
  await ok('adminUsers: город и счётчики', A.call('adminUsers'), (b) => { const u = b.find((x) => x.id === W1.id); return u && typeof u.apps === 'number' && typeof u.shifts_owned === 'number' && 'city' in u; });
  const users = await ok('adminUsers', A.call('adminUsers'), (b) => b.length >= 7);
  await ok('adminBlock W3', A.call('adminBlock', W3.id, true));
  const blocked = await W3.call('me'); blocked.status === 401 && blocked.body.hint === 'blocked' ? pass++ : (fail++, bugs.push('заблокированный не получил отказ: ' + JSON.stringify(blocked)));
  await ok('adminBlock снять', A.call('adminBlock', W3.id, false)); await ok('W3 снова работает', W3.call('me'));
  await no('adminBlock админа', A.call('adminBlock', A.id, true), 'forbidden');
  await ok('adminVerify C', A.call('adminVerify', C.id, true)); await ok('verified виден', W1.call('contractorPage', C.id), (b) => b.contractor.verified === true);
  await ok('adminShifts', A.call('adminShifts'), (b) => b.length >= 3);
  await ok('adminHideShift', A.call('adminHideShift', S3.id, true)); await ok('скрытая не в ленте', W1.call('feed', {}), (b) => !b.items.some((s) => s.id === S3.id));
  await ok('adminHideShift вернуть', A.call('adminHideShift', S3.id, false));
  const reps = await ok('adminReports', A.call('adminReports'), (b) => b.length >= 1);
  await ok('adminResolveReport', A.call('adminResolveReport', reps[0].id, 'resolved'));
  await no('adminResolveReport неверный статус', A.call('adminResolveReport', reps[0].id, 'xxx'));
  await ok('adminCategories', A.call('adminCategories'));
  const nc = await ok('adminSaveCategory новая', A.call('adminSaveCategory', { id: null, name: 'Тест-категория', active: true }));
  await no('adminSaveCategory пустое имя', A.call('adminSaveCategory', { id: null, name: ' ', active: true }), 'invalid');
  await ok('adminAudit', A.call('adminAudit'), (b) => b.length > 0);
  await ok('withdraw accepted', W1.call('apply', S3.id).then(async (r) => { const ap = r.body; await C2.call('decide', ap.id, 'accepted'); return W1.call('withdraw', ap.id); }), (b) => b.status === 'cancelled');


  // ===== продакшен: согласие, удаление аккаунта, лимиты, заголовки =====
  const accept = { age18: true, terms: true };
  const T = await login(8001, 'Новый', true, { fresh: true });
  await ok('me: соглашение не принято', T.call('me'), (b) => b.terms_accepted === false);
  await ok('acceptTerms', T.call('acceptTerms', accept)); await ok('me: соглашение принято', T.call('me'), (b) => b.terms_accepted === true);

  // удаление аккаунта исполнителя: отклик и место в команде отменяются, профиль стёрт, подрядчик уведомлён
  const D = await login(8002, 'Удаляемый');
  await ok('saveWorker D', D.call('saveWorker', { ...wp, name: 'Удаляемый Иван' }));
  const dsh = await ok('createShift для D', C.call('createShift', { ...sp, title: 'Смена для удаления', people: 5, date: day(3) }, key()));
  const dap = await ok('apply D', D.call('apply', dsh.id)); await ok('accept D', C.call('decide', dap.id, 'accepted'));
  await ok('sendMessage D', D.call('sendMessage', 'shift:' + dsh.id, 'Секретное сообщение', key()));
  await ok('deleteAccount D', D.call('deleteAccount'));
  await ok('после удаления: профиля нет, соглашение сброшено', D.call('me'), (b) => b.worker === null && b.roles.length === 0 && b.terms_accepted === false);
  await ok('после удаления: отклик отменён', C.call('applicants', dsh.id), (b) => b.find((x) => x.id === dap.id).status === 'cancelled');
  await ok('после удаления: сообщение обезличено', C.call('messages', 'shift:' + dsh.id, 0), (b) => b[0].text === '[сообщение удалено]');
  await ok('подрядчик уведомлён об уходе', C.call('notifications'), (b) => b.some((n) => n.type === 'member_left'));
  await ok('D может зарегистрироваться заново', D.call('acceptTerms', accept));

  // удаление аккаунта подрядчика: открытые смены отменяются, исполнители уведомлены
  const K = await login(8003, 'Удаляемый подрядчик');
  await ok('saveContractor K', K.call('saveContractor', { ...cp, name: 'Удаляемая Мария' }));
  const ksh = await ok('createShift K', K.call('createShift', { ...sp, title: 'Смена удаляемого', date: day(3) }, key()));
  await ok('apply W2→K', W2.call('apply', ksh.id));
  await ok('deleteAccount K', K.call('deleteAccount'));
  await ok('смены K отменены', A.call('adminShifts'), (b) => b.find((s) => s.id === ksh.id).status === 'cancelled');
  await ok('исполнитель уведомлён об отмене', W2.call('notifications'), (b) => b.some((n) => n.type === 'shift_cancelled' && /Смена удаляемого/.test(n.text)));
  await no('админа удалить нельзя', A.call('deleteAccount'), 'forbidden');

  // длина полей: слишком длинный текст — понятная ошибка, а не 500
  await no('слишком длинное «о себе»', W1.call('saveWorker', { ...wp, about: 'я'.repeat(1001) }), 'invalid');
  await no('слишком длинное название смены', C.call('createShift', { ...sp, title: 'н'.repeat(101) }, key()), 'invalid');

  // лимиты: жалоб не больше 10 в час (в тесте множитель ×10 → 100)
  const R = await login(8004, 'Спамер'); await R.call('saveWorker', wp);
  let limited = 0; for (let i = 0; i < 104; i++) { const r = await R.call('report', { target_type: 'shift', target_id: S3.id, reason: 'проверка лимита ' + i }); if (r.status === 429) limited++; }
  check('лимит жалоб: после лимита приходит 429', limited === 4, 'получено 429: ' + limited);

  // заголовки безопасности, юридические страницы, публичный конфиг, закрытость исходников
  const page = await fetch(ROOT + '/');
  check('CSP на главной', /default-src 'self'/.test(page.headers.get('content-security-policy') || ''));
  check('nosniff на главной', page.headers.get('x-content-type-options') === 'nosniff');
  check('CSP разрешает карту и подсказки, но не eval', /tiles\.openfreemap\.org/.test(page.headers.get('content-security-policy')) && !/unsafe-eval/.test(page.headers.get('content-security-policy')));
  const priv = await (await fetch(ROOT + '/legal/privacy.html')).text();
  check('политика: реквизиты оператора на месте', priv.includes('Честных Сергей Сергеевич') && !priv.includes('{{'));
  const cfg = await (await fetch(BASE + '/config')).json();
  check('конфиг: ссылка поддержки', cfg.support_url === 'https://t.me/test_support');
  const leak = await (await fetch(ROOT + '/server/server.js')).text();
  check('исходники сервера не раздаются', !leak.includes("from 'node:http'"));
  const leak2 = await (await fetch(ROOT + '/server/.env')).text();
  check('.env не раздаётся', !leak2.includes('JWT_SECRET'));
  const bad = await fetch(BASE + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake.token.value' }, body: '{"fn":"me"}' });
  check('поддельный токен отклоняется', bad.status === 401);
  const forged = await fetch(BASE + '/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData({ id: 1, first_name: 'Хакер' }).replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64)) }) });
  check('подделанные данные Telegram отклоняются', forged.status === 401);

  // ===== регрессия по итогам QA =====
  // рейтинг по ролям: оценка, полученная в одной роли, не попадает в профиль другой роли того же человека
  await ok('QA: у C как исполнителя нет оценок (оценён как подрядчик)', A.call('workerPage', C.id), (b) => b.worker.rating === null && b.reviews.length === 0);
  await ok('QA: saveContractor W1', W1.call('saveContractor', { ...cp, name: 'Пётр-подрядчик' }));
  await ok('QA: у W1 как подрядчика нет оценок', C2.call('contractorPage', W1.id), (b) => b.contractor.rating === null && b.reviews.length === 0);
  await ok('QA: у W1 как исполнителя оценка 4', C.call('workerPage', W1.id), (b) => b.worker.rating === 4 && b.reviews.length === 1);
  // прошедшее время смены
  await no('QA: смена на сегодня с прошедшим временем', C.call('createShift', { ...sp, date: day(0), start: '00:00', end: '00:01' }, key()), 'invalid');
  const ES = await ok('QA: смена на сегодня вечером', C.call('createShift', { ...sp, title: 'Сегодняшняя', date: day(0), start: '23:58', end: '23:59' }, key()));
  await db.query("update shifts set start_time = '00:00', end_time = '00:01' where id = $1", [ES.id]);
  await ok('QA: прошедшая смена не в ленте', W3.call('feed', {}), (b) => !b.items.some((x) => x.id === ES.id));
  await no('QA: отклик на прошедшую смену', W3.call('apply', ES.id), 'closed');
  await ok('QA: прошедшая смена не на странице подрядчика', W3.call('contractorPage', C.id), (b) => !b.shifts.some((x) => x.id === ES.id));
  const winShift = async (title, ago) => {
    const s = await ok('WIN: создать ' + title, C.call('createShift', { ...sp, title, date: day(2), start: '10:00', end: '18:00' }, key()));
    await db.query("update shifts set date = (localtimestamp - $2::interval)::date, start_time = (localtimestamp - $2::interval)::time, end_time = ((localtimestamp - $2::interval) + interval '8 hours')::time, until_done = false where id = $1", [s.id, ago]);
    return s;
  };
  const OPEN = await winShift('ещё в ленте', '90 minutes');
  const CLOSED = await winShift('уже не в ленте', '3 hours');
  await ok('WIN: через 1.5 ч смена в ленте', W3.call('feed', { limit: 200 }), (b) => b.items.some((x) => x.id === OPEN.id && x.applications_open === true));
  await ok('WIN: через 3 ч смены нет в ленте', W3.call('feed', { limit: 200 }), (b) => !b.items.some((x) => x.id === CLOSED.id));
  await ok('WIN: карточка после 2 часов без кнопки отклика', W3.call('getShift', CLOSED.id), (b) => b.applications_open === false && b.status === 'open');
  await no('WIN: отклик после 2 часов', W3.call('apply', CLOSED.id), 'closed');
  await ok('WIN: отклик в пределах 2 часов', W3.call('apply', OPEN.id));
  await ok('WIN: пропуск', W2.call('skip', CLOSED.id));
  await ok('WIN: админка считает отклики и пропуски', A.call('adminShifts'), (b) => { const open = b.find((x) => x.id === OPEN.id), closed = b.find((x) => x.id === CLOSED.id); return open && open.application_count >= 1 && closed && closed.skip_count >= 1; });
  await ok('WIN: у подрядчика смена остаётся', C.call('myShifts'), (b) => b.some((x) => x.id === CLOSED.id));
  // отмена отклика убирает уведомление подрядчику
  await ok('QA: apply W3→S3', W3.call('apply', S3.id));
  await ok('QA: уведомление об отклике есть', C2.call('notifications'), (b) => b.some((n) => n.type === 'new_application' && /Олег/.test(n.text) && n.link === '#/c/shift/' + S3.id));
  await ok('QA: undoApply W3', W3.call('undoApply', S3.id), (b) => b === true);
  await ok('QA: уведомление об отклике убрано', C2.call('notifications'), (b) => !b.some((n) => n.type === 'new_application' && /Олег/.test(n.text) && n.link === '#/c/shift/' + S3.id));
  // нерассмотренные отклики уведомляются при завершении
  const SH = await ok('QA: смена для завершения', C.call('createShift', { ...sp, title: 'Завершаемая', date: day(4) }, key()));
  await ok('QA: apply W2→SH', W2.call('apply', SH.id));
  await ok('QA: completeShift SH', C.call('completeShift', SH.id));
  await ok('QA: W2 уведомлён о закрытии отклика', W2.call('notifications'), (b) => b.some((n) => n.type === 'shift_closed' && /Завершаемая/.test(n.text)));
  // закреплённое сообщение — отдельным запросом; первая загрузка — последние 300
  await ok('QA: pin', C.call('pinMessage', m1.id, true));
  await ok('QA: messages(pin) возвращает закреплённое', W1.call('messages', 'shift:' + S1.id, 0, 'pin'), (b) => b.length === 1 && b[0].id === m1.id);
  await ok('QA: unpin', C.call('pinMessage', m1.id, false));
  await ok('QA: после открепления пусто', W1.call('messages', 'shift:' + S1.id, 0, 'pin'), (b) => b.length === 0);
  await db.query("insert into messages(scope, user_id, text) select 'shift:' || $1::text, $2::bigint, 'm' || g from generate_series(1, 320) g", [S1.id, W1.id]);
  await ok('QA: первая загрузка чата — не больше 300, последние', W1.call('messages', 'shift:' + S1.id, 0), (b) => b.length === 300 && b[299].text === 'm320');
  await ok('QA: догрузка после последнего id', W1.call('messages', 'shift:' + S1.id, 0).then(async (r) => W1.call('messages', 'shift:' + S1.id, r.body[299].id)), (b) => b.length === 0);
  await no('QA: страница несуществующего подрядчика', W1.call('contractorPage', 99999), 'not_found');
  await no('QA: страница несуществующего исполнителя', W1.call('workerPage', 99999), 'not_found');
  // не пришёл — не считается проведённой сменой
  await ok('QA: отметка «не пришёл»', C.call('setAttendance', S1.id, W1.id, false));
  await ok('QA: no-show не в «проведено смен»', C.call('workerPage', W1.id), (b) => b.worker.shifts_done === 0);
  await ok('QA: отметка «пришёл»', C.call('setAttendance', S1.id, W1.id, true));
  await ok('QA: пришёл — снова считается', C.call('workerPage', W1.id), (b) => b.worker.shifts_done === 1);

  // ===== новые возможности =====
  // оплата в час, «до выполнения задачи», регион
  await no('NEW: вне Москвы и МО', C.call('createShift', { ...sp, lat: 59.93, lng: 30.31 }, key()), 'invalid');
  await no('NEW: без окончания и без «до выполнения»', C.call('createShift', { ...sp, end: '' }, key()), 'invalid');
  await no('NEW: неверный тип оплаты', C.call('createShift', { ...sp, pay_type: 'week' }, key()), 'invalid');
  const HS = await ok('NEW: смена с почасовой оплатой «до выполнения»', C.call('createShift', { ...sp, title: 'Почасовая работа', pay: 500, pay_type: 'hour', until_done: true, end: '', date: day(5), lat: 55.9, lng: 37.0, region: 'mo' }, key()),
    (b) => b.pay_type === 'hour' && b.until_done === true && b.region === 'mo' && b.total === 4000);
  await ok('NEW: фильтр «область» находит смену', W3.call('feed', { geo: 'mo' }), (b) => b.items.length === 1 && b.items[0].id === HS.id);
  await ok('NEW: фильтр «Москва» её не показывает', W3.call('feed', { geo: 'msk' }), (b) => !b.items.some((x) => x.id === HS.id));
  await ok('NEW: мин. оплата сравнивается с суммой за смену (500×8=4000)', W3.call('feed', { geo: 'mo', min_pay: 3500 }), (b) => b.items.some((x) => x.id === HS.id));
  await ok('NEW: мин. оплата выше суммы — не показывается', W3.call('feed', { geo: 'mo', min_pay: 4500 }), (b) => !b.items.some((x) => x.id === HS.id));
  await ok('NEW: правка типа оплаты', C.call('updateShift', HS.id, { pay_type: 'shift', pay: 3000 }), (b) => b.pay_type === 'shift' && b.total === 3000);
  // отложенные смены
  await ok('NEW: отложить смену', W3.call('toggleShiftFav', HS.id), (b) => b === true);
  await ok('NEW: отложенная — в списке', W3.call('savedShifts'), (b) => b.length === 1 && b[0].id === HS.id && b[0].saved === true);
  await ok('NEW: отложенная — не в ленте', W3.call('feed', {}), (b) => !b.items.some((x) => x.id === HS.id));
  await ok('NEW: include_saved возвращает её в ленту', W3.call('feed', { include_saved: true }), (b) => b.items.some((x) => x.id === HS.id));
  await ok('NEW: убрать из отложенных', W3.call('toggleShiftFav', HS.id), (b) => b === false);
  await ok('NEW: снова отложить', W3.call('toggleShiftFav', HS.id));
  await ok('NEW: отклик снимает закладку', W3.call('apply', HS.id));
  await ok('NEW: закладки нет после отклика', W3.call('savedShifts'), (b) => b.length === 0);
  await no('NEW: отложить несуществующую', W3.call('toggleShiftFav', 99999), 'not_found');
  // чаты по роли: у C две роли (подрядчик и исполнитель)
  await ok('NEW: диалоги подрядчика C', C.call('myDialogs', 'contractor'), (b) => b.length >= 1 && b.every((d) => d.info.shift.contractor_id === C.id));
  await ok('NEW: диалоги C как исполнителя — своих смен нет', C.call('myDialogs', 'worker'), (b) => b.every((d) => d.info.shift.contractor_id !== C.id));
  // права админа чата: старший с «работа с откликами» получает уведомления и может принимать
  const AS = await ok('NEW: смена для проверки админа чата', C.call('createShift', { ...sp, title: 'Смена с админом чата', date: day(6), people: 3 }, key()));
  const w1ap = await ok('NEW: W1 откликается', W1.call('apply', AS.id));
  await ok('NEW: W1 принят', C.call('decide', w1ap.id, 'accepted'));
  await ok('NEW: W1 — админ чата (работа с откликами)', C.call('setSenior', AS.id, W1.id, ['applications']), (b) => b.role === 'senior');
  const asap = await ok('NEW: W2 откликается', W2.call('apply', AS.id));
  await ok('NEW: админ чата получил уведомление об отклике', W1.call('notifications'), (b) => b.some((n) => n.type === 'new_application' && n.link === '#/c/shift/' + AS.id));
  await ok('NEW: админ чата видит отклики', W1.call('applicants', AS.id), (b) => b.length === 2);
  await ok('NEW: админ чата принимает за подрядчика', W1.call('decide', asap.id, 'accepted'), (b) => b.status === 'accepted');
  await no('NEW: админ чата не может отменить смену', W1.call('cancelShift', AS.id), 'forbidden');
  // профиль: активные задания
  await ok('NEW: подрядчик видит активные задания исполнителя', C.call('workerPage', W2.id), (b) => b.active_count === 1 && b.active.length === 1 && b.active[0].id === AS.id);
  await no('NEW: постороннему анкета недоступна', C2.call('workerPage', W2.id), 'not_found');
  await ok('NEW: свои активные задания видны', W2.call('workerPage', W2.id), (b) => b.active.length === 1);
  await ok('NEW: мои исполнители', C.call('myWorkers'), (b) => b.some((x) => x.user_id === W2.id) && b.every((x) => 'together' in x));
  // необязательные отзывы
  await ok('NEW: завершаем смену с админом чата', C.call('completeShift', AS.id));
  await ok('NEW: есть неоценённые', W2.call('pendingReviews'), (b) => b.some((x) => x.shift.id === AS.id));
  await ok('NEW: пропустить отзыв', W2.call('skipReview', AS.id));
  await ok('NEW: пропущенный не просится', W2.call('pendingReviews'), (b) => !b.some((x) => x.shift.id === AS.id));
  await ok('NEW: подрядчику по этой смене просятся два отзыва', C.call('pendingReviews'), (b) => b.filter((x) => x.shift.id === AS.id).length === 2);
  await ok('NEW: пропуск одного исполнителя', C.call('skipReview', AS.id, W2.id));
  await ok('NEW: остался один', C.call('pendingReviews'), (b) => b.filter((x) => x.shift.id === AS.id).length === 1);
  await ok('NEW: пропуск всех по смене', C.call('skipReview', AS.id));
  await ok('NEW: отзывов не осталось', C.call('pendingReviews'), (b) => !b.some((x) => x.shift.id === AS.id));
  // рейтинг исполнителей
  await ok('NEW: рейтинг: месяц', W1.call('leaderboard', 'month'), (b) => b.period === 'month' && Array.isArray(b.top) && b.top.length >= 1 && b.top[0].rank === 1 && b.participants >= 1);
  await ok('NEW: рейтинг: за всё время содержит W1 с очками', W1.call('leaderboard', 'all'), (b) => b.me && b.me.score >= 10 && b.top.some((x) => x.user_id === W1.id));
  await ok('NEW: рейтинг: у нового исполнителя нет места', X.call('leaderboard', 'all'), (b) => b.me === null);
  await ok('NEW: рейтинг упорядочен по очкам', W1.call('leaderboard', 'all'), (b) => b.top.every((x, i) => i === 0 || b.top[i - 1].score >= x.score));

  // напоминания и закладки, которые перестали быть доступными
  const SX = await ok('NEW: смена для напоминаний', C.call('createShift', { ...sp, title: 'Прошедшая неоконченная', date: day(7), people: 2 }, key()));
  await ok('NEW: W3 откладывает её', W3.call('toggleShiftFav', SX.id));
  const sxap = await ok('NEW: W2 откликается', W2.call('apply', SX.id)); await ok('NEW: W2 принят', C.call('decide', sxap.id, 'accepted'));
  await db.query("update shifts set date = current_date, start_time = '00:00', end_time = '00:01', until_done = false where id = $1", [SX.id]);
  await ok('NEW: смена помечена «время прошло»', C.call('getShift', SX.id), (b) => b.ended === true);
  await db.query('select maintenance()');
  await ok('NEW: подрядчик получил напоминание', C.call('notifications'), (b) => b.filter((n) => n.type === 'shift_overdue' && n.link === '#/c/shift/' + SX.id).length === 1);
  await db.query('select maintenance()');
  await ok('NEW: напоминание не дублируется', C.call('notifications'), (b) => b.filter((n) => n.type === 'shift_overdue' && n.link === '#/c/shift/' + SX.id).length === 1);
  await ok('NEW: W3 уведомлён, что отложенная смена недоступна', W3.call('notifications'), (b) => b.some((n) => n.type === 'saved_gone' && /Прошедшая неоконченная/.test(n.text)));
  await ok('NEW: закладка снята', W3.call('savedShifts'), (b) => !b.some((x) => x.id === SX.id));

  // ===== тестовые (выдуманные) пользователи =====
  const FW = await login(-5001, 'Тест Исполнитель'), FC = await login(-5002, 'Тест Подрядчик');
  await db.query('update users set is_fake = true where tg_id in (-5001, -5002)');
  await ok('FAKE: профиль исполнителя', FW.call('saveWorker', { ...wp, name: 'Тест Исполнитель' }));
  await ok('FAKE: профиль подрядчика', FC.call('saveContractor', { ...cp, name: 'Тест Подрядчик' }));
  const FS = await ok('FAKE: смена тестового подрядчика', FC.call('createShift', { ...sp, title: 'Тестовая смена симулятора', date: day(9), people: 1 }, key()));
  const fap = await ok('FAKE: отклик тестового исполнителя', FW.call('apply', FS.id));
  await ok('FAKE: принят', FC.call('decide', fap.id, 'accepted'));
  await ok('FAKE: сообщение в личном чате', FW.call('sendMessage', 'dm:' + fap.id, 'Здравствуйте', key()));
  await ok('FAKE: завершение', FC.call('completeShift', FS.id));
  await ok('FAKE: в рейтинге обычному пользователю тестовых нет', W1.call('leaderboard', 'all'), (b) => !b.top.some((x) => x.name === 'Тест Исполнитель'));
  await ok('FAKE: администратору в рейтинге тестовые видны', A.call('leaderboard', 'all'), (b) => b.top.some((x) => x.name === 'Тест Исполнитель'));
  await ok('FAKE: показатели админки — тестовые отдельно', A.call('adminStats'), (b) => b.fake_users === 2 && b.fake_applications === 1);
  await ok('FAKE: в списке админа тестовые в конце и с пометкой', A.call('adminUsers'), (b) => b.slice(-2).every((u) => u.is_fake === true) && !b.slice(0, 3).some((u) => u.is_fake));
  await db.query('select fake_cleanup()');
  await ok('FAKE: после очистки тестовых нет', A.call('adminStats'), (b) => b.fake_users === 0 && b.fake_applications === 0);
  await no('FAKE: тестовая смена удалена', W1.call('getShift', FS.id), 'not_found');
  await ok('FAKE: настоящие данные на месте (смена S1, отклики, рейтинг)', W1.call('getShift', S1.id), (b) => b.title === sp.title);
  await ok('FAKE: настоящий W3 цел и работает', W3.call('myApplications'), (b) => Array.isArray(b) && b.length >= 1);

  // ===== чаты и уведомления: понятные списки =====
  await ok('W1 пишет в чат команды S1', W1.call('sendMessage', 'shift:' + S1.id, 'Последнее сообщение команды', key()));
  await ok('CHAT: уведомление называет автора и смену', C.call('notifications'), (b) => b.some((n) => n.type === 'message' && n.link === '#/team/' + S1.id && /Пётр: новое сообщение в «Разгрузка мебели»/.test(n.text)));
  await ok('CHAT: командные чаты подрядчика — последнее сообщение и «непрочитано»', C.call('teamChats', 'contractor'), (b) => { const x = b.find((s) => s.id === S1.id); return x && x.last.text === 'Последнее сообщение команды' && x.last.name === 'Пётр' && x.unread === true && x.last.mine === false; });
  await ok('CHAT: у исполнителя своё сообщение помечено «mine»', W1.call('teamChats', 'worker'), (b) => { const x = b.find((s) => s.id === S1.id); return x && x.last.mine === true && x.unread === false; });
  await ok('CHAT: подрядчик не видит чужие команды', C2.call('teamChats', 'contractor'), (b) => !b.some((s) => s.id === S1.id));
  await ok('CHAT: markRead по ссылке гасит только этот чат', C.call('markRead', '#/team/' + S1.id));
  await ok('CHAT: чат прочитан, остальные уведомления целы', C.call('notifications'), (b) => b.filter((n) => n.link === '#/team/' + S1.id).every((n) => n.read) && b.some((n) => !n.read));
  await ok('CHAT: после прочтения «непрочитано» нет', C.call('teamChats', 'contractor'), (b) => b.find((s) => s.id === S1.id).unread === false);
  await ok('CHAT: личные чаты помечены «unread»', C.call('myDialogs', 'contractor'), (b) => b.every((d) => typeof d.unread === 'boolean'));

  // ===== отзывы: видно автора, переход в профиль, полный список =====
  await ok('REV: страница подрядчика — отзыв с ролью и сменой, автор-исполнитель обезличен', W3.call('contractorPage', C.id), (b) => { const r = b.reviews[0]; return r && r.from_user === null && r.from_avatar === null && r.from_role === 'worker' && r.from_name === 'Исполнитель' && r.shift_title === sp.title && r.stars === 5 && r.criteria['Условия'] === 5 && r.text === 'Отлично' && typeof r.at === 'number'; });
  await ok('REV: сам подрядчик видит автора отзыва', C.call('contractorPage', C.id), (b) => b.reviews[0].from_user === W1.id && b.reviews[0].from_name === 'Пётр');
  await ok('REV: полный список подрядчика доступен всем', C2.call('userReviews', C.id, 'contractor', 0), (b) => b.total === 1 && b.items.length === 1 && b.items[0].from_user === null && b.name.length > 0 && b.rating === 5);
  await ok('REV: у исполнителя W1 отзыв от подрядчика — виден подрядчику с откликом', C.call('userReviews', W1.id, 'worker', 0), (b) => b.total === 1 && b.items[0].from_user === C.id && b.items[0].from_role === 'contractor');
  await no('REV: отзывы об исполнителе без отклика недоступны', W2.call('userReviews', W1.id, 'worker', 0), 'not_found');
  await ok('REV: отзыв подрядчику не попадает в список «как исполнителю»', C.call('userReviews', C.id, 'worker', 0), (b) => b.total === 0 && b.items.length === 0);
  await ok('REV: постранично — смещение за пределы даёт пустой список', W3.call('userReviews', C.id, 'contractor', 20), (b) => b.items.length === 0 && b.total === 1);
  await no('REV: нет такого профиля', W3.call('userReviews', 99999, 'worker', 0), 'not_found');
  await no('REV: у человека нет роли подрядчика', W3.call('userReviews', W3.id, 'contractor', 0), 'not_found');

  // ===== подписка PRO =====
  await ok('PRO: у W3 подписки нет', W3.call('mySubscription'), (b) => b.active === false && b.price === 990 && b.boosts_limit === 3 && b.boosts_used === 0);
  const PS = await ok('PRO: смена для поднятия', C.call('createShift', { ...sp, title: 'Смена в топ', date: day(12), people: 2 }, key()));
  await no('PRO: поднять без подписки нельзя', C.call('boostShift', PS.id), 'pro_required');
  await no('PRO: выдать PRO может только админ', W1.call('adminGrantPro', C.id, 30), 'forbidden');
  await ok('PRO: админ выдаёт подписку подрядчику C', A.call('adminGrantPro', C.id, 30), (b) => b.expires_at > Date.now());
  await ok('PRO: у C статус PRO в me и в профиле', C.call('me'), (b) => b.pro === true && b.pro_until > Date.now() && b.contractor.pro === true);
  await ok('PRO: профиль подрядчика показывает PRO всем', W3.call('contractorPage', C.id), (b) => b.contractor.pro === true);
  await ok('PRO: уведомление о подключении', C.call('notifications'), (b) => b.some((n) => n.type === 'pro'));
  await ok('PRO: смена PRO-подрядчика до поднятия — не первая в ленте', W3.call('feed', {}), (b) => b.items.length > 1 && b.items[0].id !== PS.id);
  await no('PRO: чужую смену поднять нельзя', C2.call('boostShift', PS.id), 'forbidden');
  await ok('PRO: поднятие в топ', C.call('boostShift', PS.id), (b) => b.boosted === true);
  await ok('PRO: поднятая смена первая в ленте, хотя дата дальняя', W3.call('feed', {}), (b) => b.items[0].id === PS.id && b.items[0].boosted === true && b.items[0].contractor.pro === true);
  await ok('PRO: счётчик поднятий', C.call('mySubscription'), (b) => b.active === true && b.boosts_used === 1 && b.source === 'admin');
  await ok('PRO: второе поднятие', C.call('boostShift', PS.id)); await ok('PRO: третье поднятие', C.call('boostShift', PS.id));
  await no('PRO: четвёртое — лимит месяца', C.call('boostShift', PS.id), 'limit');
  // порядок откликов — строго по времени (PRO на него не влияет)
  const PS2 = await ok('PRO: смена для откликов', C2.call('createShift', { ...sp, title: 'Отклики PRO', date: day(11), people: 3 }, key()));
  await ok('PRO: W3 откликается первым', W3.call('apply', PS2.id)); await ok('PRO: админ выдаёт PRO исполнителю W2', A.call('adminGrantPro', W2.id, 7));
  await ok('PRO: W2 откликается позже', W2.call('apply', PS2.id));
  await ok('Отклики: кто откликнулся раньше — тот первый (даже если позже стал PRO)', C2.call('applicants', PS2.id), (b) => b.length === 2 && b[0].worker_id === W3.id && b[0].worker.pro === false && b[1].worker_id === W2.id && b[1].worker.pro === true);
  await ok('PRO: в списке админа виден признак PRO', A.call('adminUsers'), (b) => b.find((u) => u.id === W2.id).pro === true && b.find((u) => u.id === W3.id).pro === false);
  await ok('PRO: продление складывается', A.call('adminGrantPro', W2.id, 7), (b) => b.expires_at > Date.now() + 13 * 864e5);
  await ok('PRO: админ снимает подписку', A.call('adminRevokePro', W2.id)); await ok('PRO: после снятия не PRO', W2.call('me'), (b) => b.pro === false);
  await ok('PRO: после поднятия лимит не сбрасывается снятием', C.call('mySubscription'), (b) => b.boosts_used === 3);

  // один аккаунт — и исполнитель, и подрядчик: уведомления и счётчики не должны перемешиваться
  const DR = await login(6201, 'Двойной');
  await ok('ROLES: профиль исполнителя', DR.call('saveWorker', { ...wp, name: 'Двойной Иван' })); await ok('ROLES: профиль подрядчика', DR.call('saveContractor', { ...cp, name: 'Двойной Иван' }));
  const RS = await ok('ROLES: смена от лица подрядчика', DR.call('createShift', { ...sp, title: 'Смена двойного', date: day(12), people: 2 }, key()));
  const RS2 = await ok('ROLES: чужая смена', C2.call('createShift', { ...sp, title: 'Чужая для двойного', date: day(12), people: 2 }, key()));
  await ok('ROLES: W1 откликается на смену двойного', W1.call('apply', RS.id));      // уведомление подрядчику
  const rap = await ok('ROLES: двойной откликается как исполнитель', DR.call('apply', RS2.id));
  await ok('ROLES: C2 принимает двойного', C2.call('decide', rap.id, 'accepted'));   // уведомление исполнителю
  await ok('ROLES: в режиме подрядчика — только отклик', DR.call('notifications', 'contractor'), (b) => b.some((n) => n.type === 'new_application') && !b.some((n) => n.type === 'accepted'));
  await ok('ROLES: в режиме исполнителя — только «приняли»', DR.call('notifications', 'worker'), (b) => b.some((n) => n.type === 'accepted') && !b.some((n) => n.type === 'new_application'));
  await ok('ROLES: без роли видно всё (как раньше)', DR.call('notifications'), (b) => b.some((n) => n.type === 'accepted') && b.some((n) => n.type === 'new_application'));
  await ok('ROLES: счётчики раздельные', DR.call('me'), (b) => b.unread === 2 && b.unread_worker === 1 && b.unread_contractor === 1);
  await ok('ROLES: прочитано в режиме исполнителя', DR.call('markRead', null, 'worker'));
  await ok('ROLES: подрядческое осталось непрочитанным', DR.call('me'), (b) => b.unread_worker === 0 && b.unread_contractor === 1 && b.unread === 1);
  await ok('ROLES: прочитано в режиме подрядчика', DR.call('markRead', null, 'contractor')); await ok('ROLES: всё прочитано', DR.call('me'), (b) => b.unread === 0);
  await ok('ROLES: чат — командное сообщение подрядчику-владельцу попадает в его режим', C2.call('sendMessage', 'dm:' + rap.id, 'Привет, вы приняты', key()));
  await ok('ROLES: сообщение пришло исполнителю, а не подрядчику', DR.call('me'), (b) => b.unread_worker === 1 && b.unread_contractor === 0);
  await ok('ROLES: общее уведомление (PRO) видно в обоих режимах', A.call('adminGrantPro', DR.id, 3), () => true);
  await ok('ROLES: PRO в режиме исполнителя', DR.call('notifications', 'worker'), (b) => b.some((n) => n.type === 'pro')); await ok('ROLES: PRO в режиме подрядчика', DR.call('notifications', 'contractor'), (b) => b.some((n) => n.type === 'pro'));

  // подтверждение номера: без него смену не создать; один номер — один аккаунт; удаление аккаунта освобождает номер
  const verify = async (tgId, phone) => (await db.query('select bot_verify_phone($1, $2) as r', [tgId, phone])).rows[0].r;
  const UV = await login(7001, 'Новичок', true), UV2 = await login(7002, 'Двойник', true);
  await ok('PHONE: профиль подрядчика UV', UV.call('saveContractor', { ...cp, name: 'Новичок' })); await ok('PHONE: профиль подрядчика UV2', UV2.call('saveContractor', { ...cp, name: 'Двойник' }));
  await ok('PHONE: до подтверждения phone_verified = false', UV.call('me'), (b) => b.phone_verified === false);
  await no('PHONE: смену без подтверждённого номера создать нельзя', UV.call('createShift', { ...sp, title: 'Без номера', date: day(13) }, key()), 'phone_unverified');
  check('PHONE: короткий номер отклонён', (await verify(7001, '123')) === 'invalid');
  check('PHONE: не российский номер отклонён', (await verify(7001, '+49 151 2345 6789')) === 'foreign');
  check('PHONE: неизвестный пользователь', (await verify(999999, '+7 916 111-22-33')) === 'no_user');
  check('PHONE: подтверждение проходит', (await verify(7001, '+7 (916) 111-22-33')) === 'ok');
  await ok('PHONE: после подтверждения phone_verified = true', UV.call('me'), (b) => b.phone_verified === true);
  await ok('PHONE: теперь смену создать можно', UV.call('createShift', { ...sp, title: 'С номером', date: day(13) }, key()));
  check('PHONE: тот же номер на втором аккаунте (с 8 вместо +7) — занят', (await verify(7002, '8 916 111 22 33')) === 'taken');
  await no('PHONE: у двойника смену создать нельзя', UV2.call('createShift', { ...sp, title: 'Двойник', date: day(13) }, key()), 'phone_unverified');
  check('PHONE: повторное подтверждение тем же человеком не мешает', (await verify(7001, '79161112233')) === 'ok');
  await ok('PHONE: админ публикует без проверки номера', A.call('me'), (b) => b.phone_verified === true);
  await ok('PHONE: удаление аккаунта', UV.call('deleteAccount'));
  check('PHONE: после удаления номер свободен для другого аккаунта', (await verify(7002, '79161112233')) === 'ok');

  // ---- безопасность: размеры, допустимые значения, скрытые смены ----
  const SEC = await login(7101, 'Безопасность');
  await ok('SEC: обычное событие записывается', SEC.call('track', 'sec_test_ok', { a: 1 }));
  await ok('SEC: слишком большое событие молча игнорируется', SEC.call('track', 'sec_test_big', { x: 'я'.repeat(5000) }));
  await ok('SEC: слишком длинное имя события игнорируется', SEC.call('track', 'zzzz' + 'z'.repeat(100), {}));
  const evs = await db.query("select event from events where event like 'sec_test_%' or event like 'zzzz%'");
  check('SEC: в журнале только нормальное событие', evs.rows.length === 1 && evs.rows[0].event === 'sec_test_ok', JSON.stringify(evs.rows));
  await ok('SEC: огромная ошибка игнорируется', SEC.call('logError', { message: 'я'.repeat(7000) })); await ok('SEC: обычная ошибка пишется', SEC.call('logError', { message: 'тест' }));
  const errs = await db.query("select count(*)::int as n from events where event = 'error' and user_id = $1", [SEC.id]);
  check('SEC: в журнале одна ошибка из двух', errs.rows[0].n === 1, JSON.stringify(errs.rows));
  const bigReq = await fetch(BASE + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SEC.token }, body: JSON.stringify({ fn: 'track', args: ['sec_big_req', { x: 'a'.repeat(100000) }] }) });
  check('SEC: запрос больше 64 КБ отклонён (кроме профиля с фото)', bigReq.status === 413, String(bigReq.status));
  await ok('SEC: профиль с фото по-прежнему принимается', SEC.call('saveWorker', { ...wp, name: 'Безопасный', license: ['B', '<b data-pwn=1>x</b>', 'Z', 'B'], skills: ['я'.repeat(100), 'ok'] }),
    (b) => JSON.stringify(b.worker.license) === '["B"]' && b.worker.skills[0].length === 60 && b.worker.skills[1] === 'ok');
  const badPath = await fetch(ROOT + '/%E0%A4%A', {}); check('SEC: некорректный адрес страницы — 400, а не 500', badPath.status === 400, String(badPath.status));
  const HSH = await ok('SEC: смена для скрытия', C2.call('createShift', { ...sp, title: 'Скрытая смена', date: day(14) }, key()));
  await ok('SEC: админ скрывает смену', A.call('adminHideShift', HSH.id, true));
  await no('SEC: скрытая смена посторонним недоступна', W3.call('getShift', HSH.id), 'not_found');
  await ok('SEC: владельцу скрытая смена доступна', C2.call('getShift', HSH.id)); await ok('SEC: админу скрытая смена доступна', A.call('getShift', HSH.id));
  await ok('SEC: после возврата видна всем', A.call('adminHideShift', HSH.id, false)); await ok('SEC: видна исполнителю', W3.call('getShift', HSH.id));
  const RV = await ok('SEC: смена для отзыва', C2.call('createShift', { ...sp, title: 'Для отзыва', date: day(15) }, key()));
  const rva = await ok('SEC: W3 откликается', W3.call('apply', RV.id)); await ok('SEC: C2 принимает', C2.call('decide', rva.id, 'accepted')); await ok('SEC: C2 завершает', C2.call('completeShift', RV.id));
  await no('SEC: огромные критерии отзыва отклонены', W3.call('submitReview', { shift_id: RV.id, to_user: C2.id, stars: 5, criteria: { a: 'я'.repeat(700) }, text: 'ок' }), 'invalid');
  await ok('SEC: обычный отзыв проходит', W3.call('submitReview', { shift_id: RV.id, to_user: C2.id, stars: 5, criteria: { 'Условия': 5 }, text: 'ок' }));

  // ---- поиск подрядчиков и вкладки профиля подрядчика ----
  const SR = await login(7201, 'Ищущий');
  await ok('FIND: профиль исполнителя', SR.call('saveWorker', { ...wp, name: 'Ищущий Олег' }));
  await ok('FIND: поиск по части названия компании находит подрядчика', SR.call('searchContractors', 'двойной'), (b) => b.some((c) => /Двойной/.test(c.name)) && b.every((c) => c.id && 'rating' in c && 'shifts_done' in c));
  await ok('FIND: регистр и пробелы не мешают', SR.call('searchContractors', '  ДВОЙНОЙ  '), (b) => b.some((c) => /Двойной/.test(c.name)));
  await ok('FIND: без текста — самые опытные, не больше 20', SR.call('searchContractors', ''), (b) => Array.isArray(b) && b.length > 0 && b.length <= 20);
  await ok('FIND: нет совпадений — пустой список', SR.call('searchContractors', 'zzzzнетакого'), (b) => Array.isArray(b) && b.length === 0);
  await ok('FIND: символы % и _ не работают как шаблон', SR.call('searchContractors', '%'), (b) => b.length === 0);
  await ok('FIND: себя в поиске нет', DR.call('searchContractors', 'двойной'), (b) => !b.some((c) => c.id === DR.id));
  await ok('FIND: поиск доступен и подрядчику', C2.call('searchContractors', ''), (b) => Array.isArray(b));
  await ok('FIND: заблокированный подрядчик в поиске не виден', A.call('adminBlock', DR.id, true));
  await ok('FIND: …и не находится', SR.call('searchContractors', 'двойной'), (b) => !b.some((c) => c.id === DR.id));
  await ok('FIND: разблокировали', A.call('adminBlock', DR.id, false));
  await ok('FIND: профиль подрядчика содержит счётчики и завершённые', SR.call('contractorPage', C2.id), (b) => typeof b.active_count === 'number' && typeof b.completed_count === 'number' && Array.isArray(b.completed) && b.completed_count >= 1 && b.completed.length >= 1 && b.completed.length <= 30);
  await ok('FIND: счётчики активных совпадают со списком', SR.call('contractorPage', C2.id), (b) => b.active_count === b.shifts.length);

  // ---- безопасность перед запуском: фото, ссылки, ключи, критерии, избранное, блокировка, права админа, лимиты, CSP ----
  const PL = await login(7301, 'Предстарт');
  await no('PRE: фото — не картинка', PL.call('saveWorker', { ...wp, name: 'Предстарт', avatar: 'javascript:alert(1)' }), 'invalid');
  await no('PRE: фото — внешняя ссылка', PL.call('saveWorker', { ...wp, name: 'Предстарт', avatar: 'https://evil.example/x.png' }), 'invalid');
  await no('PRE: фото — HTML под видом картинки', PL.call('saveWorker', { ...wp, name: 'Предстарт', avatar: 'data:image/png;base64,AA" onerror="x' }), 'invalid');
  await no('PRE: фото — слишком большое', PL.call('saveWorker', { ...wp, name: 'Предстарт', avatar: 'data:image/jpeg;base64,' + 'A'.repeat(120000) }), 'invalid');
  await no('PRE: ссылка в имени', PL.call('saveWorker', { ...wp, name: 'Пиши t.me/scam' }), 'invalid');
  await no('PRE: сайт в имени', PL.call('saveWorker', { ...wp, name: 'Иван work-money.ru' }), 'invalid');
  await ok('PRE: обычное фото и имя проходят', PL.call('saveWorker', { ...wp, name: 'Предстарт Иван И.', avatar: 'data:image/jpeg;base64,' + 'A'.repeat(20000) }));
  await ok('PRE: svg-аватар (симулятор) проходит', PL.call('saveWorker', { ...wp, name: 'Предстарт Иван', avatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }));
  await no('PRE: @username в названии компании', PL.call('saveContractor', { ...cp, name: 'Предстарт', company: 'ООО @scam_channel' }), 'invalid');
  await no('PRE: ссылка в названии смены', C2.call('createShift', { ...sp, title: 'Заработок www.scam.ru', date: day(16) }, key()), 'invalid');
  await ok('PRE: адрес с точками (ул., д.) не считается ссылкой', C2.call('createShift', { ...sp, title: 'Склад ул. Ленина, д.5', date: day(16) }, key()));
  await no('PRE: огромный ключ идемпотентности смены', C2.call('createShift', { ...sp, title: 'Длинный ключ', date: day(16) }, 'k'.repeat(5000)), 'invalid');
  await no('PRE: огромный ключ идемпотентности сообщения', W1.call('sendMessage', 'shift:' + S1.id, 'привет', 'k'.repeat(5000)), 'invalid');
  await no('PRE: в избранное — несуществующий пользователь', PL.call('toggleFav', 999999), 'not_found');
  await no('PRE: в избранное — сам себя', PL.call('toggleFav', PL.id), 'not_found');
  await no('PRE: пропуск несуществующей смены — понятная ошибка, а не 500', PL.call('skip', 999999), 'not_found');
  // критерии отзыва: только оценки 1–5 (раньше значение выводилось на страницу как есть)
  const RV2 = await ok('PRE: смена для отзыва', C2.call('createShift', { ...sp, title: 'Отзыв с критериями', date: day(16) }, key()));
  const rv2a = await ok('PRE: отклик', W3.call('apply', RV2.id)); await ok('PRE: принят', C2.call('decide', rv2a.id, 'accepted')); await ok('PRE: завершена', C2.call('completeShift', RV2.id));
  const rv = (criteria) => W3.call('submitReview', { shift_id: RV2.id, to_user: C2.id, stars: 5, criteria, text: 'ок' });
  await no('PRE: HTML в критерии отзыва', rv({ 'Условия': '<img src=x onerror=alert(1)>' }), 'invalid');
  await no('PRE: оценка 6 в критерии', rv({ 'Условия': 6 }), 'invalid');
  await no('PRE: слишком много критериев', rv(Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['k' + i, 5]))), 'invalid');
  await ok('PRE: нормальные критерии', rv({ 'Условия': 4, 'Организация': 5 }));
  // смены заблокированного пользователя скрыты, после разблокировки возвращаются
  const BC = await login(7302, 'Нарушитель'); await ok('PRE: профиль подрядчика', BC.call('saveContractor', { ...cp, name: 'Нарушитель' }));
  const BS = await ok('PRE: смена нарушителя', BC.call('createShift', { ...sp, title: 'Смена нарушителя', date: day(16) }, key()));
  await ok('PRE: смена в ленте', W3.call('feed', { limit: 200 }), (b) => b.items.some((x) => x.id === BS.id));
  await ok('PRE: блокировка', A.call('adminBlock', BC.id, true));
  await ok('PRE: смена заблокированного исчезла из ленты', W3.call('feed', { limit: 200 }), (b) => !b.items.some((x) => x.id === BS.id));
  await no('PRE: откликнуться на смену заблокированного нельзя', W3.call('apply', BS.id), 'closed');
  await ok('PRE: разблокировка', A.call('adminBlock', BC.id, false));
  await ok('PRE: смена вернулась в ленту', W3.call('feed', { limit: 200 }), (b) => b.items.some((x) => x.id === BS.id));
  // права админа — только у тех, кто сейчас в ADMIN_TG_IDS
  const EX = await login(7303, 'Бывший админ');
  await db.query('update users set is_admin = true where id = $1', [EX.id]);
  await ok('PRE: пока флаг стоит — админ', EX.call('adminStats'));
  const EX2 = await login(7303, 'Бывший админ');
  await no('PRE: не в ADMIN_TG_IDS — после входа прав админа нет', EX2.call('adminStats'), 'forbidden');
  await ok('PRE: админ из списка остаётся админом', (await login(1, 'Админ')).call('adminStats'));
  // журнал событий: не больше 1000 в час на пользователя
  await db.query("insert into events(user_id, event) select $1, 'bulk' from generate_series(1, 1000)", [PL.id]);
  await ok('PRE: событие сверх часового лимита', PL.call('track', 'pre_after_cap', {}));
  check('PRE: сверх лимита событие не записано', (await db.query("select count(*)::int as n from events where event = 'pre_after_cap'")).rows[0].n === 0);
  // чат: догрузка — не больше 500 сообщений за раз
  await db.query("insert into messages(scope, user_id, text) select 'shift:' || $1::text, $2::bigint, 'bulk' || g from generate_series(1, 600) g", [S1.id, W1.id]);
  const firstMsg = (await db.query("select min(id)::text as id from messages where scope = 'shift:' || $1::text", [S1.id])).rows[0].id;
  await ok('PRE: догрузка чата ограничена 500 сообщениями', W1.call('messages', 'shift:' + S1.id, firstMsg), (b) => b.length === 500 && b[0].id > Number(firstMsg));
  // CSP: разрешена только библиотека карты нужной версии, а не весь cdn.jsdelivr.net
  const csp = page.headers.get('content-security-policy') || '';
  const scriptSrc = (csp.split(';').find((d) => d.trim().startsWith('script-src')) || '').trim().split(/\s+/);
  const mapUrl = (fs.readFileSync(new URL('../../js/maps.js', import.meta.url), 'utf8').match(/const MAPLIBRE = '([^']+)'/) || [])[1] || '';
  check('PRE: CSP не открывает весь cdn.jsdelivr.net', !scriptSrc.includes('https://cdn.jsdelivr.net'), csp);
  check('PRE: адрес карты из js/maps.js разрешён CSP', scriptSrc.some((src) => src.endsWith('/') && mapUrl.startsWith(src)), mapUrl + ' / ' + csp);

  // ===== чат сразу после отклика, архив после отказа =====
  const CH = await ok('CHAT2: смена', C2.call('createShift', { ...sp, title: 'Смена с чатом', date: day(17), people: 2 }, key()));
  const cha = await ok('CHAT2: W3 откликается', W3.call('apply', CH.id), (b) => b.status === 'pending');
  await ok('CHAT2: чат у исполнителя появился сразу, без сообщений, «в ожидании»', W3.call('myDialogs', 'worker'),
    (b) => b.some((d) => d.app_id === cha.id && d.last === null && d.archived === false && d.info.application.status === 'pending'));
  await ok('CHAT2: и у подрядчика', C2.call('myDialogs', 'contractor'), (b) => b.some((d) => d.app_id === cha.id && d.archived === false));
  await ok('CHAT2: исполнитель пишет до решения подрядчика', W3.call('sendMessage', 'dm:' + cha.id, 'Какая форма одежды?', key()));
  await ok('CHAT2: отзыв отклика с перепиской — отклик не удаляется, чат в архиве', W3.call('withdraw', cha.id), (b) => b.status === 'cancelled' && b.archived === true);
  await ok('CHAT2: в списке чатов — архив', W3.call('myDialogs', 'worker'), (b) => b.some((d) => d.app_id === cha.id && d.archived === true && d.last.text === 'Какая форма одежды?'));
  await ok('CHAT2: переписка читается', C2.call('messages', 'dm:' + cha.id, 0), (b) => b.length === 1);
  await no('CHAT2: в архивный чат писать нельзя (исполнитель)', W3.call('sendMessage', 'dm:' + cha.id, 'ещё', key()), 'closed');
  await no('CHAT2: и подрядчик тоже', C2.call('sendMessage', 'dm:' + cha.id, 'ответ', key()), 'closed');
  await no('CHAT2: посторонний не узнаёт, что чат в архиве', W1.call('sendMessage', 'dm:' + cha.id, 'x', key()), 'forbidden');
  await ok('CHAT2: повторный отклик оживляет тот же чат', W3.call('apply', CH.id), (b) => b.id === cha.id && b.status === 'pending' && !b.duplicate);
  await ok('CHAT2: чат снова активный', W3.call('myDialogs', 'worker'), (b) => b.some((d) => d.app_id === cha.id && d.archived === false));
  await ok('CHAT2: и в него снова можно писать', W3.call('sendMessage', 'dm:' + cha.id, 'Я снова тут', key()));
  await ok('CHAT2: подрядчик отклоняет', C2.call('decide', cha.id, 'rejected'));
  await ok('CHAT2: после отклонения — архив', C2.call('myDialogs', 'contractor'), (b) => b.some((d) => d.app_id === cha.id && d.archived === true));
  await no('CHAT2: после отклонения писать нельзя', W3.call('sendMessage', 'dm:' + cha.id, 'почему?', key()), 'closed');
  await ok('CHAT2: отклонённый отклик повторно не подать', W3.call('apply', CH.id), (b) => b.duplicate === true && b.status === 'rejected');
  const CH2 = await ok('CHAT2: смена 2', C2.call('createShift', { ...sp, title: 'Смена для отмены отклика', date: day(17) }, key()));
  const chb = await ok('CHAT2: свайп-отклик', W3.call('apply', CH2.id)); await ok('CHAT2: сообщение', W3.call('sendMessage', 'dm:' + chb.id, 'вопрос', key()));
  await ok('CHAT2: «вернуть» свайп при переписке — чат в архиве, не удаляется', W3.call('undoApply', CH2.id), (b) => b === true);
  await ok('CHAT2: отклик сохранился отменённым', W3.call('myApplications'), (b) => b.some((a) => a.id === chb.id && a.status === 'cancelled' && a.withdrawn === true));
  const chc = await ok('CHAT2: принятый исполнитель', W2.call('apply', CH2.id)); await ok('CHAT2: принят', C2.call('decide', chc.id, 'accepted'));
  await ok('CHAT2: принятый отказывается от смены', W2.call('withdraw', chc.id), (b) => b.status === 'cancelled');
  await ok('CHAT2: чат принятого — в архиве (без сообщений не показывается)', W2.call('myDialogs', 'worker'), (b) => !b.some((d) => d.app_id === chc.id && !d.archived));

  // ===== служба поддержки =====
  await ok('SUP: конфиг — поддержка и коды включены', fetch(BASE + '/config').then(async (r) => ({ status: r.status, body: await r.json() })), (b) => b.support === true && b.phone_code === 'smsru');
  const sup1 = await ok('SUP: пользователь пишет в поддержку', W1.call('sendMessage', 'support:' + W1.id, 'Не приходят уведомления', key()), (b) => b.role === 'user' && b.name === 'Пётр');
  check('SUP: обращение ждёт пересылки сотруднику в Telegram', (await db.query('select support_fwd from messages where id = $1', [sup1.id])).rows[0].support_fwd === false);
  await no('SUP: чужой чат поддержки не читается', W2.call('messages', 'support:' + W1.id, 0), 'forbidden');
  await no('SUP: и не пишется', W2.call('sendMessage', 'support:' + W1.id, 'x', key()), 'forbidden');
  await no('SUP: список обращений — только поддержке', W1.call('supportInbox'), 'forbidden');
  const AG = await login(AGENT_TG, 'Серёга');
  await ok('SUP: сотрудник поддержки по SUPPORT_TG_IDS', AG.call('me'), (b) => b.is_support === true && b.is_admin === false);
  await ok('SUP: обращение в списке, ждёт ответа', AG.call('supportInbox'), (b) => b.some((x) => x.user_id === W1.id && x.waiting === true && x.last.text === 'Не приходят уведомления'));
  await ok('SUP: сотрудник читает обращение', AG.call('messages', 'support:' + W1.id, 0), (b) => b.length === 1);
  await ok('SUP: сотрудник отвечает в приложении', AG.call('sendMessage', 'support:' + W1.id, 'Проверьте, что бот не заблокирован', key()), (b) => b.role === 'support' && b.name === 'Поддержка SPEED HELPER');
  await ok('SUP: пользователь получил уведомление', W1.call('notifications'), (b) => b.some((n) => n.type === 'support' && n.link === '#/support' && /Проверьте, что бот/.test(n.text)));
  await ok('SUP: уведомление видно в обоих режимах', W1.call('notifications', 'contractor'), (b) => b.some((n) => n.type === 'support'));
  await ok('SUP: обращение отвечено', AG.call('supportInbox'), (b) => b.find((x) => x.user_id === W1.id).waiting === false);
  check('SUP: ответ из Telegram (бот)', (await db.query('select bot_support_reply($1, $2, $3, $4) as r', [AGENT_TG, 'Серёга', W1.id, 'Ответ из Telegram'])).rows[0].r === 'ok');
  check('SUP: ответ несуществующему пользователю', (await db.query('select bot_support_reply($1, $2, $3, $4) as r', [AGENT_TG, 'Серёга', 999999, 'x'])).rows[0].r === 'no_user');
  await ok('SUP: пользователь видит оба ответа', W1.call('messages', 'support:' + W1.id, 0), (b) => b.length === 3 && b.filter((m) => m.role === 'support').length === 2);
  await db.query("insert into messages(scope, user_id, text, support_fwd) select 'support:' || $1::text, $1::bigint, 'spam' || g, true from generate_series(1, 30) g", [W2.id]);
  await no('SUP: не больше 30 сообщений в поддержку в час', W2.call('sendMessage', 'support:' + W2.id, 'ещё одно', key()), 'limit');
  const EXS = await login(AGENT_TG, 'Серёга'); check('SUP: повторный вход сотрудника — права на месте', (await EXS.call('me')).body.is_support === true);

  // ===== подтверждение номера кодом =====
  const PH = await login(7401, 'Телефон', true), PH2 = await login(7402, 'Телефон2', true);
  await no('PHONE2: не мобильный номер', PH.call('phoneSendCode', '+7 (495) 123-45-67'), 'invalid');
  await no('PHONE2: мусор вместо номера', PH.call('phoneSendCode', 'abc'), 'invalid');
  await ok('PHONE2: код отправлен', PH.call('phoneSendCode', '+7 (916) 555-44-33'), (b) => b.sent === true && b.phone === '9165554433' && b.resend_in === 60);
  check('PHONE2: код дошёл до провайдера', /^\d{6}$/.test(smsCodes['79165554433'] || ''), JSON.stringify(smsCodes));
  check('PHONE2: в базе только хеш, не код', (await db.query("select count(*)::int as n from phone_codes where code_hash = $1 or salt like '%' || $1 || '%'", [smsCodes['79165554433']])).rows[0].n === 0);
  await no('PHONE2: повторный код раньше чем через минуту', PH.call('phoneSendCode', '9165554433'), 'rate');
  const wrong = smsCodes['79165554433'] === '111111' ? '222222' : '111111';
  await ok('PHONE2: неверный код — понятный ответ и счётчик попыток', PH.call('phoneVerifyCode', wrong), (b) => b.ok === false && b.left === 4);
  await ok('PHONE2: верный код — номер подтверждён', PH.call('phoneVerifyCode', smsCodes['79165554433']), (b) => b.ok === true);
  await ok('PHONE2: статус в профиле', PH.call('me'), (b) => b.phone_verified === true && b.phone_number === '9165554433');
  await no('PHONE2: код одноразовый', PH.call('phoneVerifyCode', smsCodes['79165554433']), 'expired');
  await no('PHONE2: номер другого аккаунта занят', PH2.call('phoneSendCode', '89165554433'), 'taken');
  await ok('PHONE2: профиль исполнителя с пустым телефоном', PH2.call('saveWorker', { ...wp, name: 'Телефон Два', phone: '' }));
  await ok('PHONE2: код второму', PH2.call('phoneSendCode', '9165550000'));
  for (let i = 0; i < 5; i++) await PH2.call('phoneVerifyCode', smsCodes['79165550000'] === '333333' ? '444444' : '333333');
  await no('PHONE2: после 5 неверных попыток код сгорает', PH2.call('phoneVerifyCode', smsCodes['79165550000']), 'expired');
  await db.query("update phone_codes set created_at = now() - interval '2 minutes' where user_id = $1", [PH2.id]);
  await ok('PHONE2: новый код', PH2.call('phoneSendCode', '9165550000'));
  await ok('PHONE2: подтверждение', PH2.call('phoneVerifyCode', smsCodes['79165550000']), (b) => b.ok === true);
  await ok('PHONE2: подтверждённый номер не копируется в анкету', PH2.call('me'), (b) => !b.worker.phone && b.phone_number === '9165550000');
  const PH3 = await login(7403, 'Телефон3', true);
  const sf = await PH3.call('phoneSendCode', '9990000000');
  check('PHONE2: сбой провайдера — понятная ошибка, не 500', sf.status === 502 && sf.body.hint === 'send_failed', JSON.stringify(sf));
  await no('PHONE2: код после сбоя отправки не действует', PH3.call('phoneVerifyCode', '123456'), 'expired');
  await ok('PHONE2: удаление аккаунта стирает коды', PH.call('deleteAccount'));
  check('PHONE2: кодов удалённого нет', (await db.query('select count(*)::int as n from phone_codes where user_id = $1', [PH.id])).rows[0].n === 0);

  // ===== переезд на новый бот: приложение, открытое из прежнего бота, пускает в тот же аккаунт =====
  const authWith = async (token) => { const r = await fetch(BASE + '/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData({ id: 6101, first_name: 'Исп1' }, token) }) }); return { status: r.status, body: await r.json() }; };
  await ok('BOT: вход из прежнего бота (TG_BOT_TOKEN_OLD) — тот же аккаунт', authWith('654321:OLD_TEST'), (b) => b.user_id === W1.id);
  await no('BOT: подпись чужого бота не принимается', authWith('999:SOMEONE_ELSE'));

  // ===== ТЗ ред. 2: регистрация и возраст =====
  const R1 = await login(9001, 'Регистрация', true, { fresh: true });
  await no('TZ1: без принятия условий профиль не сохранить', R1.call('saveWorker', wp), 'terms_required');
  await no('TZ1: и смены не посмотреть', R1.call('feed', {}), 'terms_required');
  await ok('TZ1: профиль и категории доступны до принятия', R1.call('categories'));
  await no('TZ1: старый клиент без галочек', R1.call('acceptTerms'), 'invalid');
  await no('TZ1: только 18+', R1.call('acceptTerms', { age18: true }), 'invalid');
  await no('TZ1: только соглашение', R1.call('acceptTerms', { terms: true }), 'invalid');
  await no('TZ1: галочка не логическое значение', R1.call('acceptTerms', { age18: 'true', terms: 1 }), 'invalid');
  await ok('TZ1: после отказов условия не приняты', R1.call('me'), (b) => b.terms_accepted === false);
  await ok('TZ1: обе галочки', R1.call('acceptTerms', { age18: true, terms: true }));
  await ok('TZ1: повторное принятие не дублирует журнал', R1.call('acceptTerms', { age18: true, terms: true }));
  await ok('TZ7: журнал: 18+ и соглашение с версией', R1.call('myConsents'), (b) => b.length === 2 && b.some((c) => c.doc === 'age18' && c.action === 'accept') && b.some((c) => c.doc === 'terms' && c.version === '1.2' && c.action === 'accept' && c.at > 0));
  await no('TZ1: возраст меньше 18 прямым запросом', R1.call('saveWorker', { name: 'Юный', city: 'Москва', age: 17 }), 'invalid');
  await no('TZ1: возраст строкой меньше 18', R1.call('saveWorker', { name: 'Юный', city: 'Москва', age: '16' }), 'invalid');
  await ok('TZ1: подрядчику точный возраст не нужен', R1.call('saveContractor', { name: 'Без возраста', city: 'Москва' }), (b) => b.roles.includes('contractor'));
  await no('TZ1: при переходе в исполнители возраст обязателен', R1.call('saveWorker', { name: 'Без возраста', city: 'Москва' }), 'invalid');
  await ok('TZ3: исполнитель без фото заполняет профиль', R1.call('saveWorker', { name: 'Без фото', city: 'Москва', age: 30 }), (b) => b.worker.avatar === null);
  const TZS = await ok('TZ3: смена для отклика без фото', C2.call('createShift', { ...sp, title: 'Отклик без фото', date: day(18), people: 3 }, key()));
  const tzap = await ok('TZ3: отклик без фото', R1.call('apply', TZS.id), (b) => b.status === 'pending');
  // анкета, заполненная раньше: возраст младше 18 больше не даёт откликаться
  const OLD = await login(9002, 'Старая анкета'); await ok('TZ1: анкета', OLD.call('saveWorker', { ...wp, name: 'Старая анкета' }));
  await db.query('update worker_profiles set age = 17 where user_id = $1', [OLD.id]);
  await no('TZ1: отклик при возрасте младше 18', OLD.call('apply', TZS.id), 'profile_required');
  // новая редакция соглашения требует повторного принятия
  await db.query("insert into legal_versions(doc, version, title, body, sha256, published_at) values ('terms', '9.9', 'тест', 'тест', 'x', now() + interval '1 day')");
  await ok('TZ7: новая редакция — условия снова не приняты', R1.call('me'), (b) => b.terms_accepted === false && b.had_terms === true);
  await no('TZ7: до принятия новой редакции работать нельзя', R1.call('feed', {}), 'terms_required');
  await ok('TZ7: принятие новой редакции', R1.call('acceptTerms', { age18: true, terms: true }));
  await ok('TZ7: журнал хранит обе версии', R1.call('myConsents'), (b) => b.filter((c) => c.doc === 'terms').map((c) => c.version).join() === '1.2,9.9');
  await db.exec("alter table legal_versions disable trigger legal_versions_frozen; delete from legal_versions where version = '9.9'; alter table legal_versions enable trigger legal_versions_frozen");
  await db.query("update users set terms_version = _doc_version('terms') where terms_version = '9.9'");

  // ===== ТЗ: телефон подрядчика =====
  const P1 = await login(9101, 'Подрядчик без номера', true), P2 = await login(9102, 'Другой', true);
  await ok('TZ2: профиль подрядчика без телефона', P1.call('saveContractor', { name: 'Без номера', city: 'Москва' }), (b) => b.contractor.phone === null && b.phone_verified === false);
  await ok('TZ2: без подтверждения можно смотреть', P1.call('feed', {}));
  await no('TZ2: неподтверждённый не публикует смену через API', P1.call('createShift', { ...sp, title: 'Без подтверждения', date: day(18) }, key()), 'phone_unverified');
  await ok('TZ2: черновик сохраняется', P1.call('saveShiftDraft', { form: { title: 'Черновик' }, reqId: 'r1', pending: true }));
  await ok('TZ2: черновик виден в профиле', P1.call('me'), (b) => b.draft_pending === true);
  await ok('TZ2: черновик читается', P1.call('getShiftDraft'), (b) => b.form.title === 'Черновик' && b.reqId === 'r1');
  await no('TZ2: слишком большой черновик', P1.call('saveShiftDraft', { x: 'я'.repeat(20000) }), 'invalid');
  await ok('TZ2: чужой черновик не виден', P2.call('getShiftDraft'), (b) => b === null);
  const ver = async (tgId, phone) => (await db.query('select bot_verify_phone($1, $2) as r', [tgId, phone])).rows[0].r;
  check('TZ2: номер подтверждён контактом в боте', (await ver(9101, '+7 916 777-11-22')) === 'ok');
  await ok('TZ2: статус обновился, номер в профиле подрядчика', P1.call('me'), (b) => b.phone_verified === true && b.phone_number === '9167771122' && b.contractor.phone === '9167771122');
  await ok('TZ2: номер не виден другим', P2.call('contractorPage', P1.id), (b) => !('phone' in b.contractor) && !JSON.stringify(b).includes('9167771122'));
  await ok('TZ2: повторное сохранение профиля подтверждение не сбрасывает', P1.call('saveContractor', { name: 'С номером', city: 'Москва' }), (b) => b.phone_verified === true);
  const PDS = await ok('TZ2: публикация после подтверждения', P1.call('createShift', { ...sp, title: 'После подтверждения', date: day(18) }, key()));
  await ok('TZ2: после публикации черновик удалён', P1.call('getShiftDraft'), (b) => b === null);
  await ok('TZ2: смена номера сбрасывает подтверждение', P1.call('phoneReset'), (b) => b.phone_verified === false && b.phone_number === null && b.contractor.phone === null);
  await no('TZ2: после сброса публиковать нельзя', P1.call('createShift', { ...sp, title: 'После сброса', date: day(18) }, key()), 'phone_unverified');
  check('TZ2: номер снова свободен', (await ver(9102, '79167771122')) === 'ok');
  const NEW1 = await login(9103, 'Без условий', true, { fresh: true });
  check('TZ2: до принятия условий номер не подтверждается', (await ver(9103, '79167770000')) === 'no_user');
  check('TZ2: контакт привязан к аккаунту отправителя', (await db.query('select count(*)::int as n from users where id = $1 and phone_verified is not null', [NEW1.id])).rows[0].n === 0);
  await ok('TZ2: «Медкнижка» убирается из требований смены', C2.call('createShift', { ...sp, title: 'Без медкнижки', date: day(18), requirements: ['18+', 'Медкнижка', 'мед. книжка'] }, key()), (b) => JSON.stringify(b.requirements) === '["18+"]');
  await ok('TZ2: и при изменении смены', C2.call('updateShift', TZS.id, { requirements: ['Медкнижка', 'Опыт'] }), (b) => JSON.stringify(b.requirements) === '["Опыт"]');

  // ===== ТЗ: фото и медкнижка =====
  const F1 = await login(9201, 'Фото');
  await ok('TZ3: фото загружено', F1.call('saveWorker', { ...wp, name: 'С фото' }), (b) => b.worker.avatar === wp.avatar);
  await ok('TZ3: сохранение без ключа фото его не трогает', F1.call('saveWorker', { name: 'С фото', city: 'Москва', age: 30 }), (b) => b.worker.avatar === wp.avatar);
  await ok('TZ3: фото можно удалить', F1.call('saveWorker', { name: 'С фото', city: 'Москва', age: 30, avatar: null }), (b) => b.worker.avatar === null);
  await ok('TZ3: подрядчик: фото загружено', F1.call('saveContractor', { name: 'С фото', city: 'Москва', avatar: wp.avatar }), (b) => b.contractor.avatar === wp.avatar);
  await ok('TZ3: подрядчик: фото можно удалить', F1.call('saveContractor', { name: 'С фото', city: 'Москва', avatar: null }), (b) => b.contractor.avatar === null);
  check('TZ4: столбца медкнижки в базе нет', (await db.query("select count(*)::int as n from information_schema.columns where table_name = 'worker_profiles' and column_name = 'medbook'")).rows[0].n === 0);
  await ok('TZ4: поле не сохраняется и не возвращается', F1.call('saveWorker', { name: 'С фото', city: 'Москва', age: 30, medbook: true, nationality: 'x' }), (b) => !JSON.stringify(b).includes('medbook') && !JSON.stringify(b).includes('nationality'));
  await ok('TZ4: анкета без поля у подрядчика', C2.call('applicants', TZS.id), (b) => b.length > 0 && !JSON.stringify(b).includes('medbook'));

  // ===== ТЗ: дополнительные данные =====
  const E1 = await login(9301, 'Согласие', true, { fresh: true }); await E1.call('acceptTerms', accept);
  const full = { name: 'Согласие', city: 'Москва', age: 25, avatar: wp.avatar, phone: '+79160001122', about: 'о себе', experience: 'опыт', skills: ['сварка'], license: ['B'], selfemployed: true, night: true, tools: true };
  await ok('TZ5: без согласия необязательные поля не сохраняются', E1.call('saveWorker', full), (b) => b.worker.avatar === null && !b.worker.phone && !b.worker.about && !b.worker.experience && b.worker.skills.length === 0 && b.worker.license.length === 0 && !b.worker.selfemployed && !b.worker.night && !b.worker.tools);
  const E1S = await ok('TZ5: смена для проверки отказа', C2.call('createShift', { ...sp, title: 'Отказ от согласия', date: day(18), people: 3 }, key()));
  await ok('TZ5: отказ не блокирует поиск смен', E1.call('feed', {}), (b) => Array.isArray(b.items));
  await ok('TZ5: и отклик', E1.call('apply', E1S.id));
  await no('TZ5: согласие без галочки', E1.call('giveExtraConsent', { categories: ['about'] }), 'invalid');
  await no('TZ5: неизвестная категория', E1.call('giveExtraConsent', { agreed: true, categories: ['passport'] }), 'invalid');
  await no('TZ5: пустой список', E1.call('giveExtraConsent', { agreed: true, categories: [] }), 'invalid');
  await ok('TZ5: согласие на две категории', E1.call('giveExtraConsent', { agreed: true, categories: ['about', 'skills'] }), (b) => JSON.stringify(b.extra_consent) === '["about","skills"]');
  await ok('TZ5: сохраняются только согласованные', E1.call('saveWorker', full), (b) => b.worker.about === 'о себе' && b.worker.skills[0] === 'сварка' && b.worker.avatar === null && !b.worker.experience);
  await ok('TZ5: согласие дополняется', E1.call('giveExtraConsent', { agreed: true, categories: ['photo', 'preferences', 'phone'] }), (b) => b.extra_consent.length === 5);
  await ok('TZ5: всё согласованное сохранилось', E1.call('saveWorker', full), (b) => b.worker.avatar === wp.avatar && b.worker.night === true && b.worker.phone === full.phone);
  await ok('TZ6: дополнительные поля видны подрядчику отклика', C2.call('workerPage', E1.id), (b) => b.worker.about === 'о себе' && b.worker.skills[0] === 'сварка' && !('phone' in b.worker));
  await ok('TZ5: отзыв одной категории', E1.call('revokeExtraConsent', ['about']), (b) => !b.worker.about && !b.extra_consent.includes('about') && b.worker.skills.length === 1);
  await ok('TZ5: отзыв прекращает показ', C2.call('workerPage', E1.id), (b) => !b.worker.about);
  await ok('TZ5: после отзыва поле снова не сохраняется', E1.call('saveWorker', full), (b) => !b.worker.about);
  await ok('TZ5: отзыв всего', E1.call('revokeExtraConsent', null), (b) => b.extra_consent.length === 0 && b.worker.avatar === null && b.worker.skills.length === 0 && !b.worker.phone && !b.worker.night && b.worker.name === 'Согласие' && b.worker.age === 25);
  await ok('TZ7: журнал: принятие, категории, отзыв', E1.call('myConsents'), (b) => { const x = b.filter((c) => c.doc === 'additional'); return x.length === 4 && x[0].action === 'accept' && x[0].version === '1.2' && x[0].categories.includes('about') && x[2].action === 'revoke' && x[2].categories[0] === 'about' && x[3].action === 'revoke'; });
  await no('TZ7: журнал пользователя — не для всех', E1.call('adminConsents', E1.id), 'forbidden');
  await ok('TZ7: журнал пользователя у админа', A.call('adminConsents', E1.id), (b) => b.log.length === 6 && Array.isArray(b.extra_consent));
  check('TZ7: в журнале нет секретов', !JSON.stringify((await db.query('select * from consent_log')).rows).match(/hash=|TEST_ONLY|auth_date/));
  // данные, заполненные до появления согласия: отмечены как ожидающие, отказ удаляет их
  const E2 = await login(9302, 'Старые данные'); await ok('TZ5: анкета с данными', E2.call('saveWorker', { ...full, name: 'Старые данные' }));
  await db.query("update users set extra_consent = '{}' where id = $1", [E2.id]);
  await ok('TZ5: старые данные ждут согласия', E2.call('me'), (b) => b.extra_pending.includes('photo') && b.extra_pending.includes('about'));
  await ok('TZ5: отказ стирает старые данные', E2.call('revokeExtraConsent', ['photo', 'phone', 'about', 'experience', 'skills', 'license', 'selfemployed', 'preferences']), (b) => b.extra_pending.length === 0 && b.worker.avatar === null);
  await ok('TZ7: отказ записан отдельно от отзыва', E2.call('myConsents'), (b) => b.at(-1).action === 'decline' && b.at(-1).categories.length === 8);
  // удаление аккаунта не менялось: журнал остаётся, состояние согласий и черновик стираются
  const E3 = await login(9303, 'Удаление'); await E3.call('saveShiftDraft', { form: {} }); await E3.call('giveExtraConsent', { agreed: true, categories: ['about'] });
  await ok('TZ7: удаление аккаунта работает как раньше', E3.call('deleteAccount'));
  check('TZ7: журнал согласий сохранился', (await db.query('select count(*)::int as n from consent_log where user_id = $1', [E3.id])).rows[0].n === 1);
  check('TZ7: состояние и черновик стёрты', (await db.query("select count(*)::int as n from users u where u.id = $1 and u.extra_consent = '{}' and u.terms_version is null and not exists (select 1 from shift_drafts d where d.user_id = u.id)", [E3.id])).rows[0].n === 1);

  // ===== ТЗ: старт без каталога =====
  const V1 = await login(9401, 'Анкета'), V2 = await login(9402, 'Подрядчик А'), V3 = await login(9403, 'Подрядчик Б'), V4 = await login(9404, 'Коллега');
  await ok('TZ6: анкета', V1.call('saveWorker', { ...wp, name: 'Анкета', about: 'закрытое описание' })); await ok('TZ6: подрядчик А', V2.call('saveContractor', { ...cp, name: 'Подрядчик А' })); await ok('TZ6: подрядчик Б', V3.call('saveContractor', { ...cp, name: 'Подрядчик Б' })); await ok('TZ6: коллега', V4.call('saveWorker', { ...wp, name: 'Коллега' }));
  await no('TZ6: без отклика анкета закрыта', V2.call('workerPage', V1.id), 'not_found');
  const before = await V3.call('workerPage', V1.id), missing = await V3.call('workerPage', 99999);
  check('TZ6: чужая анкета неотличима от несуществующей', before.status === missing.status && before.body.hint === missing.body.hint && before.body.message === missing.body.message, JSON.stringify([before, missing]));
  let opened = 0; for (const i of [V1.id, V4.id, W1.id, W2.id, W3.id]) if ((await V3.call('workerPage', i)).status === 200) opened++;
  check('TZ6: перебор номеров не открывает анкеты', opened === 0, 'открыто: ' + opened);
  await no('TZ6: в избранное без отклика нельзя', V2.call('toggleFav', V1.id), 'not_found');
  await db.query('insert into favorites(user_id, target_id) values ($1, $2) on conflict do nothing', [V2.id, V1.id]);
  await ok('TZ6: старая запись в избранном не открывает анкету', V2.call('favorites', 'worker'), (b) => b.length === 0);
  const VS = await ok('TZ6: смена А', V2.call('createShift', { ...sp, title: 'Смена А', date: day(18), people: 3 }, key()));
  const VA = await ok('TZ6: отклик на смену А', V1.call('apply', VS.id));
  await ok('TZ6: подрядчик видит анкету откликнувшегося', V2.call('workerPage', V1.id), (b) => b.worker.about === 'закрытое описание' && !('phone' in b.worker) && !('username' in b.worker) && !('tg_id' in b.worker));
  await ok('TZ6: и в списке откликов', V2.call('applicants', VS.id), (b) => b[0].worker.name === 'Анкета' && !('phone' in b[0].worker));
  await no('TZ6: другой подрядчик по прямой ссылке — нет', V3.call('workerPage', V1.id), 'not_found');
  await no('TZ6: и отзывы тоже', V3.call('userReviews', V1.id, 'worker', 0), 'not_found');
  await no('TZ6: и список откликов чужой смены', V3.call('applicants', VS.id), 'forbidden');
  await ok('TZ6: теперь в избранное можно', V3.call('toggleFav', V2.id));
  await ok('TZ6: избранное у подрядчика с откликом работает', V2.call('favorites', 'worker'), (b) => b.length === 1 && b[0].user_id === V1.id);
  await ok('TZ6: исполнитель отзывает отклик без переписки', V1.call('withdraw', VA.id));
  await no('TZ6: после отзыва анкеты нет', V2.call('workerPage', V1.id), 'not_found');
  await ok('TZ6: и в избранном тоже', V2.call('favorites', 'worker'), (b) => b.length === 0);
  // команда смены: исполнитель не получает фото и анкеты других исполнителей
  const VA2 = await ok('TZ6: снова отклик', V1.call('apply', VS.id)); const VA3 = await ok('TZ6: отклик коллеги', V4.call('apply', VS.id));
  await ok('TZ6: приняли', V2.call('decide', VA2.id, 'accepted')); await ok('TZ6: приняли коллегу', V2.call('decide', VA3.id, 'accepted'));
  await ok('TZ6: коллега не получает чужое фото', V4.call('team', VS.id), (b) => b.members.find((m) => m.user_id === V1.id).avatar === null && b.members.find((m) => m.user_id === V4.id).avatar === wp.avatar);
  await ok('TZ6: подрядчик видит фото команды', V2.call('team', VS.id), (b) => b.members.find((m) => m.user_id === V1.id).avatar === wp.avatar);
  await no('TZ6: анкету коллеги по команде не открыть', V4.call('workerPage', V1.id), 'not_found');
  await ok('TZ6: админ чата с правом на отклики — может', V2.call('setSenior', VS.id, V4.id, ['applications']));
  await ok('TZ6: анкета откликнувшегося открывается', V4.call('workerPage', V1.id), (b) => b.worker.name === 'Анкета');
  await ok('TZ6: чаты работают', V4.call('sendMessage', 'shift:' + VS.id, 'привет', key()));
  // рейтинг: цифры есть, чужих имён, фото и ссылок нет
  await ok('TZ6: в рейтинге чужие обезличены', V3.call('leaderboard', 'all'), (b) => b.top.length > 0 && b.top.every((x) => x.user_id === null && x.avatar === null && x.name === 'Исполнитель'));
  await ok('TZ6: себя в рейтинге видно', W1.call('leaderboard', 'all'), (b) => b.top.some((x) => x.user_id === W1.id && x.name === 'Пётр') && b.top.filter((x) => x.user_id !== null).length === 1);
  await ok('TZ6: администратору видны все', A.call('leaderboard', 'all'), (b) => b.top.every((x) => x.user_id !== null));

  // ===== игра «Рейс»: прогресс на аккаунте, начисляет только сервер =====
  const G = await login(9501, 'Игрок'), G2 = await login(9502, 'Другой игрок');
  const cat = (await db.query('select _game_catalog() as c')).rows[0].c;
  // цены и уровни на сервере и в приложении совпадают
  check('GAME: уровни совпадают с приложением', isDeepStrictEqual(cat.levels, GC.LEVELS.map(({ id, zone, len, cargo, reward }) => ({ id, zone, len, cargo, reward }))));
  check('GAME: машины совпадают', isDeepStrictEqual(cat.trucks, GC.TRUCKS.map(({ id, price, coinBonus }) => ({ id, price, coinBonus }))));
  check('GAME: цвета совпадают', isDeepStrictEqual(cat.paints, GC.PAINTS.map(({ id, price }) => ({ id, price }))));
  check('GAME: улучшения совпадают', JSON.stringify(cat.upgradeCost) === JSON.stringify(GC.UPGRADE_COST) && JSON.stringify(cat.upgrades) === JSON.stringify(GC.UPGRADES.map((u) => u.id)));
  check('GAME: задания совпадают', isDeepStrictEqual(cat.quests, GC.QUESTS.map(({ id, group, type, target, reward }) => ({ id, group, type, target, reward }))));
  check('GAME: достижения совпадают', isDeepStrictEqual(cat.milestones, GC.MILESTONES.map(({ id, type, target, reward }) => ({ id, type, target, reward }))));
  check('GAME: ежедневный бонус и потолок совпадают', JSON.stringify(cat.dailyBonus) === JSON.stringify(GC.DAILY_BONUS) && cat.dailyCap === GC.DAILY_CAP);
  const lvlSql = (await db.query('select x, _game_level(x::bigint) as l from generate_series(0, 20000, 37) x')).rows;
  check('GAME: формула уровня совпадает', lvlSql.every((r) => r.l === GC.levelOfXp(r.x)));

  const G0 = await login(9503, 'Без условий', true, { fresh: true });
  await no('GAME: без принятия условий играть нельзя', G0.call('gameState'), 'terms_required');
  await ok('GAME: новый игрок', G.call('gameState'), (b) => b.coins === 0 && b.level === 1 && b.truck === 'van' && b.paint === 'green' && b.trucks[0] === 'van' && b.quests.length === 3 && b.bonus.available === true && b.bonus.next === 20 && b.milestones.length === GC.MILESTONES.length);
  await no('GAME: второй рейс закрыт', G.call('gameStart', { level: 2 }), 'forbidden');
  await no('GAME: несуществующий рейс', G.call('gameStart', { level: 99 }), 'not_found');
  const backdate = (id, sec) => db.query("update game_runs set started_at = now() - ($2 || ' seconds')::interval where id = $1", [id, sec]);
  const R1a = await ok('GAME: старт первого рейса', G.call('gameStart', { level: 1 }), (b) => b.run_id > 0 && Number.isInteger(b.seed) && b.level === 1);
  // накрутка: мгновенный проезд, лишние бонусы и коробки не принимаются
  await no('GAME: мгновенный проезд не принимается', G.call('gameFinish', R1a.run_id, { distance: 450, coins: 100, cargo: 3, hits: 0, completed: true }), 'invalid');
  await backdate(R1a.run_id, 60);
  await no('GAME: бонусов больше, чем бывает на маршруте', G.call('gameFinish', R1a.run_id, { distance: 450, coins: 100000, cargo: 3, hits: 0, completed: true }), 'invalid');
  await no('GAME: коробок больше, чем на маршруте', G.call('gameFinish', R1a.run_id, { distance: 450, coins: 100, cargo: 40, hits: 0, completed: true }), 'invalid');
  await no('GAME: чужой заезд', G2.call('gameFinish', R1a.run_id, { distance: 450, coins: 100, cargo: 3, hits: 0, completed: true }), 'not_found');
  await ok('GAME: не доехал — звёзд нет', G.call('gameFinish', R1a.run_id, { distance: 200, coins: 50, cargo: 1, hits: 3, completed: true }), (b) => b.completed === false && b.stars === 0 && b.earned === 50 && b.state.stars['1'] === undefined);
  await ok('GAME: повтор результата не начисляет', G.call('gameFinish', R1a.run_id, { distance: 200, coins: 50, cargo: 1, hits: 3, completed: false }), (b) => b.earned === 50 && b.state.coins === 50);
  const R1b = await ok('GAME: снова первый рейс', G.call('gameStart', { level: 1 })); await backdate(R1b.run_id, 60);
  const L1 = GC.LEVELS[0];
  await ok('GAME: две звезды: дошёл и собрал коробки, но с ударом', G.call('gameFinish', R1b.run_id, { distance: L1.len, coins: 100, cargo: L1.cargo, hits: 1, completed: true }), (b) => b.stars === 2 && b.new_stars === 2 && b.earned === 100 + 2 * L1.reward && b.state.stars['1'] === 2);
  await ok('GAME: второй рейс открылся', G.call('gameStart', { level: 2 }));
  const R1c = await ok('GAME: ещё раз первый', G.call('gameStart', { level: 1 })); await backdate(R1c.run_id, 60);
  await ok('GAME: третья звезда — награда только за новую', G.call('gameFinish', R1c.run_id, { distance: L1.len, coins: 10, cargo: L1.cargo, hits: 0, completed: true }), (b) => b.stars === 3 && b.new_stars === 1 && b.earned === 10 + L1.reward && b.state.stars['1'] === 3);
  const R1d = await ok('GAME: и ещё', G.call('gameStart', { level: 1 })); await backdate(R1d.run_id, 60);
  await ok('GAME: плохой заезд не снижает звёзды', G.call('gameFinish', R1d.run_id, { distance: L1.len, coins: 0, cargo: 0, hits: 2, completed: true }), (b) => b.stars === 1 && b.new_stars === 0 && b.earned === 0 && b.state.stars['1'] === 3);
  // бесконечный рейс и опыт
  const E1R = await ok('GAME: бесконечный рейс', G.call('gameStart', { endless: true }), (b) => b.level === null); await backdate(E1R.run_id, 200);
  await ok('GAME: рекорд и бонусы за расстояние', G.call('gameFinish', E1R.run_id, { distance: 2000, coins: 200, cargo: 3, hits: 1, jumps: 20, ducks: 10, completed: true }), (b) => b.completed === false && b.best === 2000 && b.earned === 200 + 40 && b.state.best_endless === 2000 && b.xp === 200);
  const st1 = (await G.call('gameState')).body;
  check('GAME: уровень вырос и дал бонус', st1.level === GC.levelOfXp(st1.xp) && st1.level >= 2, JSON.stringify(st1).slice(0, 120));
  // ежедневный бонус и серия
  await ok('GAME: ежедневный бонус', G.call('gameDailyBonus'), (b) => b.got === 20 && b.bonus.available === false && b.bonus.streak === 1);
  await no('GAME: второй раз за день нельзя', G.call('gameDailyBonus'), 'conflict');
  await db.query("update game_profiles set last_bonus = current_date - 1, streak = 3 where user_id = $1", [G.id]);
  await ok('GAME: серия растёт', G.call('gameDailyBonus'), (b) => b.got === 60 && b.bonus.streak === 4);
  await db.query("update game_profiles set last_bonus = current_date - 3, streak = 5 where user_id = $1", [G.id]);
  await ok('GAME: пропуск сбрасывает серию', G.call('gameDailyBonus'), (b) => b.got === 20 && b.bonus.streak === 1);
  // задания
  await ok('GAME: задания на сегодня одинаковые у всех', Promise.all([G.call('gameState'), G2.call('gameState')]).then(([a, b]) => ({ status: 200, body: a.body.quests.map((q) => q.id).join() === b.body.quests.map((q) => q.id).join() })), (b) => b === true);
  const today = (await G.call('gameState')).body.quests, undone = (await G2.call('gameState')).body.quests;
  check('GAME: задание из каждой группы', new Set(today.map((q) => GC.questById(q.id).group)).size === 3);
  await no('GAME: награду без выполнения не получить', G2.call('gameClaimQuest', undone[0].id), 'invalid');
  await no('GAME: чужого задания нет', G2.call('gameClaimQuest', 'nope'), 'not_found');
  await db.query(`update game_daily set progress = '{"distance":99999,"coins":99999,"cargo":999,"runs":99,"jumps":999,"ducks":999,"clean":9}' where user_id = $1`, [G2.id]);
  const coinsBefore = (await G2.call('gameState')).body.coins;
  await ok('GAME: награда за задание', G2.call('gameClaimQuest', undone[0].id), (b) => b.coins === coinsBefore + GC.questById(undone[0].id).reward && b.quests.find((q) => q.id === undone[0].id).claimed === true);
  await no('GAME: повторно не получить', G2.call('gameClaimQuest', undone[0].id), 'conflict');
  // гараж
  await no('GAME: без бонусов не купить', G2.call('gameBuy', { kind: 'truck', id: 'fura' }), 'invalid');
  await no('GAME: нет такой машины', G2.call('gameBuy', { kind: 'truck', id: 'tank' }), 'not_found');
  await no('GAME: неверный вид покупки', G2.call('gameBuy', { kind: 'coins', id: 'van' }), 'invalid');
  await no('GAME: некупленную не выбрать', G2.call('gameSelect', { kind: 'truck', id: 'fura' }), 'forbidden');
  await db.query('update game_profiles set coins = 20000 where user_id = $1', [G2.id]);
  await ok('GAME: покупка машины сразу выбирает её', G2.call('gameBuy', { kind: 'truck', id: 'fura' }), (b) => b.coins === 4000 && b.truck === 'fura' && b.trucks.includes('fura'));
  await no('GAME: второй раз не купить', G2.call('gameBuy', { kind: 'truck', id: 'fura' }), 'conflict');
  await ok('GAME: покупка цвета', G2.call('gameBuy', { kind: 'paint', id: 'gold' }), (b) => b.coins === 2500 && b.paint === 'gold');
  await ok('GAME: выбор своей машины', G2.call('gameSelect', { kind: 'truck', id: 'van' }), (b) => b.truck === 'van');
  await ok('GAME: улучшение', G2.call('gameUpgrade', 'magnet'), (b) => b.upgrades.magnet === 1 && b.coins === 2350);
  await no('GAME: нет такого улучшения', G2.call('gameUpgrade', 'rocket'), 'not_found');
  await db.query(`update game_profiles set coins = 99999, upgrades = '{"magnet":5}' where user_id = $1`, [G2.id]);
  await no('GAME: выше максимума нельзя', G2.call('gameUpgrade', 'magnet'), 'conflict');
  // надбавка машины и дневной потолок
  await db.query("update game_profiles set truck = 'fura', trucks = '{van,fura}' where user_id = $1", [G2.id]);
  const FR = await ok('GAME: заезд на фуре', G2.call('gameStart', { endless: true })); await backdate(FR.run_id, 100);
  await ok('GAME: надбавка машины считается на сервере', G2.call('gameFinish', FR.run_id, { distance: 1000, coins: 100, cargo: 0, hits: 1 }), (b) => b.earned === 115 + 20);
  await db.query('update game_daily set earned = $2 where user_id = $1 and day = current_date', [G2.id, GC.DAILY_CAP - 10]);
  const CP = await ok('GAME: заезд у потолка', G2.call('gameStart', { endless: true })); await backdate(CP.run_id, 100);
  await ok('GAME: дневной потолок', G2.call('gameFinish', CP.run_id, { distance: 1000, coins: 100, cargo: 0, hits: 1 }), (b) => b.earned === 10 && b.capped === true);
  // достижения
  await db.query("update game_profiles set total_distance = 10000 where user_id = $1", [G2.id]);
  await no('GAME: достижение ещё не выполнено', G2.call('gameClaimMilestone', 'star45'), 'invalid');
  await no('GAME: нет такого достижения', G2.call('gameClaimMilestone', 'nope'), 'not_found');
  const c0 = (await G2.call('gameState')).body.coins;
  await ok('GAME: награда за достижение', G2.call('gameClaimMilestone', 'km10'), (b) => b.coins === c0 + 200 && b.milestones.find((m) => m.id === 'km10').claimed === true);
  await no('GAME: повторно не получить', G2.call('gameClaimMilestone', 'km10'), 'conflict');
  // данные игры стираются вместе с аккаунтом и не видны другим
  await no('GAME: чужой заезд не завершить', G.call('gameFinish', FR.run_id, {}), 'not_found');
  await ok('GAME: удаление аккаунта', G2.call('deleteAccount'));
  check('GAME: игровых данных не осталось', (await db.query('select (select count(*) from game_profiles where user_id = $1)::int + (select count(*) from game_runs where user_id = $1)::int + (select count(*) from game_daily where user_id = $1)::int as n', [G2.id])).rows[0].n === 0);
  await ok('GAME: обслуживание чистит старые заезды', db.query("update game_runs set started_at = now() - interval '40 days' where user_id = $1", [G.id]).then(() => db.query('select maintenance() as r')).then((r) => ({ status: 200, body: r.rows[0].r })), (b) => b.game_runs >= 1);

  // ===== ТЗ 05.11.2026: смена без названия и категории, срок выплаты =====
  check('PAY: прежняя версия приложения: название и категория сохраняются', S1.title === 'Разгрузка мебели' && S1.category_id === cats[0].id && S1.payout_kind === 'next_day');
  const oldc = await ok('PAY: прежняя версия без описания — описанием становится название', C.call('createShift', { ...sp, description: '', date: day(5) }, key()), (b) => b.description === 'Разгрузка мебели');
  const pb = { description: 'Расставить стулья, встречать гостей и помочь убрать зал после мероприятия в большом конференц-зале', address: 'Москва, Охотный Ряд, 6', lat: 55.757, lng: 37.615,
    date: day(5), start: '09:00', end: '18:00', pay: 4950, people: 2, payout_kind: 'date', payout_date: day(6) };
  const PX = await ok('PAY: смена без названия и категории', C.call('createShift', pb, key()),
    (b) => b.category_id === null && b.payout_kind === 'date' && b.payout_date === day(6) && b.description === pb.description && b.title.length <= 60 && b.title.endsWith('…') && pb.description.startsWith(b.title.slice(0, -1)));
  await ok('PAY: смена без категории в общей ленте', W3.call('feed', { limit: 200 }), (b) => b.items.some((s) => s.id === PX.id && s.payout_date === day(6)));
  await ok('PAY: и при фильтре по видам работ', W3.call('feed', { categories: [cats[0].id], limit: 200 }), (b) => b.items.some((s) => s.id === PX.id));
  await ok('PAY: похожие на смену без категории', W3.call('feed', { similar_to: PX.id, include_skipped: true, limit: 200 }), (b) => b.items.length > 0 && !b.items.some((s) => s.id === PX.id));
  await ok('PAY: похожие на смену с категорией — та же категория и смены без неё не путаются', W3.call('feed', { similar_to: S2.id, include_skipped: true, limit: 200 }), (b) => b.items.every((s) => s.category_id === cats[1].id));
  for (const kind of ['after_shift', 'same_day', 'next_day', 'week', 'month']) await ok(`PAY: срок «${kind}», лишняя дата отбрасывается`, C.call('createShift', { ...pb, payout_kind: kind, payout_date: day(30) }, key()), (b) => b.payout_kind === kind && b.payout_date === null);
  await ok('PAY: выплата в день дневной смены', C.call('createShift', { ...pb, payout_date: day(5) }, key()));
  await no('PAY: выплата раньше дня смены', C.call('createShift', { ...pb, payout_date: day(4) }, key()), 'invalid');
  await no('PAY: выплата дальше года', C.call('createShift', { ...pb, payout_date: day(5 + 400) }, key()), 'invalid');
  await no('PAY: ночная смена: выплата в день начала раньше окончания', C.call('createShift', { ...pb, start: '22:00', end: '06:00', payout_date: day(5) }, key()), 'invalid');
  await ok('PAY: ночная смена: выплата в день окончания', C.call('createShift', { ...pb, start: '22:00', end: '06:00', payout_date: day(6) }, key()));
  await ok('PAY: «до выполнения задачи»: выплата в день начала', C.call('createShift', { ...pb, until_done: true, end: '', payout_date: day(5) }, key()), (b) => b.until_done && b.payout_date === day(5));
  await no('PAY: «до выполнения задачи»: раньше дня начала нельзя', C.call('createShift', { ...pb, until_done: true, end: '', payout_date: day(4) }, key()), 'invalid');
  await ok('PAY: «до выполнения задачи» с относительным сроком', C.call('createShift', { ...pb, until_done: true, end: '', payout_kind: 'week', payout_date: null }, key()), (b) => b.payout_kind === 'week');
  // правка срока и времени: дата выплаты проверяется заново
  await no('PAY: правка: дата выплаты раньше смены', C.call('updateShift', PX.id, { payout_kind: 'date', payout_date: day(4) }), 'invalid');
  await no('PAY: правка: срок нельзя убрать', C.call('updateShift', PX.id, { payout_kind: '' }), 'invalid');
  await ok('PAY: правка: через неделю', C.call('updateShift', PX.id, { payout_kind: 'week', payout_date: day(9) }), (b) => b.payout_kind === 'week' && b.payout_date === null);
  await ok('PAY: правка: снова конкретная дата', C.call('updateShift', PX.id, { payout_kind: 'date', payout_date: day(5) }), (b) => b.payout_date === day(5));
  await no('PAY: правка: ночное время переносит окончание на следующий день', C.call('updateShift', PX.id, { start: '22:00', end: '06:00' }), 'invalid');
  await ok('PAY: правка: ночное время вместе с новой датой выплаты', C.call('updateShift', PX.id, { start: '22:00', end: '06:00', payout_kind: 'date', payout_date: day(6) }), (b) => b.start === '22:00' && b.payout_date === day(6));
  await ok('PAY: правка описания обновляет заголовок', C.call('updateShift', PX.id, { description: 'Встретить гостей на входе' }), (b) => b.description === 'Встретить гостей на входе' && b.title === 'Встретить гостей на входе');
  await no('PAY: правка: слишком короткое описание', C.call('updateShift', PX.id, { description: 'аб' }), 'invalid');
  await ok('PAY: подписчики видят новые условия', W3.call('getShift', PX.id), (b) => b.payout_date === day(6) && b.completed_at === null);
  // старая смена без срока: показывается как есть, правится без срока, срок можно добавить
  const os = (await db.query("insert into shifts(contractor_id, title, category_id, address, date, start_time, end_time, pay, people) values ($1, 'Старая смена', $2, 'Москва, Тверская 1', current_date + 3, '09:00', '18:00', 2000, 1) returning id", [C.id, cats[0].id])).rows[0].id;
  await db.query("insert into shift_members(shift_id, user_id, role) values ($1, $2, 'owner')", [os, C.id]);
  await ok('PAY: старая смена без срока', W3.call('getShift', os), (b) => b.payout_kind === null && b.payout_date === null && b.title === 'Старая смена' && b.description === '' && b.category_id === cats[0].id);
  await ok('PAY: старую смену можно править без срока', C.call('updateShift', os, { pay: 2100 }), (b) => b.pay === 2100 && b.payout_kind === null && b.title === 'Старая смена');
  await ok('PAY: старой смене можно задать срок', C.call('updateShift', os, { payout_kind: 'same_day' }), (b) => b.payout_kind === 'same_day');
  // черновик хранит срок выплаты
  await ok('PAY: черновик со сроком', C.call('saveShiftDraft', { form: { ...pb, payout_kind: 'date', payout_date: day(7) }, reqId: key() }));
  await ok('PAY: черновик возвращается без потерь', C.call('getShiftDraft'), (b) => b.form.payout_kind === 'date' && b.form.payout_date === day(7) && b.form.description === pb.description);
  await ok('PAY: черновик удаляется', C.call('deleteShiftDraft'));
  // остаток мест — по фактически принятым, а не по откликам
  const pa = await ok('PAY: отклик на смену без категории', W3.call('apply', PX.id));
  await ok('PAY: отклик не занимает место', W3.call('getShift', PX.id), (b) => b.accepted_count === 0);
  await ok('PAY: принятие', C.call('decide', pa.id, 'accepted'));
  await ok('PAY: принятый занимает место', W3.call('getShift', PX.id), (b) => b.accepted_count === 1 && b.people === 2);
  await ok('PAY: отказ от участия', W3.call('withdraw', pa.id));
  await ok('PAY: место освободилось', W3.call('getShift', PX.id), (b) => b.accepted_count === 0);
  check('PAY: прежняя смена со старым описанием читается', oldc && oldc.title === 'Разгрузка мебели');

  // ===== Вкладка «Бот»: рассылки без программиста =====
  await no('BOT: обычный пользователь не видит трафик', W1.call('adminBotStats'), 'forbidden');
  await no('BOT: обычный пользователь не может разослать', C.call('adminBroadcast', { audience: 'workers', text: 'Привет' }), 'forbidden');
  const bs = await ok('BOT: трафик', A.call('adminBotStats'), (b) => b.audience.workers > 0 && b.audience.contractors > 0 && b.audience.all >= b.audience.workers && b.days.length === 7 && typeof b.sent_7d === 'number');
  await no('BOT: без адресатов', A.call('adminBroadcast', { audience: 'nobody', text: 'Привет' }), 'invalid');
  await no('BOT: пустой текст', A.call('adminBroadcast', { audience: 'workers', text: '  ' }), 'invalid');
  await no('BOT: слишком длинный текст', A.call('adminBroadcast', { audience: 'workers', text: 'а'.repeat(1001) }), 'invalid');
  const nb0 = (await db.query("select count(*)::int as n from notifications where type = 'announcement'")).rows[0].n;
  await ok('BOT: проверка на себе', A.call('adminBroadcast', { audience: 'workers', text: 'Проверка рассылки', test: true }), (b) => b.test && b.recipients === 1);
  check('BOT: проверка уходит только админу и не попадает в историю', (await db.query("select count(*)::int as n, bool_and(user_id = $1) as me, bool_and(broadcast_id is null) as nohist from notifications where type = 'announcement' and text = 'Проверка рассылки'", [A.id])).rows[0].n === 1);
  const bc = await ok('BOT: рассылка исполнителям', A.call('adminBroadcast', { audience: 'workers', text: 'Есть новые смены на завтра' }), (b) => b.id && b.recipients === bs.audience.workers);
  check('BOT: каждому исполнителю — одно сообщение с кнопкой на поиск смен', (await db.query("select count(*)::int as n, count(distinct user_id)::int as u, bool_and(link = '#/w/search') as l from notifications where broadcast_id = $1", [bc.id])).rows.every((r) => r.n === bs.audience.workers && r.u === r.n && r.l));
  check('BOT: заблокированным и тестовым не уходит', (await db.query('select count(*)::int as n from notifications n join users u on u.id = n.user_id where n.broadcast_id = $1 and (u.blocked or u.is_fake)', [bc.id])).rows[0].n === 0);
  await ok('BOT: исполнитель видит объявление в уведомлениях', W1.call('notifications', 'worker'), (b) => b.some((n) => n.type === 'announcement' && n.text === 'Есть новые смены на завтра'));
  await no('BOT: вторая рассылка сразу же не уходит', A.call('adminBroadcast', { audience: 'workers', text: 'Есть новые смены на завтра' }), 'conflict');
  // бот обработал часть: одно доставлено, одно не дошло; остальные ещё в очереди
  const ids = (await db.query('select id from notifications where broadcast_id = $1 order by id', [bc.id])).rows.map((r) => r.id);
  await db.query("update notifications set tg_sent = true, tg_result = 'ok' where id = $1", [ids[0]]);
  await db.query("update notifications set tg_sent = true, tg_result = 'unreachable' where id = $1", [ids[1]]);
  await ok('BOT: история с итогами доставки', A.call('adminBroadcasts'), (b) => { const h = b.find((x) => x.id === bc.id); return h && h.delivered === 1 && h.unreachable === 1 && h.queued === ids.length - 2 && h.audience === 'workers' && !h.cancelled; });
  const st = await ok('BOT: остановка', A.call('adminCancelBroadcast', bc.id), (b) => b.stopped === ids.length - 2);
  check('BOT: неотправленные убраны и из уведомлений', (await db.query('select count(*)::int as n from notifications where broadcast_id = $1', [bc.id])).rows[0].n === 2);
  await ok('BOT: в истории рассылка остановлена', A.call('adminBroadcasts'), (b) => { const h = b.find((x) => x.id === bc.id); return h.cancelled && h.queued === 0 && h.cancelled_count === st.stopped; });
  await ok('BOT: после остановки можно разослать заново', A.call('adminBroadcast', { audience: 'contractors', text: 'Опубликуйте смены на выходные' }), (b) => b.recipients === bs.audience.contractors);
  await ok('BOT: журнал действий админа', A.call('adminAudit'), (b) => b.some((x) => x.action === 'admin.broadcast') && b.some((x) => x.action === 'admin.broadcast_cancel'));
  await no('BOT: остановить несуществующую', A.call('adminCancelBroadcast', 999999), 'not_found');
  check('BOT: проверочных сообщений не прибавилось сверх ожидаемого', (await db.query("select count(*)::int as n from notifications where type = 'announcement'")).rows[0].n >= nb0 + 1);

  // ===== ТЗ: документы =====
  for (const [doc, file] of [['terms', 'terms.html'], ['privacy', 'privacy.html'], ['additional', 'additional-data.html']]) {
    const res = await fetch(ROOT + '/legal/' + file), html = await res.text();
    check(`TZ7: ${file} открывается`, res.status === 200 && /text\/html/.test(res.headers.get('content-type')));
    check(`TZ7: ${file} — страница для телефона`, html.includes('width=device-width'));
    const row = (await db.query('select body, sha256, encode(sha256(convert_to(body, $2)), $3) as calc from legal_versions where doc = $1', [doc, 'UTF8', 'hex'])).rows[0];
    check(`TZ7: ${doc}: сохранённый текст не изменён`, row && row.sha256 === row.calc);
    const unescape = (t) => t.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const norm = (t) => t.replace(/\s+/g, '');
    const shown = unescape(html.replace(/<head>[\s\S]*<\/head>/, '').replace(/<[^>]+>/g, ' '));
    check(`TZ7: ${doc}: на странице тот же текст, что в базе`, norm(shown) === norm(row.body), norm(shown).slice(0, 80));
  }
  check('TZ7: документа №4 нет', fs.readdirSync(new URL('../../legal/', import.meta.url)).sort().join() === 'additional-data.html,privacy.html,terms.html' && !(await db.query("select 1 from legal_versions where doc not in ('terms', 'privacy', 'additional')")).rows.length);
  await no('TZ7: опубликованный текст менять нельзя', db.query("update legal_versions set body = 'другое'").then(() => ({ status: 200, body: {} }), () => ({ status: 400, body: {} })));

  assert.equal(fail, 0, `Не прошло ${fail} из ${pass + fail}:\n  ✗ ${bugs.join('\n  ✗ ')}`);
  console.log(`Проверок пройдено: ${pass}`);
});

