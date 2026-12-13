// Локальный движок: повторяет правила серверных RPC (см. supabase/migrations) на localStorage.
// Нужен для разработки/проверки без Supabase. В нём НЕТ демо-смен: база пустая, пока пользователи сами не создадут данные.
import { CONFIG } from './config.js';
import { dist, isWeekend, todayISO, addDays, uid, PAYOUT, payoutMinDay } from './util.js';
import { TRUCKS, PAINTS, UPGRADE_COST, QUESTS, MILESTONES, DAILY_BONUS, DAILY_CAP, levelOfXp, levelById, truckById } from './game-core.js';

const KEY = 'sh_local_db_v1';
const DEFAULT_CATEGORIES = ['Грузчики', 'Разнорабочие', 'Склад / комплектация', 'Уборка', 'Погрузка / разгрузка', 'Курьеры', 'Промоутеры', 'Официанты / кухня', 'Монтаж / стройка', 'Прочее'];
const WORKER_WEIGHTS = { name: 15, city: 10, age: 15, avatar: 10, phone: 5, about: 5, experience: 10, skills: 10, license: 5, selfemployed: 5, night: 5, tools: 5 };

const fresh = () => ({
  seq: 1, users: [], workers: {}, contractors: {}, drafts: {},
  categories: DEFAULT_CATEGORIES.map((name, i) => ({ id: i + 1, name, active: true })),
  shifts: [], applications: [], members: [], messages: [], favorites: [], skips: [], shiftFavs: [],
  reviews: [], notifications: [], reports: [], events: [], audit: [], idem: {}, broadcasts: [],
});

let db = load();
function load() { try { return JSON.parse(localStorage.getItem(KEY)) || fresh(); } catch { return fresh(); } }
function save() { localStorage.setItem(KEY, JSON.stringify(db)); }
function reload() { db = load(); }
const id = () => db.seq++;
const now = () => Date.now();
const fail = (code, msg) => { const e = new Error(msg || code); e.code = code; throw e; };
const arr = (v) => (Array.isArray(v) ? v : []);

function audit(actor, action, meta) { db.audit.push({ id: id(), actor, action, meta, at: now() }); if (db.audit.length > 2000) db.audit.shift(); }
// режим, которому адресовано уведомление (null — обоим), как _nrole в базе
function nrole(n) {
  if (['new_application', 'member_left', 'shift_overdue'].includes(n.type)) return 'contractor';
  if (['accepted', 'rejected', 'shift_cancelled', 'shift_completed', 'shift_closed', 'shift_updated', 'removed', 'role', 'saved_gone', 'new_shift_from_fav'].includes(n.type)) return 'worker';
  if (n.type === 'review') return String(n.link || '').startsWith('#/c/') ? 'contractor' : 'worker';
  if (n.type === 'message') {
    const l = String(n.link || ''), k = Number(l.slice(7));
    if (l.startsWith('#/team/')) { const s = db.shifts.find((x) => x.id === k); return s && s.contractor_id === n.user_id ? 'contractor' : 'worker'; }
    if (l.startsWith('#/chat/')) { const a = db.applications.find((x) => x.id === k); return a && a.worker_id === n.user_id ? 'worker' : 'contractor'; }
  }
  return null;
}
const forRole = (n, role) => !role || !nrole(n) || nrole(n) === role;
// получатели рассылки: как _broadcast_targets на сервере
const broadcastTargets = (aud) => db.users.filter((u) => !u.blocked && !u.deleted && (aud === 'workers' ? u.roles.includes('worker') : aud === 'contractors' ? u.roles.includes('contractor') : true)).map((u) => u.id);
function notify(userId, type, text, link) { db.notifications.push({ id: id(), user_id: userId, type, text, link: link || null, read: false, at: now() }); }

export const profilePercent = (w) => {
  if (!w) return 0;
  const has = { name: !!w.name, city: !!w.city, age: !!w.age, avatar: !!w.avatar, phone: !!w.phone, about: !!w.about, experience: !!w.experience,
    skills: arr(w.skills).length > 0, license: arr(w.license).length > 0, selfemployed: !!w.selfemployed, night: !!w.night, tools: !!w.tools };
  return Object.entries(WORKER_WEIGHTS).reduce((s, [k, v]) => s + (has[k] ? v : 0), 0);
};

// ---------- агрегаты ----------
function ratingOf(userId) {
  const r = db.reviews.filter((x) => x.to_user === userId);
  if (!r.length) return { rating: null, reviews: 0 };
  return { rating: Math.round((r.reduce((s, x) => s + x.stars, 0) / r.length) * 10) / 10, reviews: r.length };
}
const doneShifts = (userId) => db.applications.filter((a) => a.worker_id === userId && a.status === 'completed').length;
const contractorDone = (cid) => db.shifts.filter((s) => s.contractor_id === cid && s.status === 'completed').length;
const acceptedCount = (sid) => db.members.filter((m) => m.shift_id === sid && m.role !== 'owner').length;

function contractorView(cid) {
  const c = db.contractors[cid]; if (!c) return null;
  return { id: cid, name: c.name, company: c.company, avatar: c.avatar, about: c.about, city: c.city, verified: !!c.verified, shifts_done: contractorDone(cid), ...ratingOf(cid) };
}
function workerView(uidv, full) {
  const w = db.workers[uidv]; if (!w) return null;
  const pct = profilePercent(w);
  const v = { user_id: uidv, name: w.name, avatar: w.avatar, city: w.city, age: w.age, skills: arr(w.skills), percent: pct,
    verified: pct >= CONFIG.MIN_VERIFIED_PERCENT, shifts_done: doneShifts(uidv), ...ratingOf(uidv),
    about: w.about, experience: w.experience, license: arr(w.license), selfemployed: w.selfemployed, night: w.night, tools: w.tools };
  if (full) v.phone = w.phone;
  return v;
}

// как на сервере (миграции 009 и 025): часы для почасовой оплаты, заголовок из начала описания, проверка срока выплаты
const shiftHours = (s) => { if (s.until_done) return 8; const [a, b] = [s.start, s.end].map((t) => { const [x, y] = String(t).split(':'); return +x * 60 + +y; }); return Math.max(1, ((b - a + 1440) % 1440) / 60); };
// Отклики доступны только в течение двух часов после начала смены (московское время, окно может перейти через полночь).
const mskStamp = (date, time) => Date.parse(`${date}T${time}:00+03:00`);
const shiftFeedOpen = (s) => { const started = mskStamp(s.date, s.start); return !Number.isNaN(started) && started + 2 * 60 * 60e3 > now(); };
const shiftEnded = (s) => {
  if (s.until_done) { const next = mskStamp(s.date, '00:00') + 864e5; return Number.isNaN(next) || next <= now(); }
  const start = mskStamp(s.date, s.start); let end = mskStamp(s.date, s.end);
  if (Number.isNaN(start) || Number.isNaN(end)) return true;
  if (end <= start) end += 864e5;
  return end <= now();
};
const titleFrom = (d) => { const t = String(d || '').replace(/\s+/g, ' ').trim(); if (t.length <= 60) return t; const cut = t.slice(0, 58).replace(/\s+\S*$/, '').replace(/[\s,.;:\-–—]+$/, ''); return (cut || t.slice(0, 58)) + '…'; };
function payoutCheck(kind, pd, s) {
  if (!kind) fail('invalid', 'Выберите срок выплаты');
  if (!PAYOUT.some(([k]) => k === kind)) fail('invalid', 'Некорректный срок выплаты');
  if (kind !== 'date') return;
  const lim = payoutMinDay(s);
  if (!pd) fail('invalid', 'Укажите дату выплаты');
  if (pd < lim) fail('invalid', s.until_done ? 'Дата выплаты не может быть раньше даты смены' : 'Дата выплаты не может быть раньше окончания смены');
  if (pd > addDays(lim, 366)) fail('invalid', 'Дата выплаты — не позже чем через год после смены');
}

function shiftView(s, me, origin) {
  const v = { pay_type: 'shift', until_done: false, payout_kind: null, payout_date: null, completed_at: null, ...s, contractor: contractorView(s.contractor_id), accepted_count: acceptedCount(s.id), category_name: (db.categories.find((c) => c.id === s.category_id) || {}).name };
  v.total = v.pay_type === 'hour' ? Math.round(v.pay * shiftHours(v)) : v.pay;
  v.applications_open = shiftFeedOpen(s); v.ended = shiftEnded(s);
  if (origin && s.lat != null) v.distance_km = dist(origin.lat, origin.lng, s.lat, s.lng);
  if (me) { const a = db.applications.find((x) => x.shift_id === s.id && x.worker_id === me); v.my_status = a ? a.status : null; v.my_application_id = a ? a.id : null; }
  return v;
}

// ---------- проверки ----------
function actor(uidv) {
  const u = db.users.find((x) => x.id === uidv);
  if (!u) fail('unauthorized', 'Нужно войти');
  if (u.blocked) fail('blocked', 'Аккаунт заблокирован');
  return u;
}
function isSenior(shiftId, userId, perm) {
  const m = db.members.find((x) => x.shift_id === shiftId && x.user_id === userId && x.role === 'senior');
  return !!(m && (!perm || (m.perms || []).includes(perm)));
}
function canManage(s, userId, perm) { return s.contractor_id === userId || isSenior(s.id, userId, perm); }
// анкету видят сам исполнитель, админ и подрядчик смены, на которую есть отклик (как _worker_visible в базе)
function workerVisible(me, wid) { return me === wid || !!(db.users.find((u) => u.id === me) || {}).is_admin || db.applications.some((a) => a.worker_id === wid && canManage(shiftOr404(a.shift_id), me, 'applications')); }
const EXTRA = ['photo', 'phone', 'about', 'experience', 'skills', 'license', 'selfemployed', 'preferences'];
const extraOf = (u) => u.extra_consent || [];
function extraFilled(uid) {
  const w = db.workers[uid] || {}, c = db.contractors[uid] || {};
  return [(w.avatar || c.avatar) && 'photo', w.phone && 'phone', (w.about || c.about) && 'about', w.experience && 'experience', arr(w.skills).length && 'skills', arr(w.license).length && 'license', w.selfemployed && 'selfemployed', (w.night || w.tools) && 'preferences'].filter(Boolean);
}
function clearExtra(uid, cats) {
  const w = db.workers[uid], c = db.contractors[uid], has = (k) => cats.includes(k);
  if (w) { if (has('photo')) w.avatar = null; if (has('phone')) w.phone = ''; if (has('about')) w.about = ''; if (has('experience')) w.experience = ''; if (has('skills')) w.skills = []; if (has('license')) w.license = []; if (has('selfemployed')) w.selfemployed = false; if (has('preferences')) { w.night = false; w.tools = false; } }
  if (c) { if (has('photo')) c.avatar = null; if (has('about')) c.about = ''; }
}
function shiftOr404(sid) { const s = db.shifts.find((x) => x.id === sid); if (!s) fail('not_found', 'Смена не найдена'); return s; }

function withIdem(userId, key, fn) {
  if (!key) return fn();
  const k = userId + ':' + key;
  if (db.idem[k] !== undefined) return db.idem[k];
  const r = fn(); db.idem[k] = r; return r;
}

// ---------- API ----------
const API = {
  // Auth: в локальном режиме tg-пользователь берётся как есть (на сервере — только после проверки initData)
  login({ tg_id, first_name, username }) {
    let u = db.users.find((x) => x.tg_id === Number(tg_id));
    if (!u) {
      u = { id: id(), tg_id: Number(tg_id), first_name: first_name || 'Пользователь', username: username || null, roles: [], is_admin: Number(tg_id) === 1, blocked: false, created_at: now() };
      db.users.push(u);
    }
    if (u.blocked) fail('blocked', 'Аккаунт заблокирован');
    return API.me(u.id);
  },
  me(me) {
    const u = actor(me);
    return { id: u.id, tg_id: u.tg_id, first_name: u.first_name, username: u.username, roles: u.roles, is_admin: u.is_admin,
      worker: workerView(u.id, true), contractor: db.contractors[u.id] ? { ...db.contractors[u.id], ...contractorView(u.id) } : null,
      unread: db.notifications.filter((n) => n.user_id === u.id && !n.read).length, phone_verified: !!u.phone_verified || u.is_admin, phone_number: u.phone_verified || null,
      unread_worker: db.notifications.filter((n) => n.user_id === u.id && !n.read && (nrole(n) || 'worker') === 'worker').length,
      unread_contractor: db.notifications.filter((n) => n.user_id === u.id && !n.read && (nrole(n) || 'contractor') === 'contractor').length,
      terms_accepted: !!u.terms_ok, had_terms: false, extra_consent: extraOf(u), extra_pending: extraFilled(u.id).filter((c) => !extraOf(u).includes(c)), draft_pending: !!(db.drafts && db.drafts[u.id] && db.drafts[u.id].pending) };
  },
  acceptTerms(me, p = {}) {
    if (p.age18 !== true || p.terms !== true) fail('invalid', 'Подтвердите, что вам исполнилось 18 лет, и примите Пользовательское соглашение');
    actor(me).terms_ok = true; return true;
  },
  giveExtraConsent(me, p = {}) {
    const u = actor(me); if (p.agreed !== true) fail('invalid', 'Отметьте согласие');
    const cats = arr(p.categories); if (!cats.length || cats.some((c) => !EXTRA.includes(c))) fail('invalid', 'Некорректный список данных');
    u.extra_consent = [...new Set([...extraOf(u), ...cats])]; return API.me(me);
  },
  revokeExtraConsent(me, list) {
    const u = actor(me), cats = list ? arr(list) : EXTRA;
    clearExtra(me, cats); u.extra_consent = extraOf(u).filter((c) => !cats.includes(c)); return API.me(me);
  },
  myConsents() { return []; },
  devVerifyPhone(me) { actor(me).phone_verified = '9000000000'; return true; },   // только локальный режим: на сервере номер подтверждает бот
  phoneReset(me) { actor(me).phone_verified = null; return API.me(me); },
  saveShiftDraft(me, d) { actor(me); db.drafts = db.drafts || {}; db.drafts[me] = d; return true; },
  getShiftDraft(me) { return (db.drafts && db.drafts[me]) || null; },
  deleteShiftDraft(me) { if (db.drafts) delete db.drafts[me]; return true; },
  deleteAccount() { fail('invalid', 'В локальном режиме разработки удаление недоступно — используйте «Стереть все локальные данные»'); },
  categories() { return db.categories.filter((c) => c.active); },

  saveWorker(me, p) {
    const u = actor(me);
    const name = String(p.name || '').trim(), city = String(p.city || '').trim(), age = Number(p.age);
    if (name.length < 2) fail('invalid', 'Укажите имя');
    if (!city) fail('invalid', 'Укажите город');
    if (!(Number.isInteger(age) && age >= 18 && age <= 90)) fail('invalid', 'Укажите точный возраст: целое число от 18 лет');
    const ok = extraOf(u), has = (c) => ok.includes(c);
    db.workers[me] = { name, city, age, avatar: has('photo') ? p.avatar || null : null, phone: has('phone') ? p.phone || '' : '', about: has('about') ? p.about || '' : '', experience: has('experience') ? p.experience || '' : '',
      skills: has('skills') ? arr(p.skills).map((s) => String(s).trim()).filter(Boolean) : [], license: has('license') ? arr(p.license) : [], selfemployed: has('selfemployed') && !!p.selfemployed, night: has('preferences') && !!p.night, tools: has('preferences') && !!p.tools };
    if (!u.roles.includes('worker')) u.roles.push('worker');
    return API.me(me);
  },
  saveContractor(me, p) {
    const u = actor(me);
    const name = String(p.name || '').trim(), city = String(p.city || '').trim();
    if (name.length < 2) fail('invalid', 'Укажите имя');
    if (!city) fail('invalid', 'Укажите город');
    const old = db.contractors[me] || {}, ok = extraOf(u);
    db.contractors[me] = { ...old, name, company: p.company, city, about: ok.includes('about') ? p.about || '' : '', avatar: ok.includes('photo') ? p.avatar || null : null, verified: !!old.verified };
    if (!u.roles.includes('contractor')) u.roles.push('contractor');
    return API.me(me);
  },

  // ----- игра «Рейс» (на сервере — миграция 024) -----
  gameState(me) { return gameView(me); },
  gameStart(me, o = {}) {
    const g = gameOf(me); if (!o.endless && !levelById(o.level)) fail('not_found', 'Такого рейса нет');
    if (o.level > 1 && !g.stars[o.level - 1]) fail('forbidden', 'Сначала пройдите предыдущий рейс');
    const r = { run_id: id(), seed: Math.floor(Math.random() * 2147483647), level: o.endless ? null : o.level }; g.run = r; return r;
  },
  gameFinish(me, runId, s = {}) {
    const g = gameOf(me), L = levelById(g.run && g.run.level), day = gameDay(g);
    const completed = !!(L && s.completed), stars = completed ? 1 + (s.cargo >= L.cargo ? 1 : 0) + (s.hits === 0 ? 1 : 0) : 0, old = L ? g.stars[L.id] || 0 : 0, fresh = Math.max(0, stars - old);
    const raw = Math.floor(s.coins * (1 + truckById(g.truck).coinBonus)) + (L ? fresh * L.reward : Math.floor(s.distance / 50)), earned = Math.min(raw, Math.max(0, DAILY_CAP - day.earned));
    const xp = Math.floor(s.distance / 10) + fresh * 25 + (completed ? 10 : 0), before = levelOfXp(g.xp), after = levelOfXp(g.xp + xp); let bonus = 0; for (let i = before + 1; i <= after; i++) bonus += 50 * i;
    g.coins += earned + bonus; g.xp += xp; g.total_distance += s.distance; g.total_runs++; if (L && stars > old) g.stars[L.id] = stars; if (!L) g.best_endless = Math.max(g.best_endless, s.distance);
    day.earned += earned; const P = day.progress, add = (k, v) => { P[k] = (P[k] || 0) + (v || 0); };
    add('distance', s.distance); add('coins', s.coins); add('cargo', s.cargo); add('runs', 1); add('jumps', s.jumps); add('ducks', s.ducks); add('clean', completed && s.hits === 0 ? 1 : 0);
    return { earned, capped: earned < raw, xp, completed, stars, new_stars: fresh, best: g.best_endless, level_before: before, level_after: after, level_bonus: bonus, distance: s.distance, cargo: s.cargo, hits: s.hits, state: gameView(me) };
  },
  gameBuy(me, { kind, id: item }) {
    const g = gameOf(me), x = (kind === 'truck' ? TRUCKS : PAINTS).find((i) => i.id === item); if (!x) fail('not_found', 'Такого нет в гараже');
    if (g.coins < x.price) fail('invalid', 'Не хватает бонусов'); g.coins -= x.price;
    if (kind === 'truck') { g.trucks.push(item); g.truck = item; } else { g.paints.push(item); g.paint = item; } return gameView(me);
  },
  gameSelect(me, { kind, id: item }) { const g = gameOf(me); if (kind === 'truck') g.truck = item; else g.paint = item; return gameView(me); },
  gameUpgrade(me, item) { const g = gameOf(me), l = g.upgrades[item] || 0; if (l >= UPGRADE_COST.length) fail('conflict', 'Улучшение уже на максимуме'); if (g.coins < UPGRADE_COST[l]) fail('invalid', 'Не хватает бонусов'); g.coins -= UPGRADE_COST[l]; g.upgrades[item] = l + 1; return gameView(me); },
  gameClaimQuest(me, qid) { const g = gameOf(me), d = gameDay(g), q = QUESTS.find((x) => x.id === qid); if ((d.progress[q.type] || 0) < q.target) fail('invalid', 'Задание ещё не выполнено'); if (d.claimed.includes(qid)) fail('conflict', 'Награда уже получена'); d.claimed.push(qid); g.coins += q.reward; return gameView(me); },
  gameClaimMilestone(me, mid) { const g = gameOf(me), m = MILESTONES.find((x) => x.id === mid); if (gameProgress(g, m.type) < m.target) fail('invalid', 'Достижение ещё не выполнено'); if (g.milestones.includes(mid)) fail('conflict', 'Награда уже получена'); g.milestones.push(mid); g.coins += m.reward; return gameView(me); },
  gameDailyBonus(me) { const g = gameOf(me), t = todayISO(); if (g.last_bonus === t) fail('conflict', 'Сегодняшний бонус уже получен'); const amount = gameNext(g); g.streak = g.last_bonus === addDays(t, -1) ? g.streak + 1 : 1; g.last_bonus = t; g.coins += amount; return { ...gameView(me), got: amount }; },

  // ----- поиск смен -----
  feed(me, f = {}) {
    actor(me);
    const origin = f.lat != null ? { lat: f.lat, lng: f.lng } : CONFIG.DEFAULT_CITY;
    const t = todayISO();
    const skipped = new Set(db.skips.filter((s) => s.user_id === me).map((s) => s.shift_id));
    const applied = new Set(db.applications.filter((a) => a.worker_id === me).map((a) => a.shift_id));
    const saved = new Set((db.shiftFavs || []).filter((x) => x.user_id === me).map((x) => x.shift_id));
    let list = db.shifts.filter((s) => s.status === 'open' && !s.hidden && s.contractor_id !== me && !shiftEnded(s) && shiftFeedOpen(s) && !applied.has(s.id) && (f.include_skipped || !skipped.has(s.id)) && (f.include_saved || !saved.has(s.id)));
    if (f.date === 'today') list = list.filter((s) => s.date === t);
    else if (f.date === 'tomorrow') list = list.filter((s) => s.date === addDays(t, 1));
    else if (f.date === 'weekend') list = list.filter((s) => isWeekend(s.date));
    if (f.min_pay) list = list.filter((s) => s.pay >= f.min_pay);
    // смены без категории попадают в общую выдачу и не пропадают при фильтре по видам работ
    if (f.categories && f.categories.length) list = list.filter((s) => s.category_id == null || f.categories.includes(s.category_id));
    if (f.similar_to) { const b = shiftOr404(f.similar_to); list = list.filter((s) => s.id !== b.id && (b.category_id == null || s.category_id === b.category_id)); }
    let out = list.map((s) => shiftView(s, me, origin));
    if (f.radius_km) out = out.filter((s) => s.distance_km == null || s.distance_km <= f.radius_km);
    out.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start) || b.id - a.id);
    const off = f.offset || 0, lim = f.limit || 20;
    return { items: out.slice(off, off + lim), total: out.length, next: off + lim < out.length ? off + lim : null };
  },
  getShift(me, sid) { actor(me); return { ...shiftView(shiftOr404(sid), me, null), saved: (db.shiftFavs || []).some((f) => f.user_id === me && f.shift_id === sid) }; },
  // «В избранное» на карточке смены (как shift_favs на сервере)
  toggleShiftFav(me, sid) { actor(me); shiftOr404(sid); db.shiftFavs = db.shiftFavs || []; const i = db.shiftFavs.findIndex((f) => f.user_id === me && f.shift_id === sid); if (i >= 0) { db.shiftFavs.splice(i, 1); return false; } db.shiftFavs.push({ user_id: me, shift_id: sid, at: now() }); return true; },
  savedShifts(me) {
    actor(me);
    return (db.shiftFavs || []).filter((f) => f.user_id === me).sort((a, b) => b.at - a.at).map((f) => db.shifts.find((s) => s.id === f.shift_id))
      .filter((s) => s && s.status === 'open' && !s.hidden && !shiftEnded(s) && shiftFeedOpen(s) && !db.applications.some((a) => a.shift_id === s.id && a.worker_id === me)).map((s) => ({ ...shiftView(s, me, null), saved: true }));
  },
  skip(me, sid) { actor(me); if (!db.skips.find((s) => s.user_id === me && s.shift_id === sid)) db.skips.push({ user_id: me, shift_id: sid, at: now() }); return true; },
  unskip(me, sid) { actor(me); db.skips = db.skips.filter((s) => !(s.user_id === me && s.shift_id === sid)); return true; },
  mySkips(me) {
    actor(me);
    return db.skips.filter((k) => k.user_id === me).sort((a, b) => b.at - a.at).map((k) => ({ k, s: db.shifts.find((x) => x.id === k.shift_id) }))
      .filter(({ s }) => s && s.status === 'open' && !s.hidden && !shiftEnded(s) && shiftFeedOpen(s) && !db.applications.some((a) => a.shift_id === s.id && a.worker_id === me))
      .map(({ k, s }) => ({ ...shiftView(s, me, null), skipped_at: k.at }));
  },
  unskipAll(me) { actor(me); const n = db.skips.filter((s) => s.user_id === me).length; db.skips = db.skips.filter((s) => s.user_id !== me); return n; },

  // ----- отклик (идемпотентен: unique(shift, worker)) -----
  apply(me, sid) {
    const u = actor(me);
    if (!db.workers[me]) fail('profile_required', 'Сначала заполните профиль исполнителя');
    const s = shiftOr404(sid);
    const ex = db.applications.find((a) => a.shift_id === sid && a.worker_id === me);
    if (ex) return { ...ex, duplicate: true };
    if (s.contractor_id === me) fail('own_shift', 'Нельзя откликнуться на свою смену');
    if (s.status !== 'open' || s.hidden) fail('closed', 'Смена уже закрыта');
    if (!shiftFeedOpen(s)) fail('closed', 'Время для отклика на смену уже прошло');
    if (shiftEnded(s)) fail('closed', 'Время смены уже прошло');
    const a = { id: id(), shift_id: sid, worker_id: me, status: 'pending', created_at: now(), updated_at: now() };
    db.applications.push(a);
    notify(s.contractor_id, 'new_application', `Новый отклик: ${db.workers[me].name} — «${s.title}»`, `#/c/shift/${sid}`);
    db.skips = db.skips.filter((x) => !(x.user_id === me && x.shift_id === sid));
    return a;
  },
  withdraw(me, appId) {
    actor(me);
    const a = db.applications.find((x) => x.id === appId && x.worker_id === me);
    if (!a) fail('not_found');
    if (a.status === 'pending') { db.applications = db.applications.filter((x) => x !== a); return { removed: true }; }
    if (a.status === 'accepted') {
      a.status = 'cancelled'; a.updated_at = now();
      db.members = db.members.filter((m) => !(m.shift_id === a.shift_id && m.user_id === me));
      const s = shiftOr404(a.shift_id); if (s.status === 'full') s.status = 'open';
      notify(s.contractor_id, 'member_left', `${db.workers[me].name} отказался от смены «${s.title}»`, `#/c/shift/${s.id}`);
    }
    return a;
  },
  undoApply(me, sid) { // «Вернуть» — только пока отклик в ожидании
    const a = db.applications.find((x) => x.shift_id === sid && x.worker_id === me);
    if (a && a.status === 'pending') { db.applications = db.applications.filter((x) => x !== a); const c = db.notifications.findIndex((n) => n.type === 'new_application' && n.link === `#/c/shift/${sid}` && !n.read); if (c >= 0) db.notifications.splice(c, 1); return true; }
    return false;
  },
  myApplications(me) {
    actor(me);
    return db.applications.filter((a) => a.worker_id === me).sort((a, b) => b.updated_at - a.updated_at)
      .map((a) => ({ ...a, shift: shiftView(shiftOr404(a.shift_id), me, null) }));
  },

  // ----- избранное подрядчиков -----
  toggleFav(me, cid) {
    actor(me);
    const i = db.favorites.findIndex((f) => f.user_id === me && f.target_id === cid);
    if (i >= 0) { db.favorites.splice(i, 1); return false; }
    if (!db.contractors[cid] && !workerVisible(me, cid)) fail('not_found', 'Пользователь не найден');
    db.favorites.push({ user_id: me, target_id: cid, at: now() }); return true;
  },
  favorites(me, kind) { // kind: 'contractor' | 'worker'
    actor(me);
    const ids = db.favorites.filter((f) => f.user_id === me).map((f) => f.target_id);
    return kind === 'worker' ? ids.filter((i) => db.workers[i] && workerVisible(me, i)).map((i) => workerView(i)) : ids.filter((i) => db.contractors[i]).map((i) => ({ ...contractorView(i), open_shifts: db.shifts.filter((s) => s.contractor_id === i && s.status === 'open' && !s.hidden && !shiftEnded(s) && shiftFeedOpen(s)).length }));
  },
  favIds(me) { return db.favorites.filter((f) => f.user_id === me).map((f) => f.target_id); },
  searchContractors(me, q) {
    actor(me); q = String(q || '').trim().toLowerCase().slice(0, 60);
    return Object.keys(db.contractors).map(Number).filter((id) => id !== me && (!db.users.find((u) => u.id === id) || !db.users.find((u) => u.id === id).blocked))
      .map((id) => ({ id, c: db.contractors[id] })).filter(({ c }) => !q || String(c.company || '').toLowerCase().includes(q) || String(c.name || '').toLowerCase().includes(q))
      .sort((a, b) => contractorDone(b.id) - contractorDone(a.id)).slice(0, 20).map(({ id }) => contractorView(id));
  },
  contractorPage(me, cid) {
    actor(me);
    const open = db.shifts.filter((s) => s.contractor_id === cid && s.status === 'open' && !s.hidden && !shiftEnded(s) && shiftFeedOpen(s));
    const done = db.shifts.filter((s) => s.contractor_id === cid && s.status === 'completed' && !s.hidden).sort((a, b) => (b.date + b.start).localeCompare(a.date + a.start));
    return { contractor: contractorView(cid), active_count: open.length, completed_count: done.length, completed: done.slice(0, 30).map((s) => shiftView(s, me, null)),
      shifts: open.map((s) => shiftView(s, me, null)),
      reviews: db.reviews.filter((r) => r.to_user === cid).slice(-10).reverse().map((r) => (cid === me ? { ...r, from_name: (db.workers[r.from_user] || db.contractors[r.from_user] || {}).name } : { ...r, from_user: null, from_avatar: null, from_name: 'Исполнитель' }))
      , is_fav: db.favorites.some((f) => f.user_id === me && f.target_id === cid) };
  },
  workerPage(me, wid) {
    actor(me);
    if (!db.workers[wid] || !workerVisible(me, wid)) fail('not_found', 'Исполнитель не найден');
    return { worker: workerView(wid, me === wid), active: [], active_count: 0, reviews: db.reviews.filter((r) => r.to_user === wid).slice(-10).reverse().map((r) => ({ ...r, from_name: (db.contractors[r.from_user] || {}).name })), is_fav: db.favorites.some((f) => f.user_id === me && f.target_id === wid) };
  },

  // ----- подрядчик -----
  createShift(me, p, reqId) {
    const owner = actor(me);
    if (!db.contractors[me]) fail('profile_required', 'Сначала заполните профиль подрядчика');
    if (!owner.phone_verified && !owner.is_admin) fail('phone_unverified', 'Подтвердите номер телефона через Telegram, чтобы публиковать смены');
    if (db.drafts) delete db.drafts[me];
    return withIdem(me, reqId, () => {
      let title = String(p.title || '').trim(), description = String(p.description || '').trim();
      const address = String(p.address || '').trim(), cat = p.category_id ? Number(p.category_id) : null, ud = !!p.until_done;
      if (title && title.length < 3) fail('invalid', 'Укажите название смены');
      if (!description) description = title;
      if (description.length < 3) fail('invalid', 'Опишите, что нужно сделать');
      if (!title) title = titleFrom(description);
      if (cat != null && !db.categories.find((c) => c.id === cat && c.active)) fail('invalid', 'Выберите категорию');
      if (address.length < 3) fail('invalid', 'Укажите адрес');
      if (!p.date || p.date < todayISO()) fail('invalid', 'Дата не может быть в прошлом');
      if (!p.start || (!ud && !p.end)) fail('invalid', 'Укажите время начала и окончания');
      if (!ud && p.start === p.end) fail('invalid', 'Время начала и окончания совпадает');
      if (!(Number(p.pay) > 0)) fail('invalid', 'Укажите оплату');
      if (!(Number(p.people) >= 1 && Number(p.people) <= 500)) fail('invalid', 'Укажите количество людей');
      const end = ud ? '23:59' : p.end;
      payoutCheck(p.payout_kind, p.payout_date, { date: p.date, start: p.start, end, until_done: ud });
      const s = { id: id(), contractor_id: me, title, category_id: cat, description, address, lat: p.lat ?? null, lng: p.lng ?? null,
        date: p.date, start: p.start, end, pay: Math.round(Number(p.pay)), people: Math.round(Number(p.people)), requirements: arr(p.requirements), status: 'open', hidden: false, created_at: now(),
        pay_type: p.pay_type === 'hour' ? 'hour' : 'shift', until_done: ud, region: p.region === 'mo' ? 'mo' : 'msk', payout_kind: p.payout_kind, payout_date: p.payout_kind === 'date' ? p.payout_date : null };
      db.shifts.push(s);
      db.members.push({ shift_id: s.id, user_id: me, role: 'owner', perms: [], attended: null, at: now() });
      if (p.notify_favorites) {
        const fav = db.favorites.filter((f) => f.user_id === me && db.workers[f.target_id]).map((f) => f.target_id);
        fav.forEach((w) => notify(w, 'new_shift_from_fav', `Новая смена от ${db.contractors[me].name}: «${s.title}»`, `#/w/shift/${s.id}`));
      }
      audit(me, 'shift.create', { id: s.id });
      return shiftView(s, me, null);
    });
  },
  myShifts(me) {
    actor(me);
    return db.shifts.filter((s) => s.contractor_id === me).sort((a, b) => (b.date + b.start).localeCompare(a.date + a.start))
      .map((s) => ({ ...shiftView(s, me, null), pending_count: db.applications.filter((a) => a.shift_id === s.id && a.status === 'pending').length }));
  },
  contractorStats(me) {
    actor(me);
    const mine = db.shifts.filter((s) => s.contractor_id === me);
    const ids = new Set(mine.map((s) => s.id));
    return { active: mine.filter((s) => ['open', 'full'].includes(s.status)).length, new_applications: db.applications.filter((a) => ids.has(a.shift_id) && a.status === 'pending').length,
      workers: new Set(db.members.filter((m) => ids.has(m.shift_id) && m.role !== 'owner').map((m) => m.user_id)).size, done: mine.filter((s) => s.status === 'completed').length };
  },
  updateShift(me, sid, patch) {
    actor(me);
    const s = shiftOr404(sid);
    if (s.contractor_id !== me) fail('forbidden', 'Только владелец смены');
    if (!['open', 'full'].includes(s.status)) fail('closed', 'Смену уже нельзя изменить');
    const allowed = ['pay', 'pay_type', 'until_done', 'people', 'start', 'end', 'requirements', 'description', 'payout_kind', 'payout_date'];
    const changed = [];
    if (patch.until_done) patch = { ...patch, end: '23:59' };
    if (patch.description !== undefined) { const d = String(patch.description || '').trim(); if (d && d.length < 3) fail('invalid', 'Опишите, что нужно сделать'); patch = { ...patch, description: d }; }
    if (patch.payout_kind !== undefined) patch = { ...patch, payout_date: patch.payout_kind === 'date' ? patch.payout_date || null : null };
    const next = { ...s, ...Object.fromEntries(allowed.filter((k) => patch[k] !== undefined).map((k) => [k, patch[k]])) };
    if (next.payout_kind || patch.payout_kind !== undefined) payoutCheck(next.payout_kind, next.payout_date, next);
    for (const k of allowed) {
      if (patch[k] === undefined) continue;
      let v = patch[k];
      if (k === 'pay' || k === 'people') { v = Math.round(Number(v)); if (!(v > 0)) fail('invalid', 'Некорректное значение'); }
      if (k === 'people' && v < acceptedCount(sid)) fail('invalid', `Уже принято ${acceptedCount(sid)} чел.`);
      if (JSON.stringify(s[k]) !== JSON.stringify(v)) { s[k] = v; if (k !== 'description') changed.push(k); else if (v) s.title = titleFrom(v); }
    }
    if (s.status === 'full' && acceptedCount(sid) < s.people) s.status = 'open';
    if (s.status === 'open' && acceptedCount(sid) >= s.people) s.status = 'full';
    if (changed.length) db.applications.filter((a) => a.shift_id === sid && ['pending', 'accepted'].includes(a.status)).forEach((a) => notify(a.worker_id, 'shift_updated', `Условия смены обновлены: «${s.title}»`, `#/w/shift/${sid}`));
    audit(me, 'shift.update', { id: sid, changed });
    return shiftView(s, me, null);
  },
  cancelShift(me, sid) {
    actor(me);
    const s = shiftOr404(sid);
    if (s.contractor_id !== me) fail('forbidden');
    if (s.status === 'cancelled' || s.status === 'completed') return shiftView(s, me, null);
    s.status = 'cancelled';
    db.applications.filter((a) => a.shift_id === sid && ['pending', 'accepted'].includes(a.status)).forEach((a) => { a.status = 'cancelled'; a.updated_at = now(); notify(a.worker_id, 'shift_cancelled', `Смена отменена: «${s.title}»`, `#/w/mine`); });
    audit(me, 'shift.cancel', { id: sid });
    return shiftView(s, me, null);
  },
  completeShift(me, sid) {
    actor(me);
    const s = shiftOr404(sid);
    if (s.contractor_id !== me) fail('forbidden');
    if (!['open', 'full'].includes(s.status)) return shiftView(s, me, null);
    s.status = 'completed'; s.completed_at = now();
    db.applications.filter((a) => a.shift_id === sid && a.status === 'pending').forEach((a) => { a.status = 'rejected'; a.updated_at = now(); });
    db.applications.filter((a) => a.shift_id === sid && a.status === 'accepted').forEach((a) => { a.status = 'completed'; a.updated_at = now(); notify(a.worker_id, 'shift_completed', `Смена завершена: «${s.title}». Оцените подрядчика`, `#/review/${sid}`); });
    audit(me, 'shift.complete', { id: sid });
    return shiftView(s, me, null);
  },
  applicants(me, sid) {
    actor(me);
    const s = shiftOr404(sid);
    if (!canManage(s, me, 'applications')) fail('forbidden');
    return db.applications.filter((a) => a.shift_id === sid).sort((a, b) => a.created_at - b.created_at || a.id - b.id).map((a) => ({ ...a, worker: workerView(a.worker_id) }));
  },
  decide(me, appId, decision) {
    actor(me);
    const a = db.applications.find((x) => x.id === appId); if (!a) fail('not_found');
    const s = shiftOr404(a.shift_id);
    if (!canManage(s, me, 'applications')) fail('forbidden');
    if (!['accepted', 'rejected'].includes(decision)) fail('invalid');
    if (a.status === decision) return a; // идемпотентно
    if (a.status !== 'pending') fail('conflict', 'Заявка уже обработана');
    if (decision === 'accepted') {
      if (s.status !== 'open') fail('closed', 'Смена закрыта');
      if (acceptedCount(s.id) >= s.people) fail('full', 'Все места заняты');
      a.status = 'accepted';
      db.members.push({ shift_id: s.id, user_id: a.worker_id, role: 'worker', perms: [], attended: null, at: now() });
      if (acceptedCount(s.id) >= s.people) s.status = 'full';
      notify(a.worker_id, 'accepted', `Вас приняли: «${s.title}». Вы в команде смены`, `#/team/${s.id}`);
    } else { a.status = 'rejected'; notify(a.worker_id, 'rejected', `Отклик отклонён: «${s.title}»`, `#/w/mine`); }
    a.updated_at = now();
    audit(me, 'application.' + decision, { id: appId });
    return a;
  },

  // ----- команда и чат -----
  team(me, sid) {
    actor(me);
    const s = shiftOr404(sid);
    if (!db.members.some((m) => m.shift_id === sid && m.user_id === me)) fail('forbidden', 'Вы не в команде этой смены');
    const members = db.members.filter((m) => m.shift_id === sid).map((m) => ({ ...m, name: m.role === 'owner' ? (db.contractors[m.user_id] || {}).name : (db.workers[m.user_id] || {}).name, avatar: (db.workers[m.user_id] || db.contractors[m.user_id] || {}).avatar }));
    return { shift: shiftView(s, me, null), members, my_role: (members.find((m) => m.user_id === me) || {}).role, my_perms: (members.find((m) => m.user_id === me) || {}).perms, pinned: db.messages.find((x) => x.scope === 'shift:' + sid && x.pinned) || null };
  },
  myTeams(me) {
    actor(me);
    return db.members.filter((m) => m.user_id === me && m.role !== 'owner').map((m) => shiftView(shiftOr404(m.shift_id), me, null)).filter((s) => s.status !== 'cancelled');
  },
  setSenior(me, sid, userId, perms) {
    actor(me); const s = shiftOr404(sid);
    if (s.contractor_id !== me) fail('forbidden');
    const m = db.members.find((x) => x.shift_id === sid && x.user_id === userId && x.role !== 'owner'); if (!m) fail('not_found');
    const p = arr(perms).filter((x) => ['pin', 'attendance', 'remove', 'applications'].includes(x));
    if (p.length) { m.role = 'senior'; m.perms = p; } else { m.role = 'worker'; m.perms = []; }
    notify(userId, 'role', p.length ? `Вы назначены старшим смены «${s.title}»` : `Права старшего сняты: «${s.title}»`, `#/team/${sid}`);
    audit(me, 'member.senior', { sid, userId, p });
    return m;
  },
  removeMember(me, sid, userId) {
    actor(me); const s = shiftOr404(sid);
    if (!canManage(s, me, 'remove')) fail('forbidden');
    const m = db.members.find((x) => x.shift_id === sid && x.user_id === userId && x.role !== 'owner'); if (!m) fail('not_found');
    if (m.role === 'senior' && s.contractor_id !== me) fail('forbidden', 'Старшего может удалить только подрядчик');
    db.members = db.members.filter((x) => x !== m);
    const a = db.applications.find((x) => x.shift_id === sid && x.worker_id === userId && x.status === 'accepted'); if (a) { a.status = 'cancelled'; a.updated_at = now(); }
    if (s.status === 'full') s.status = 'open';
    notify(userId, 'removed', `Вас исключили из команды: «${s.title}»`, `#/w/mine`);
    audit(me, 'member.remove', { sid, userId });
    return true;
  },
  setAttendance(me, sid, userId, value) {
    actor(me); const s = shiftOr404(sid);
    if (!canManage(s, me, 'attendance')) fail('forbidden');
    const m = db.members.find((x) => x.shift_id === sid && x.user_id === userId && x.role !== 'owner'); if (!m) fail('not_found');
    m.attended = value; return m;
  },
  messages(me, scope, afterId = 0) {
    actor(me); assertChat(me, scope);
    return db.messages.filter((m) => m.scope === scope && m.id > afterId).map(msgView);
  },
  sendMessage(me, scope, text, reqId) {
    actor(me); assertChat(me, scope);
    text = String(text || '').trim();
    if (!text) fail('invalid'); if (text.length > 2000) fail('invalid', 'Слишком длинное сообщение');
    return withIdem(me, reqId, () => {
      const m = { id: id(), scope, user_id: me, text, at: now(), pinned: false };
      db.messages.push(m);
      recipients(scope).filter((r) => r !== me).forEach((r) => { if (!db.notifications.some((n) => n.user_id === r && n.type === 'message' && n.link === chatLink(scope) && !n.read)) notify(r, 'message', 'Новое сообщение в чате', chatLink(scope)); });
      return msgView(m);
    });
  },
  pinMessage(me, msgId, pinned) {
    actor(me); const m = db.messages.find((x) => x.id === msgId); if (!m || !m.scope.startsWith('shift:')) fail('not_found');
    const s = shiftOr404(Number(m.scope.split(':')[1]));
    if (!canManage(s, me, 'pin')) fail('forbidden');
    db.messages.filter((x) => x.scope === m.scope).forEach((x) => (x.pinned = false));
    m.pinned = !!pinned; return true;
  },
  dmInfo(me, appId) {
    actor(me); const a = db.applications.find((x) => x.id === appId); if (!a) fail('not_found'); assertChat(me, 'dm:' + appId);
    const s = shiftOr404(a.shift_id);
    return { application: a, shift: shiftView(s, me, null), worker: workerView(a.worker_id), can_manage: canManage(s, me, 'applications'), title: me === a.worker_id ? (db.contractors[s.contractor_id] || {}).name : (db.workers[a.worker_id] || {}).name };
  },
  // командные чаты (для разработки без сервера; на сервере — api_teamChats)
  teamChats(me, role) {
    actor(me);
    return db.shifts.filter((s) => s.status !== 'cancelled' && (role === 'contractor' ? s.contractor_id === me && db.members.some((m) => m.shift_id === s.id && m.role !== 'owner')
      : db.members.some((m) => m.shift_id === s.id && m.user_id === me && m.role !== 'owner')))
      .map((s) => { const last = [...db.messages].reverse().find((m) => m.scope === 'shift:' + s.id); return { ...shiftView(s, me, null), last: last ? msgView(last) : null, unread: db.notifications.some((n) => n.user_id === me && !n.read && n.type === 'message' && n.link === '#/team/' + s.id) }; })
      .sort((x, y) => (y.last ? y.last.at : 0) - (x.last ? x.last.at : 0));
  },
  myDialogs(me) {
    actor(me);
    const apps = db.applications.filter((a) => { const s = db.shifts.find((x) => x.id === a.shift_id); return a.worker_id === me || (s && s.contractor_id === me); });
    // диалог по отклику виден сразу (в ожидании / принят), даже до первого сообщения
    return apps.map((a) => { const last = [...db.messages].reverse().find((m) => m.scope === 'dm:' + a.id); return last || ['pending', 'accepted'].includes(a.status) ? { app_id: a.id, last: last ? msgView(last) : null, info: API.dmInfo(me, a.id) } : null; })
      .filter(Boolean).sort((x, y) => (y.last ? y.last.at : 0) - (x.last ? x.last.at : 0));
  },

  // ----- отзывы -----
  pendingReviews(me) {
    actor(me);
    const out = [];
    for (const s of db.shifts.filter((x) => x.status === 'completed')) {
      const mem = db.members.filter((m) => m.shift_id === s.id);
      if (!mem.some((m) => m.user_id === me)) continue;
      const targets = me === s.contractor_id ? mem.filter((m) => m.role !== 'owner').map((m) => m.user_id) : [s.contractor_id];
      targets.filter((t) => !db.reviews.some((r) => r.shift_id === s.id && r.from_user === me && r.to_user === t)).forEach((t) => out.push({ shift: shiftView(s, me, null), to_user: t, to_name: (db.workers[t] || db.contractors[t] || {}).name, to_role: t === s.contractor_id ? 'contractor' : 'worker', to_avatar: (db.workers[t] || db.contractors[t] || {}).avatar }));
    }
    return out;
  },
  submitReview(me, { shift_id, to_user, stars, criteria, text }) {
    actor(me); const s = shiftOr404(shift_id);
    if (s.status !== 'completed') fail('closed', 'Оценка доступна после завершения смены');
    const mem = db.members.filter((m) => m.shift_id === shift_id).map((m) => m.user_id);
    if (!mem.includes(me) || !mem.includes(to_user) || me === to_user) fail('forbidden');
    if (me !== s.contractor_id && to_user !== s.contractor_id) fail('forbidden', 'Исполнитель оценивает только подрядчика');
    if (!(stars >= 1 && stars <= 5)) fail('invalid', 'Поставьте оценку');
    if (db.reviews.some((r) => r.shift_id === shift_id && r.from_user === me && r.to_user === to_user)) return { duplicate: true };
    db.reviews.push({ id: id(), shift_id, from_user: me, to_user, stars: Math.round(stars), criteria: criteria || {}, text: String(text || '').slice(0, 1000), at: now() });
    notify(to_user, 'review', 'Вам поставили оценку', to_user === s.contractor_id ? '#/c/profile' : '#/w/profile');
    return { ok: true };
  },

  // ----- уведомления, жалобы, аналитика -----
  notifications(me, role) { actor(me); return db.notifications.filter((n) => n.user_id === me && forRole(n, role)).sort((a, b) => b.at - a.at).slice(0, 100).map((n) => ({ ...n, role: nrole(n) })); },
  markRead(me, link, role) { db.notifications.filter((n) => n.user_id === me && (!link || n.link === link) && forRole(n, role)).forEach((n) => (n.read = true)); return true; },
  report(me, { target_type, target_id, reason }) {
    actor(me);
    if (!['worker', 'contractor', 'shift', 'message'].includes(target_type)) fail('invalid');
    if (String(reason || '').trim().length < 3) fail('invalid', 'Опишите причину');
    db.reports.push({ id: id(), reporter: me, target_type, target_id, reason: String(reason).slice(0, 1000), status: 'new', at: now() });
    return true;
  },
  track(me, event, props) { db.events.push({ id: id(), user_id: me, event, props: props || {}, at: now(), v: CONFIG.APP_VERSION }); if (db.events.length > 5000) db.events.splice(0, 1000); return true; },
  logError(me, err) { db.events.push({ id: id(), user_id: me, event: 'error', props: err, at: now(), v: CONFIG.APP_VERSION }); return true; },

  // ----- админка -----
  adminStats(me) {
    admin(me);
    const day = now() - 864e5;
    return { users: db.users.length, workers: Object.keys(db.workers).length, contractors: Object.keys(db.contractors).length, shifts: db.shifts.length, open_shifts: db.shifts.filter((s) => s.status === 'open' && !s.hidden).length,
      full_shifts: db.shifts.filter((s) => s.status === 'full').length,
      applications: db.applications.length, pending_applications: db.applications.filter((a) => a.status === 'pending').length, accepted: db.applications.filter((a) => ['accepted', 'completed'].includes(a.status)).length, completed_shifts: db.shifts.filter((s) => s.status === 'completed').length,
      reports_new: db.reports.filter((r) => r.status === 'new').length, active_24h: new Set(db.events.filter((e) => e.at > day).map((e) => e.user_id)).size, errors_24h: db.events.filter((e) => e.event === 'error' && e.at > day).length,
      new_1d: db.users.filter((u) => u.created_at > day).length, new_7d: db.users.filter((u) => u.created_at > now() - 7 * 864e5).length, shifts_1d: db.shifts.filter((s) => s.created_at > day).length, messages_1d: (db.messages || []).filter((m) => m.at > day).length };
  },
  // вкладка «Бот»: в локальном режиме Telegram нет, поэтому сообщения сразу считаются доставленными
  adminBotStats(me) {
    admin(me);
    const day = 864e5, t = now(), aud = (a) => broadcastTargets(a).length, msk = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date(ms));
    const sent = (from, to = Infinity) => db.notifications.filter((n) => n.at > from && n.at <= to).length;
    const active = (from) => new Set(db.events.filter((e) => e.at > from).map((e) => e.user_id)).size;
    const days = Array.from({ length: 7 }, (_, i) => msk(t - i * day)).map((d) => ({ date: d, new: db.users.filter((u) => msk(u.created_at || 0) === d).length, active: new Set(db.events.filter((e) => msk(e.at) === d).map((e) => e.user_id)).size, sent: db.notifications.filter((n) => msk(n.at) === d).length }));
    return { audience: { workers: aud('workers'), contractors: aud('contractors'), all: aud('all') }, new_1d: db.users.filter((u) => u.created_at > t - day).length, new_7d: db.users.filter((u) => u.created_at > t - 7 * day).length,
      active_1d: active(t - day), active_7d: active(t - 7 * day), sent_1d: sent(t - day), sent_7d: sent(t - 7 * day), unreachable_7d: 0, queue: 0, days };
  },
  adminBroadcast(me, p = {}) {
    admin(me);
    const aud = p.audience, text = String(p.text || '').trim();
    if (!['workers', 'contractors', 'all'].includes(aud)) fail('invalid', 'Выберите, кому отправить');
    if (text.length < 2) fail('invalid', 'Напишите текст рассылки');
    if (text.length > 1000) fail('invalid', 'Текст длиннее 1000 знаков');
    const link = { workers: '#/w/search', contractors: '#/c/home' }[aud] || null;
    if (p.test) { notify(me, 'announcement', text, link); return { test: true, recipients: 1 }; }
    db.broadcasts = db.broadcasts || [];
    if (db.broadcasts.some((b) => b.at > now() - 120e3 && !b.cancelled)) fail('conflict', 'Рассылка только что отправлена. Следующую можно через пару минут');
    const b = { id: id(), author: me, audience: aud, text, link, at: now(), cancelled: false }, to = broadcastTargets(aud);
    db.broadcasts.push(b); to.forEach((u) => db.notifications.push({ id: id(), user_id: u, type: 'announcement', text, link, read: false, at: now(), broadcast_id: b.id }));
    b.recipients = to.length; audit(me, 'admin.broadcast', { id: b.id, audience: aud, recipients: to.length });
    return { id: b.id, recipients: to.length };
  },
  adminBroadcasts(me) {
    admin(me);
    return (db.broadcasts || []).slice().reverse().map((b) => { const l = db.notifications.filter((n) => n.broadcast_id === b.id); return { id: b.id, at: b.at, audience: b.audience, text: b.text, recipients: b.recipients, author: (db.contractors[b.author] || db.workers[b.author] || {}).name || 'Админ', cancelled: b.cancelled, cancelled_count: 0, queued: 0, delivered: l.length, unreachable: 0, skipped: 0, unknown: 0, read: l.filter((n) => n.read).length }; });
  },
  adminCancelBroadcast(me, bid) { admin(me); const b = (db.broadcasts || []).find((x) => x.id === bid); if (!b) fail('not_found', 'Рассылка не найдена'); b.cancelled = true; return { stopped: 0 }; },
  adminUsers(me) { admin(me); return db.users.map((u) => { const w = db.workers[u.id], c = db.contractors[u.id], seen = db.events.filter((e) => e.user_id === u.id).map((e) => e.at); return { ...u, name: (w || c || {}).name || u.first_name, verified: !!c?.verified, city: (w || c || {}).city, company: c?.company, age: w?.age, apps: db.applications.filter((a) => a.worker_id === u.id).length, shifts_owned: db.shifts.filter((s) => s.contractor_id === u.id).length, last_seen: seen.length ? Math.max(...seen) : null }; }).reverse(); },
  adminBlock(me, userId, blocked) { admin(me); const u = db.users.find((x) => x.id === userId); if (!u) fail('not_found'); if (u.is_admin) fail('forbidden'); u.blocked = !!blocked; audit(me, 'user.block', { userId, blocked }); return u; },
  adminVerify(me, cid, v) { admin(me); if (!db.contractors[cid]) fail('not_found'); db.contractors[cid].verified = !!v; audit(me, 'contractor.verify', { cid, v }); return true; },
  adminShifts(me) { admin(me); return db.shifts.map((s) => ({ ...shiftView(s, null, null), application_count: db.applications.filter((a) => a.shift_id === s.id).length, pending_count: db.applications.filter((a) => a.shift_id === s.id && a.status === 'pending').length, accepted_apps: db.applications.filter((a) => a.shift_id === s.id && ['accepted', 'completed'].includes(a.status)).length, rejected_count: db.applications.filter((a) => a.shift_id === s.id && a.status === 'rejected').length, skip_count: db.skips.filter((k) => k.shift_id === s.id).length })).reverse(); },
  adminHideShift(me, sid, hidden) { admin(me); const s = shiftOr404(sid); s.hidden = !!hidden; audit(me, 'shift.hide', { sid, hidden }); return true; },
  adminReports(me) { admin(me); return db.reports.map((r) => ({ ...r, reporter_name: (db.workers[r.reporter] || db.contractors[r.reporter] || {}).name })).reverse(); },
  adminResolveReport(me, rid, status) { admin(me); const r = db.reports.find((x) => x.id === rid); if (!r) fail('not_found'); r.status = status; audit(me, 'report.' + status, { rid }); return r; },
  adminCategories(me) { admin(me); return db.categories; },
  adminSaveCategory(me, { id: cid, name, active }) {
    admin(me); name = String(name || '').trim(); if (!name) fail('invalid');
    if (cid) { const c = db.categories.find((x) => x.id === cid); if (!c) fail('not_found'); c.name = name; c.active = active !== false; }
    else db.categories.push({ id: id(), name, active: true });
    return true;
  },
  adminAudit(me) { admin(me); return [...db.audit].reverse().slice(0, 100); },
};

function gameOf(me) { db.game = db.game || {}; return db.game[me] || (db.game[me] = { coins: 0, xp: 0, truck: 'van', paint: 'green', trucks: ['van'], paints: ['green'], upgrades: {}, stars: {}, best_endless: 0, total_distance: 0, total_runs: 0, streak: 0, last_bonus: null, milestones: [], days: {} }); }
function gameDay(g) { const t = todayISO(); return g.days[t] || (g.days[t] = { progress: {}, claimed: [], earned: 0 }); }
const gameNext = (g) => DAILY_BONUS[Math.min(g.last_bonus === addDays(todayISO(), -1) ? g.streak : 0, 6)];
const gameProgress = (g, type) => ({ total_distance: g.total_distance, total_stars: Object.values(g.stars).reduce((s, n) => s + n, 0), trucks: g.trucks.length, level: levelOfXp(g.xp), best_endless: g.best_endless }[type] || 0);
function gameView(me) {
  const g = gameOf(me), d = gameDay(g), pick = (grp) => { const l = QUESTS.filter((q) => q.group === grp); return l[new Date().getDate() % l.length]; };
  return { coins: g.coins, xp: g.xp, level: levelOfXp(g.xp), truck: g.truck, paint: g.paint, trucks: g.trucks, paints: g.paints, upgrades: g.upgrades, stars: g.stars, best_endless: g.best_endless, total_distance: g.total_distance, total_runs: g.total_runs, earned_today: d.earned,
    bonus: { available: g.last_bonus !== todayISO(), streak: g.streak, next: gameNext(g) },
    quests: ['distance', 'collect', 'skill'].map(pick).map((q) => ({ id: q.id, progress: Math.min(d.progress[q.type] || 0, q.target), claimed: d.claimed.includes(q.id) })),
    milestones: MILESTONES.map((m) => ({ id: m.id, progress: Math.min(gameProgress(g, m.type), m.target), claimed: g.milestones.includes(m.id) })) };
}
function admin(me) { const u = actor(me); if (!u.is_admin) fail('forbidden', 'Нет доступа'); }
function assertChat(me, scope) {
  if (scope.startsWith('shift:')) { if (!db.members.some((m) => m.shift_id === Number(scope.slice(6)) && m.user_id === me)) fail('forbidden', 'Вы не в команде смены'); return; }
  if (scope.startsWith('dm:')) {
    const a = db.applications.find((x) => x.id === Number(scope.slice(3))); if (!a) fail('not_found');
    const s = db.shifts.find((x) => x.id === a.shift_id);
    if (me !== a.worker_id && me !== s.contractor_id) fail('forbidden'); return;
  }
  fail('invalid');
}
function recipients(scope) {
  if (scope.startsWith('shift:')) return db.members.filter((m) => m.shift_id === Number(scope.slice(6))).map((m) => m.user_id);
  const a = db.applications.find((x) => x.id === Number(scope.slice(3))); const s = db.shifts.find((x) => x.id === a.shift_id); return [a.worker_id, s.contractor_id];
}
function chatLink(scope) { return scope.startsWith('shift:') ? '#/team/' + scope.slice(6) : '#/chat/' + scope.slice(3); }
function msgView(m) {
  let role = 'worker', name = (db.workers[m.user_id] || {}).name;
  if (m.scope.startsWith('shift:')) {
    const mem = db.members.find((x) => x.shift_id === Number(m.scope.slice(6)) && x.user_id === m.user_id);
    role = mem ? mem.role : 'worker';
  } else { const a = db.applications.find((x) => x.id === Number(m.scope.slice(3))); const s = db.shifts.find((x) => x.id === a.shift_id); role = m.user_id === s.contractor_id ? 'owner' : 'worker'; }
  if (role === 'owner') name = (db.contractors[m.user_id] || {}).name;
  return { ...m, name: name || 'Пользователь', role };
}

// Вызов API. me — id текущего пользователя (в проде определяется сервером по JWT).
export async function localCall(fn, me, args) {
  reload();
  if (!API[fn]) fail('not_found', 'Неизвестный метод ' + fn);
  const r = fn === 'login' ? API.login(...args) : API[fn](me, ...args);
  save();
  return JSON.parse(JSON.stringify(r ?? null));
}
export const localReset = () => localStorage.removeItem(KEY);
export const localVersion = () => localStorage.getItem(KEY) || '';
export const localUsers = () => { reload(); return db.users.map((u) => ({ tg_id: u.tg_id, name: (db.workers[u.id] || db.contractors[u.id] || {}).name || u.first_name, is_admin: u.is_admin })); };
