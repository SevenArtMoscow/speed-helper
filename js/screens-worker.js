// Экраны исполнителя
import { api, track, MODE, devUsers, setDevUser, tg } from './api.js';
import { CONFIG } from './config.js';
import { localReset } from './local-backend.js';
import { S, go, toast, errMsg, sheet, confirmBox, avatar, stars, pageHead, emptyState, verifiedTag, statusTag, setRole, refreshMe, heroCard, infoRows, pill, sect, ring, ICON, reviewsBlock, bindReviews, proCard, proBadge, haptic, tick, prefs, toggle } from './ui.js';
import { createMap, placemark, shiftsLayer, routeLink } from './maps.js';
import { esc, dateLabel, money, plural, phone10, fmtPhone, timeRange, payLabel, payNote, debounce, shiftText, payoutLabel, payoutDetail } from './util.js';
import { reportSheet, shiftName, openLegal, openSupport, startPhoneCheck, LEGAL_TITLE, extraDataSheet } from './screens-common.js';
import { gameBanner } from './screens-game.js';

const FKEY = 'sh_filters_v1';
const defFilters = () => ({ date: 'any', min_pay: 0, geo: 'any', categories: [] });
// старые сохранённые фильтры (радиус, «рядом», «на карте») приводим к новым: работаем только по Москве и области
const loadF = () => { try { const f = { ...defFilters(), ...JSON.parse(localStorage.getItem(FKEY)) }; delete f.radius_km; delete f.lat; delete f.lng; if (!['msk', 'mo', 'any'].includes(f.geo)) f.geo = 'any'; return f; } catch { return defFilters(); } };
const saveF = (f) => localStorage.setItem(FKEY, JSON.stringify(f));
const needProfile = () => !S.user.roles.includes('worker');

// Карточка смены (ТЗ от 05.11.2026): описание вместо названия, подрядчик и рейтинг, сумма, срок выплаты, дата и время, адрес, места.
// В карточке длинное описание обрезается многоточием; full — страница «Подробнее»: полный текст, срок выплаты с датой и требования
export const shiftCardBody = (s, full = false) => `<h1 class="sh-t${full ? ' full' : ''}">${esc(shiftText(s))}</h1>
  <div class="row gap wrap sm"><span>${esc(s.contractor?.company || s.contractor?.name || '')}</span>${verifiedTag(s.contractor?.verified, 'Проверенный подрядчик')}<span>${stars(s.contractor?.rating, s.contractor?.reviews)}</span>${s.boosted ? '<span class="tag o">В топе</span>' : ''}${s.contractor?.pro ? proBadge() : ''}</div>
  <div class="payrow"><span class="pay">${esc(payLabel(s))}</span><span class="mut sm">${esc(s.pay_type === 'hour' ? payNote(s) : 'за смену')}</span></div>
  <div class="sm payout">${esc(full ? payoutDetail(s) : payoutLabel(s))}</div>
  <div class="lns"><div class="ln">${ICON.cal}<span>${esc(dateLabel(s.date))} · ${esc(timeRange(s))}</span></div><div class="ln">${ICON.pin}<span>${esc(s.address)}</span></div><div class="ln">${ICON.users}<span>Нужно ${s.people} ${plural(s.people, 'человек', 'человека', 'человек')} · осталось мест: ${Math.max(0, s.people - s.accepted_count)}</span></div></div>
  ${full && (s.requirements || []).length ? `<div class="mut sm" style="margin:12px 0 6px">Требования</div><div class="row wrap gap">${s.requirements.map((r) => `<span class="tag">${esc(r)}</span>`).join('')}</div>` : ''}`;

// До отправки отклика исполнитель видит, что именно получит подрядчик (п. 3.1 соглашения, п. 5.2 политики)
const applyNote = () => {
  const w = S.user.worker || {};
  const extra = [w.avatar && 'фото', w.about && '«О себе»', w.experience && 'опыт', (w.skills || []).length && 'навыки', (w.license || []).length && 'категории прав', w.selfemployed && 'статус самозанятого', (w.night || w.tools) && 'рабочие предпочтения'].filter(Boolean);
  return `<p class="mut sm applynote">При отклике подрядчик этой смены увидит: имя, город, возраст, рейтинг и отзывы${extra.length ? ', ' + extra.join(', ') : ''}. Телефон, Telegram ID, @username, домашний адрес и посторонняя переписка в анкету не входят.</p>`;
};

// ---------- поиск: свайпы / список / карта ----------
async function search(ctx) {
  if (needProfile()) return go('#/w/onboard');
  const F = loadF();
  let mode = sessionStorage.getItem('sh_mode') || 'swipe';
  if (!['swipe', 'search', 'map'].includes(mode)) mode = 'swipe';   // раньше был режим «Список»
  let cq = '', cseq = 0;   // поиск подрядчиков: текст и номер запроса (чтобы медленный ответ не затёр свежий)
  let queue = [], next = 0, total = 0, hist = null, loading = false, busy = false, map = null;

  const fetchMore = async (reset) => {
    if (loading) return; loading = true;
    try {
      if (reset) { queue = []; next = 0; }
      if (next === null) return;
      const r = await api.feed({ ...F, offset: next, limit: mode === 'map' ? 200 : 20 });
      const have = new Set(queue.map((x) => x.id)); queue.push(...r.items.filter((x) => !have.has(x.id))); next = r.next; total = r.total;
    } finally { loading = false; }
  };
  const summary = () => {
    const d = { any: 'Все даты', today: 'Сегодня', tomorrow: 'Завтра', weekend: 'Выходные' }[F.date];
    return `${d} · ${{ msk: 'Москва', mo: 'Московская область', any: 'Москва и область' }[F.geo]} · от ${money(F.min_pay)}`;
  };
  const frame = () => `<div class="row sp" style="margin:2px 0 6px"><div class="tabsx" style="margin:0">${[['swipe', 'Карточки'], ['search', 'Поиск'], ['map', 'Карта']].map(([k, t]) => `<span class="chip ${mode === k ? 'on' : ''}" data-act="mode" data-m="${k}">${t}</span>`).join('')}</div><button class="btn sm" data-act="filters" id="flt">⚙ Фильтры</button></div><div class="row sp" id="sumrow" style="margin-bottom:4px"><span class="mut sm">${summary()}</span><a class="g sm" href="#" data-act="skippedList" id="skn" hidden>↺ Пропущенные</a></div><div id="body"></div>`;
  // ссылка на пропущенные смены (с количеством) — видна, если есть что вернуть
  let skipCount = 0;
  const showSkips = (n) => { skipCount = Math.max(0, n); const a = document.getElementById('skn'); if (a) { a.hidden = !skipCount; a.textContent = `↺ Пропущенные · ${skipCount}`; } };
  const loadSkips = () => api.mySkips().then((l) => showSkips(l.length)).catch(() => {});

  const empty = () => `<div class="empty"><h2>Пока новых смен нет.</h2><p>Попробуйте расширить поиск.</p>
    <div class="row wrap gap" style="justify-content:center"><button class="btn pri" data-act="similar">Показать похожие смены</button><button class="btn" data-act="filters">Изменить фильтры</button><button class="btn" data-act="refresh">Обновить поиск</button>${skipCount ? `<button class="btn" data-act="skippedList">↺ Пропущенные · ${skipCount}</button>` : ''}${hist ? '<button class="btn" data-act="undo">↺ Вернуть последнюю</button>' : ''}</div></div>`;

  const draw = () => {
    const body = document.getElementById('body'); if (!body) return;
    if (map) { map.remove(); map = null; }
    const fl = document.getElementById('flt'), sr = document.getElementById('sumrow'); if (fl) fl.hidden = mode === 'search'; if (sr) sr.hidden = mode === 'search';
    if (mode === 'search') return drawContractors(body);
    if (mode === 'swipe') return drawDeck(body);
    if (!queue.length) { body.innerHTML = empty(); return; }
    if (mode === 'list') { body.innerHTML = queue.map((s) => `<div class="card click" data-act="open" data-id="${s.id}">${shiftCardBody(s)}</div>`).join('') + (next !== null ? '<button class="btn block" data-act="more">Показать ещё</button>' : ''); return; }
    body.innerHTML = '<div id="map" style="height:62vh;border-radius:18px;overflow:hidden"></div>';
    drawMap(document.getElementById('map')).catch((e) => { const el = document.getElementById('map'); if (el) el.outerHTML = `<p class="mut">${esc(e.message)}</p>`; });
  };

  // поиск подрядчиков: по имени или компании; без текста — самые опытные
  function drawContractors(body) {
    body.innerHTML = `<input class="i" id="cq" type="search" placeholder="Имя подрядчика или компания" autocomplete="off" enterkeyhint="search" value="${esc(cq)}" aria-label="Поиск подрядчика"><div id="cres" style="margin-top:10px"></div>`;
    const res = document.getElementById('cres'), inp = document.getElementById('cq');
    const row = (c) => `<div class="card click row" data-act="openC" data-id="${c.id}">${avatar(c.avatar, c.company || c.name)}<div class="grow"><b>${esc(c.company || c.name)}</b> ${verifiedTag(c.verified, 'Проверен')}${c.company ? `<div class="mut sm">${esc(c.name)}</div>` : ''}<div class="sm">${stars(c.rating, c.reviews)} · ${c.shifts_done} ${plural(c.shifts_done, 'смена', 'смены', 'смен')}</div></div>›</div>`;
    const run = async () => {
      const my = ++cseq, q = inp.value.trim(); cq = inp.value;
      if (q.length === 1) { res.innerHTML = '<p class="mut sm">Введите хотя бы два символа</p>'; return; }
      res.innerHTML = '<div class="skel"></div><div class="skel"></div>';
      try {
        const list = await api.searchContractors(q); if (my !== cseq) return;
        res.innerHTML = list.length ? `<div class="mut sm" style="margin:0 0 6px">${q ? 'Найдено' : 'Самые опытные подрядчики'} · ${list.length}</div>${list.map(row).join('')}` : emptyState('Никого не нашли', 'Проверьте написание или введите часть названия.');
      } catch (e) { if (my === cseq) res.innerHTML = `<p class="mut">${esc(errMsg(e))}</p>`; }
    };
    inp.addEventListener('input', debounce(run, 350));
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
    run();
  }

  async function drawMap(el) {
    const m = await createMap(el, { center: [CONFIG.DEFAULT_CITY.lat, CONFIG.DEFAULT_CITY.lng], zoom: F.geo === 'msk' ? 9.6 : F.geo === 'mo' ? 8.2 : 8.8 });
    if (!m) return; if (map) map.remove(); map = m;
    shiftsLayer(map, queue, (id) => {
      const s = queue.find((x) => x.id === id); if (!s) return;
      const sh = sheet(`<div class="row sp"><span class="pay g" style="font-size:24px;font-weight:900">${esc(payLabel(s))}</span><span class="mut sm">${s.region === 'mo' ? 'Московская обл.' : 'Москва'}</span></div><h3 class="clamp2">${esc(shiftText(s))}</h3><p class="mut sm">${esc(payoutLabel(s))}<br>${esc(dateLabel(s.date))} · ${esc(timeRange(s))}<br>${esc(s.address)}</p><button class="btn pri block" data-o>Открыть</button>`);
      sh.el.querySelector('[data-o]').onclick = () => { sh.close(); go('#/w/shift/' + s.id); };
    });
  }

  function drawDeck(body) {
    if (!queue.length) { body.innerHTML = empty(); return; }
    body.innerHTML = `<div class="deck" id="deck"></div><div class="actions"><div class="rbw"><button class="rb undo" data-act="undo" ${hist ? '' : 'disabled'} aria-label="Вернуть">${ICON.undo}</button><span>Вернуть</span></div><div class="rbw"><button class="rb no" data-act="skip" aria-label="Пропустить">${ICON.close}</button><span>Пропуск</span></div><div class="rbw"><button class="rb save" data-act="save" aria-label="В избранное">${ICON.fav}</button><span>В избранное</span></div><div class="rbw"><button class="rb ok" data-act="like" aria-label="Откликнуться">${ICON.check}</button><span>Отклик</span></div></div><p class="mut sm" style="text-align:center;margin:0">Свайп вправо — отклик · влево — пропуск</p>${applyNote()}`;
    const deck = document.getElementById('deck');
    [queue[1], queue[0]].forEach((s, i) => { if (!s) return; const c = document.createElement('div'); c.className = 'sc' + (i === 0 ? ' behind' : ''); c.dataset.id = s.id; c.innerHTML = `<span class="stamp ok">ОТКЛИК</span><span class="stamp no">ПРОПУСК</span><div class="body">${shiftCardBody(s)}</div><button class="btn ghost sm" data-act="open" data-id="${s.id}" style="margin-top:8px">Подробнее</button>`; deck.appendChild(c); });
    bindDrag(deck.lastElementChild);
  }

  function bindDrag(card) {
    if (!card) return;
    let sx = 0, sy = 0, dx = 0, drag = false, moved = false, crossed = false;
    const ok = card.querySelector('.stamp.ok'), no = card.querySelector('.stamp.no');
    card.onpointerdown = (e) => { if (e.target.closest('button')) return; drag = true; moved = false; sx = e.clientX; sy = e.clientY; card.setPointerCapture(e.pointerId); card.style.transition = 'none'; };
    card.onpointermove = (e) => {
      if (!drag) return; dx = e.clientX - sx; if (Math.abs(dx) > 6) moved = true;
      card.style.transform = `translateX(${dx}px) rotate(${dx / 18}deg)`; card.style.setProperty('--dx', dx);
      if (!crossed && Math.abs(dx) > 100) { crossed = true; haptic('select'); } else if (crossed && Math.abs(dx) <= 100) crossed = false;
      ok.style.opacity = Math.max(0, Math.min(1, dx / 90)); no.style.opacity = Math.max(0, Math.min(1, -dx / 90));
    };
    const end = () => {
      if (!drag) return; drag = false;
      if (Math.abs(dx) > 100) return decide(dx > 0 ? 'like' : 'skip');
      card.style.transition = 'transform .25s'; card.style.transform = ''; ok.style.opacity = no.style.opacity = 0; dx = 0;
    };
    card.onpointerup = end; card.onpointercancel = end;
  }

  // Кнопки и свайпы запускают одну и ту же логику
  async function decide(kind) {
    if (busy || !queue.length) return; busy = true; haptic(kind === 'like' ? 'medium' : 'light'); tick(kind === 'like' ? 'ok' : kind === 'skip' ? 'no' : 'tap');
    const s = queue[0]; const card = document.querySelector('#deck .sc:last-child');
    if (card) { card.style.transition = 'transform .28s ease-out,opacity .28s'; card.style.transform = kind === 'save' ? 'translateY(-60vh) scale(.5)' : `translateX(${kind === 'like' ? 130 : -130}vw) rotate(${kind === 'like' ? 24 : -24}deg)`; card.style.opacity = 0; }
    queue.shift();
    try {
      if (kind === 'like') { const r = await api.apply(s.id); hist = { kind, s, dup: !!r.duplicate }; toast(r.duplicate ? 'Вы уже откликались' : 'Отклик отправлен — чат с подрядчиком уже в «Чатах»', 'ok'); track('swipe_right', { id: s.id }); track('application_sent', { id: s.id }); }
      else if (kind === 'save') { await api.toggleShiftFav(s.id); hist = { kind, s }; toast('Смена добавлена в «Избранное»', 'ok'); track('shift_saved', { id: s.id }); }
      else { await api.skip(s.id); hist = { kind, s }; showSkips(skipCount + 1); track('swipe_left', { id: s.id }); }
    } catch (e) {
      queue.unshift(s); toast(errMsg(e), 'err');
      if (e.code === 'closed') queue.shift();
    }
    setTimeout(() => { busy = false; if (queue.length < 5 && next !== null) fetchMore().then(draw); draw(); }, 240);
  }

  ctx.render(frame());
  document.getElementById('body').innerHTML = '<div class="skel" style="height:50vh"></div>';
  if (mode !== 'search') await fetchMore(true); draw(); loadSkips().then(() => !queue.length && mode !== 'search' && draw());

  ctx.acts.like = () => decide('like'); ctx.acts.skip = () => decide('skip'); ctx.acts.save = () => decide('save');
  ctx.acts.undo = async () => {
    if (!hist || busy) return;
    try {
      if (hist.kind === 'like') { if (!(await api.undoApply(hist.s.id))) { hist = null; draw(); return toast('Отклик уже обработан — вернуть нельзя', 'err'); } }
      else if (hist.kind === 'save') await api.toggleShiftFav(hist.s.id);
      else { await api.unskip(hist.s.id); showSkips(skipCount - 1); }
      queue.unshift(hist.s); hist = null; draw();
    } catch (e) { toast(errMsg(e), 'err'); }
  };
  ctx.acts.open = (el) => go('#/w/shift/' + el.dataset.id);
  ctx.acts.more = async () => { await fetchMore(); draw(); };
  ctx.acts.refresh = async () => { hist = null; await fetchMore(true); draw(); if (!queue.length) toast('Новых смен пока нет'); };
  ctx.acts.skippedList = () => go('#/w/skipped');
  ctx.acts.similar = async () => {
    const base = hist && hist.s; if (!base) { F.geo = 'any'; F.date = 'any'; F.min_pay = 0; F.categories = []; saveF(F); toast('Расширили поиск'); await fetchMore(true); return draw(); }
    const r = await api.feed({ ...F, date: 'any', min_pay: 0, geo: 'any', similar_to: base.id, include_skipped: true }); queue = r.items; next = r.next; draw();
    if (!queue.length) toast('Похожих смен нет');
  };
  ctx.acts.mode = async (el) => { mode = el.dataset.m; sessionStorage.setItem('sh_mode', mode); document.querySelectorAll('[data-act=mode]').forEach((c) => c.classList.toggle('on', c.dataset.m === mode)); if (mode !== 'search') await fetchMore(true); draw(); };
  ctx.acts.openC = (el) => go('#/w/contractor/' + el.dataset.id);
  ctx.acts.filters = () => filtersSheet(F, async () => { saveF(F); ctx.render(''); search(ctx); });
  ctx.poll = async () => { if (!busy && mode !== 'map' && mode !== 'search' && queue.length < 3 && next === null) { const before = queue.length; await fetchMore(true); if (queue.length !== before && !document.querySelector('.sheet')) draw(); } };
  ctx.cleanup = () => { if (map) map.remove(); map = null; };
}

function filtersSheet(F, apply) {
  const s = sheet(`<h3>Фильтры</h3>
    <label class="f">Когда</label><div class="row wrap gap" id="fd">${[['today', 'Сегодня'], ['tomorrow', 'Завтра'], ['weekend', 'Выходные'], ['any', 'Любая']].map(([k, t]) => `<span class="chip ${F.date === k ? 'on' : ''}" data-d="${k}">${t}</span>`).join('')}</div>
    <label class="f">Минимальная оплата: <b id="pv">от ${money(F.min_pay)}</b></label><input type="range" id="pr" min="0" max="15000" step="50" value="${F.min_pay}"><div class="row gap"><input class="i" id="pn" type="number" inputmode="numeric" value="${F.min_pay}" placeholder="Своя сумма"><span class="mut sm" style="white-space:nowrap">до 15 000 ₽+</span></div><p class="hint">Для почасовой оплаты считаем сумму за всю смену (если «до выполнения» — за 8 часов)</p>
    <label class="f">Где</label><div class="row wrap gap" id="fg">${[['msk', 'Москва'], ['mo', 'Московская область'], ['any', 'Любая']].map(([k, t]) => `<span class="chip ${F.geo === k ? 'on' : ''}" data-g="${k}">${t}</span>`).join('')}</div>
    <p class="hint">Работаем только в Москве и Московской области</p>
    <label class="f">Какую работу ищете?</label><div class="row wrap gap" id="fc">${S.cats.map((c) => `<span class="chip ${F.categories.includes(c.id) ? 'on' : ''}" data-c="${c.id}">${esc(c.name)}</span>`).join('')}</div>
    <div class="row gap" style="margin-top:18px"><button class="btn ghost grow" id="rs">Сбросить</button><button class="btn pri grow" id="ok">Применить</button></div>`);
  const q = (id) => s.el.querySelector('#' + id);
  q('pr').oninput = () => { F.min_pay = +q('pr').value; q('pn').value = F.min_pay; q('pv').textContent = `от ${money(F.min_pay)}`; };
  q('pn').oninput = () => { F.min_pay = Math.max(0, +q('pn').value || 0); q('pr').value = F.min_pay; q('pv').textContent = `от ${money(F.min_pay)}`; };
  s.el.onclick = async (e) => {
    const d = e.target.closest('[data-d]'), g = e.target.closest('[data-g]'), c = e.target.closest('[data-c]');
    if (d) { F.date = d.dataset.d; s.el.querySelectorAll('[data-d]').forEach((x) => x.classList.toggle('on', x === d)); }
    if (c) { const id = +c.dataset.c; F.categories = F.categories.includes(id) ? F.categories.filter((x) => x !== id) : [...F.categories, id]; c.classList.toggle('on'); }
    if (g) { F.geo = g.dataset.g; s.el.querySelectorAll('[data-g]').forEach((x) => x.classList.toggle('on', x === g)); }
    if (e.target.id === 'rs') { Object.assign(F, defFilters()); s.close(); apply(); }
    if (e.target.id === 'ok') { s.close(); apply(); }
  };
}

// ---------- пропущенные смены (свайп влево): поиск, вернуть в ленту, откликнуться ----------
async function skippedPage(ctx) {
  if (needProfile()) return go('#/w/onboard');
  let list = await api.mySkips(), q = '';
  const match = (s) => !q || [s.title, s.address, s.category_name, s.contractor?.company, s.contractor?.name, s.description].join(' ').toLowerCase().includes(q);
  const draw = () => {
    const l = list.filter(match);
    document.getElementById('skl').innerHTML = !list.length ? emptyState('Пропущенных смен нет', 'Здесь появятся смены, которые вы смахнули влево.', '<button class="btn pri" data-act="toSearch">К поиску смен</button>')
      : !l.length ? emptyState('Ничего не нашлось', 'Попробуйте другое слово.')
      : applyNote() + l.map((s) => `<div class="card" data-id="${s.id}"><div class="click" data-act="open" data-id="${s.id}">${shiftCardBody(s)}</div>
        <div class="row gap" style="margin-top:12px"><button class="btn sm grow" data-act="back2" data-id="${s.id}">↺ Вернуть в ленту</button><button class="btn pri sm grow" data-act="apply" data-id="${s.id}">Откликнуться</button></div></div>`).join('');
    const all = document.getElementById('skall'); if (all) all.hidden = list.length < 2;
  };
  ctx.render(`${pageHead('Пропущенные', '<button class="btn sm" data-act="all" id="skall" hidden>Вернуть все</button>')}
    <p class="mut sm" style="margin-top:0">Смены, которые вы смахнули влево. Верните их в ленту или откликнитесь сразу.</p>
    <input class="i" id="skq" type="search" placeholder="Поиск: описание, адрес, подрядчик" autocomplete="off"><div id="skl"></div>`);
  draw();
  document.getElementById('skq').oninput = (e) => { q = e.target.value.trim().toLowerCase(); draw(); };
  const drop = (id) => { list = list.filter((s) => s.id !== id); draw(); };
  ctx.acts.open = (el) => go('#/w/shift/' + el.dataset.id);
  ctx.acts.toSearch = () => go('#/w/search');
  ctx.acts.back2 = async (el) => { const id = Number(el.dataset.id); await api.unskip(id); drop(id); toast('Смена вернулась в ленту', 'ok'); };
  ctx.acts.apply = async (el) => {
    const id = Number(el.dataset.id);
    try { const r = await api.apply(id); drop(id); toast(r.duplicate ? 'Вы уже откликались' : 'Отклик отправлен', 'ok'); track('application_sent', { id, via: 'skipped' }); }
    catch (e) { if (e.code === 'closed') drop(id); throw e; }
  };
  ctx.acts.all = async () => {
    if (!(await confirmBox(`Вернуть в ленту все пропущенные смены (${list.length})?`, { ok: 'Вернуть все' }))) return;
    await api.unskipAll(); list = []; draw(); toast('Все смены вернулись в ленту', 'ok');
  };
}

// ---------- карточка смены ----------
async function shiftPage(ctx, id) {
  id = Number(id);
  const s = await api.getShift(id);
  const mine = s.contractor_id === S.user.id;
  const canApply = !mine && s.status === 'open' && !s.my_status && s.applications_open !== false;
  ctx.render(`${pageHead('Смена', `<span class="row">${canApply ? `<button class="bm ${s.saved ? 'on' : ''}" data-act="bm" aria-label="В избранное">${ICON.fav}</button>` : ''}<button class="iconbtn" data-act="rep" aria-label="Пожаловаться">⚑</button></span>`)}<div class="card">${shiftCardBody(s, true)}</div>
    <div class="card click row" data-act="contractor"><div>${avatar(s.contractor.avatar, s.contractor.name)}</div><div class="grow"><b>${esc(s.contractor.company || s.contractor.name)}</b><div class="sm">${stars(s.contractor.rating, s.contractor.reviews)} · ${s.contractor.shifts_done} ${plural(s.contractor.shifts_done, 'смена', 'смены', 'смен')}</div></div>›</div>
    ${s.lat != null ? `<div id="map" style="height:200px;border-radius:16px;overflow:hidden;margin:10px 0 4px"></div><a class="g sm" href="${routeLink(s.lat, s.lng)}" target="_blank" rel="noopener" data-act="route">🧭 Маршрут в Яндекс Картах</a>` : ''}
    ${s.my_status ? `<div class="card row sp"><span>Ваш отклик</span>${statusTag(s.my_status)}</div>${s.my_status === 'accepted' ? `<button class="btn pri block" data-act="team">Перейти в команду</button><div style="height:8px"></div>` : ''}<button class="btn block" data-act="dm">💬 Написать подрядчику</button>` : ''}
    ${canApply ? `${applyNote()}<button class="btn pri block" data-act="apply" style="padding:16px">Откликнуться</button><div style="height:8px"></div><button class="btn block ghost" data-act="ask">💬 Задать вопрос подрядчику</button>` : (!s.my_status && !mine ? `<p class="mut" style="text-align:center">${s.status === 'full' ? 'Все места заняты' : s.status === 'open' ? 'Время для отклика уже прошло' : 'Смена закрыта'}</p>` : '')}`);
  if (s.lat != null) {
    let m = null; ctx.cleanup = () => m && m.remove();
    createMap(document.getElementById('map'), { center: [s.lat, s.lng], zoom: 15, geolocate: false })
      .then((x) => { if (!x) return; m = x; m.scrollZoom.disable(); placemark(m, s.lat, s.lng); })
      .catch((e) => { const el = document.getElementById('map'); if (el) el.outerHTML = `<p class="mut sm">${esc(e.message)}</p>`; });
  }
  // в Telegram внешние ссылки открываем через openLink (иначе откроются внутри мини-приложения)
  ctx.acts.route = (el) => { if (tg) tg.openLink(el.href); else window.open(el.href, '_blank'); };
  ctx.acts.apply = async () => { const r = await api.apply(id); toast(r.duplicate ? 'Вы уже откликались' : 'Отклик отправлен — можно написать подрядчику', 'ok'); track('application_sent', { id }); shiftPage(ctx, id); };
  ctx.acts.dm = () => go('#/chat/' + s.my_application_id);
  // личный чат привязан к отклику: чтобы задать вопрос, откликаемся (отклик можно отозвать в «Моих сменах»)
  ctx.acts.ask = async () => {
    if (!(await confirmBox('Чтобы написать подрядчику, нужно откликнуться на смену', { ok: 'Откликнуться и написать', sub: 'Отклик можно отозвать в разделе «Мои смены».' }))) return;
    const r = await api.apply(id); track('application_sent', { id, via: 'ask' }); go('#/chat/' + r.id);
  };
  ctx.acts.contractor = () => go('#/w/contractor/' + s.contractor.id);
  ctx.acts.team = () => go('#/team/' + id);
  ctx.acts.rep = () => reportSheet('shift', id);
  ctx.acts.bm = async (el) => { const on = await api.toggleShiftFav(id); el.classList.toggle('on', on); toast(on ? 'Смена добавлена в «Избранное»' : 'Убрано из избранного', 'ok'); };
  track('shift_viewed', { id });
}

// ---------- мои смены ----------
async function mine(ctx) {
  let tab = sessionStorage.getItem('sh_mtab') || 'pending';
  const TABS = [['pending', 'В ожидании', ['pending']], ['accepted', 'Подтверждённые', ['accepted']], ['completed', 'Завершённые', ['completed']], ['off', 'Отменённые / отклонённые', ['rejected', 'cancelled']]];
  let data = [];
  const draw = () => {
    const cur = TABS.find((t) => t[0] === tab); const list = data.filter((a) => cur[2].includes(a.status));
    const html = `<h1>Мои смены</h1>${CONFIG.GAME_ENABLED ? gameBanner() : ''}<div class="tabsx">${TABS.map(([k, t, st]) => { const n = data.filter((a) => st.includes(a.status)).length; return `<span class="chip ${tab === k ? 'on' : ''}" data-act="tab" data-t="${k}">${t}${n ? ` · ${n}` : ''}</span>`; }).join('')}</div>` +
      (list.length ? list.map((a) => `<div class="card click" data-act="open" data-id="${a.shift.id}" data-st="${a.status}"><div class="row sp"><b>${esc(a.shift.title)}</b>${statusTag(a.status)}</div><div class="mut sm">${esc(dateLabel(a.shift.date))} · ${esc(timeRange(a.shift))} · ${esc(payLabel(a.shift))}</div><div class="sm">${esc(a.shift.contractor.company || a.shift.contractor.name)}</div>
        ${a.status === 'accepted' ? `<div class="row gap" style="margin-top:8px"><button class="btn pri sm grow" data-act="team" data-id="${a.shift.id}">Команда</button><button class="btn sm grow" data-act="dm" data-app="${a.id}">Написать</button><button class="btn danger sm" data-act="leave" data-app="${a.id}">Отказаться</button></div>` : ''}
        ${a.status === 'pending' ? `<div class="row gap" style="margin-top:8px"><button class="btn sm grow" data-act="dm" data-app="${a.id}">Написать</button><button class="btn danger sm" data-act="leave" data-app="${a.id}">Отозвать</button></div>` : ''}
        ${a.status === 'completed' ? `<button class="btn sm block" data-act="rate" data-id="${a.shift.id}" style="margin-top:8px">Оценить подрядчика</button>` : ''}</div>`).join('') : emptyState(tab === 'pending' ? 'Откликов в ожидании нет' : 'Здесь пока пусто'));
    if (ctx.main.dataset.h !== html) { ctx.main.innerHTML = html; ctx.main.dataset.h = html; }
  };
  const load = async () => { data = await api.myApplications(); draw(); };
  ctx.main.dataset.h = ''; await load(); ctx.poll = load;
  ctx.acts.tab = (el) => { tab = el.dataset.t; sessionStorage.setItem('sh_mtab', tab); draw(); };
  ctx.acts.open = (el, e) => { if (e.target.closest('button')) return; go('#/w/shift/' + el.dataset.id); };
  ctx.acts.team = (el) => go('#/team/' + el.dataset.id);
  ctx.acts.rate = (el) => go('#/review/' + el.dataset.id);
  ctx.acts.dm = (el) => go('#/chat/' + el.dataset.app);
  ctx.acts.leave = async (el) => {
    const pending = (el.closest('[data-st]') || {}).dataset?.st === 'pending';
    if (!(await confirmBox(pending ? 'Отозвать отклик?' : 'Отказаться от смены?', { ok: pending ? 'Отозвать' : 'Отказаться', danger: true, sub: pending ? '' : 'Подрядчик получит уведомление, место освободится для других.' }))) return;
    const r = await api.withdraw(Number(el.dataset.app));
    toast(r.archived || !pending ? (pending ? 'Отклик отозван, чат перемещён в архив' : 'Вы отказались от смены, чат перемещён в архив') : 'Отклик отозван', 'ok'); await load();
  };
}

// ---------- избранные подрядчики ----------
async function fav(ctx) {
  const [list, saved] = await Promise.all([api.favorites('contractor'), api.savedShifts()]);
  let tab = sessionStorage.getItem('sh_favtab') || (saved.length || !list.length ? 'shifts' : 'c'), items = saved.slice();
  const draw = () => {
    const head = `<h1>Избранное</h1><div class="tabsx"><span class="chip ${tab === 'shifts' ? 'on' : ''}" data-act="ftab" data-t="shifts">Смены${items.length ? ` · ${items.length}` : ''}</span><span class="chip ${tab === 'c' ? 'on' : ''}" data-act="ftab" data-t="c">Подрядчики${list.length ? ` · ${list.length}` : ''}</span></div>`;
    const shiftsHtml = items.length ? '<p class="mut sm">Смены, которые вы добавили в избранное</p>' + applyNote() + items.map((s) => `<div class="card" data-id="${s.id}"><div class="click" data-act="open" data-id="${s.id}">${shiftCardBody(s)}</div><div class="row gap" style="margin-top:12px"><button class="btn sm grow" data-act="unsave" data-id="${s.id}">Убрать</button><button class="btn pri sm grow" data-act="apply" data-id="${s.id}">Откликнуться</button></div></div>`).join('')
      : emptyState('Избранных смен нет', 'Нажмите «В избранное» на карточке смены, чтобы вернуться к ней позже.', '<button class="btn pri" data-act="toSearch">К поиску смен</button>');
    const cHtml = list.length ? '<p class="mut sm">Подрядчики, которых вы сохранили</p>' + list.map((c) => `<div class="card"><div class="row">${avatar(c.avatar, c.name)}<div class="grow"><b>${esc(c.company || c.name)}</b>${verifiedTag(c.verified, 'Проверенный')}<div class="sm">${stars(c.rating, c.reviews)}</div></div></div>${c.about ? `<p class="mut sm">${esc(c.about)}</p>` : ''}
      ${c.open_shifts ? '' : '<p class="mut sm">У этого подрядчика сейчас нет актуальных смен.</p>'}<button class="btn block sm" data-act="c" data-id="${c.id}">Посмотреть объявления</button></div>`).join('') : emptyState('Пока пусто', 'Добавляйте подрядчиков в избранное на странице подрядчика.');
    ctx.main.innerHTML = head + (tab === 'shifts' ? shiftsHtml : cHtml);
  };
  draw();
  const drop = (id) => { items = items.filter((x) => x.id !== id); draw(); };
  ctx.acts.ftab = (el) => { tab = el.dataset.t; sessionStorage.setItem('sh_favtab', tab); draw(); };
  ctx.acts.c = (el) => go('#/w/contractor/' + el.dataset.id);
  ctx.acts.open = (el) => go('#/w/shift/' + el.dataset.id);
  ctx.acts.toSearch = () => go('#/w/search');
  ctx.acts.unsave = async (el) => { const id = Number(el.dataset.id); await api.toggleShiftFav(id); drop(id); toast('Убрано из избранного', 'ok'); };
  ctx.acts.apply = async (el) => {
    const id = Number(el.dataset.id);
    try { const r = await api.apply(id); drop(id); toast(r.duplicate ? 'Вы уже откликались' : 'Отклик отправлен', 'ok'); track('application_sent', { id, via: 'saved' }); }
    catch (e) { if (e.code === 'closed') drop(id); throw e; }
  };
}

// ---------- рейтинг исполнителей ----------
async function top(ctx) {
  let per = sessionStorage.getItem('sh_lbper') || 'month';
  const MEDAL = ['🥇', '🥈', '🥉'], month = new Date().toLocaleDateString('ru-RU', { month: 'long', timeZone: 'Europe/Moscow' });
  const draw = async () => {
    const r = await api.leaderboard(per);
    const prizes = (S.cfg && S.cfg.prizes) || 'Лучшие исполнители месяца получают призы. Условия и призы объявит администратор.';
    // остальные участники обезличены: анкета открывается только у себя (и у администратора)
    const row = (x) => `<div class="lb ${x.rank <= 3 ? 'p' + x.rank : ''} ${x.user_id === S.user.id ? 'me' : ''} ${x.user_id ? `click" data-act="prof" data-id="${x.user_id}` : ''}"><div class="rk">${x.rank <= 3 ? MEDAL[x.rank - 1] : x.rank}</div>${avatar(x.avatar, x.name, 'sm')}<div class="grow"><b>${esc(x.name)}${x.user_id === S.user.id ? ' (вы)' : ''}</b><div class="mut sm">${x.shifts} ${plural(x.shifts, 'смена', 'смены', 'смен')}${x.rating != null ? ` · ★ ${x.rating}` : ''}</div></div><div class="lbs"><b>${x.score}</b><span>очков</span></div></div>`;
    const inTop = r.me && r.top.some((x) => x.user_id === S.user.id);
    const mine = !S.user.roles.includes('worker') ? '' : r.me ? (inTop ? '' : `<div class="card"><b>Ваше место: ${r.me.rank}</b><div class="mut sm">${r.me.score} очков · ${r.me.shifts} ${plural(r.me.shifts, 'смена', 'смены', 'смен')}</div></div>`)
      : '<div class="card"><b>Вы пока вне рейтинга</b><div class="mut sm">Выполните смену и получите оценку — и вы появитесь в таблице.</div></div>';
    ctx.main.innerHTML = `${pageHead('Рейтинг исполнителей')}<div class="tabsx"><span class="chip ${per === 'month' ? 'on' : ''}" data-act="per" data-p="month">${month[0].toUpperCase() + month.slice(1)}</span><span class="chip ${per === 'all' ? 'on' : ''}" data-act="per" data-p="all">За всё время</span></div>
      <div class="prize"><b>🏆 Призы</b><div class="sm" style="margin-top:4px">${esc(prizes)}</div></div>
      <p class="mut sm" style="margin:0 0 8px">Очки: 10 за каждую проведённую смену и 2 за каждую звезду в отзывах. «Не пришёл» очков не даёт.</p>${mine}
      ${r.top.length ? r.top.map(row).join('') : emptyState('Пока никого', 'Первые очки появятся после завершённых смен.')}`;
  };
  await draw();
  ctx.acts.per = async (el) => { per = el.dataset.p; sessionStorage.setItem('sh_lbper', per); await draw(); };
  ctx.acts.prof = (el) => go(Number(el.dataset.id) === S.user.id ? '#/w/profile' : '#/c/worker/' + el.dataset.id);
}

async function contractorPage(ctx, id) {
  id = Number(id);
  const P = await api.contractorPage(id), c = P.contractor;
  const cap = (n) => (n > 99 ? '99+' : String(n || 0));
  const tabKey = 'sh_ctab_' + id; let tab = sessionStorage.getItem(tabKey) === 'done' ? 'done' : 'act';
  const shiftRows = (arr, empty) => (arr.length ? arr.map((s) => `<div class="card click row sp" data-act="open" data-id="${s.id}"><div class="grow"><b>${esc(s.title)}</b><div class="mut sm">${esc(dateLabel(s.date))}</div></div><span class="pay-tag">${esc(payLabel(s))}</span></div>`).join('') : `<p class="mut">${empty}</p>`);
  ctx.render(`${pageHead(c.company || c.name, '<button class="iconbtn" data-act="rep" aria-label="Пожаловаться">⚑</button>')}${heroCard({ rev: ['contractor', id, c.reviews], pro: c.pro, av: c.avatar, name: c.name, verified: c.verified, sub: c.company ? esc(c.company) : '', tags: verifiedTag(c.verified, 'Проверенный подрядчик'),
      stats: [[c.rating == null ? '—' : c.rating.toFixed(1) + ' <small class="star">★</small>', c.reviews ? `${c.reviews} ${plural(c.reviews, 'отзыв', 'отзыва', 'отзывов')}` : 'нет оценок'], [c.shifts_done, plural(c.shifts_done, 'смена', 'смены', 'смен')], [esc(c.city || '—'), 'город']] })}
    ${c.about ? `<div class="about">${esc(c.about)}</div>` : ''}<button class="btn block ${P.is_fav ? 'favon' : 'pri'}" data-act="fav">${P.is_fav ? '★ В избранном' : '☆ В избранное'}</button>
    <div class="ptabs"><button class="ptab ${tab === 'act' ? 'on' : ''}" data-act="ptab" data-t="act">Актуальные<sup>${cap(P.active_count ?? P.shifts.length)}</sup></button><button class="ptab ${tab === 'done' ? 'on' : ''}" data-act="ptab" data-t="done">Завершённые<sup>${cap(P.completed_count || 0)}</sup></button></div>
    <div id="plist">${tab === 'act' ? shiftRows(P.shifts, 'У этого подрядчика сейчас нет актуальных смен.') : shiftRows(P.completed || [], 'Завершённых смен пока нет.')}</div>
    ${reviewsBlock(P.reviews, c.reviews, 'contractor', id)}`);
  bindReviews(ctx);
  ctx.acts.ptab = (el) => { tab = el.dataset.t; sessionStorage.setItem(tabKey, tab); document.querySelectorAll('.ptab').forEach((b) => b.classList.toggle('on', b.dataset.t === tab)); document.getElementById('plist').innerHTML = tab === 'act' ? shiftRows(P.shifts, 'У этого подрядчика сейчас нет актуальных смен.') : shiftRows(P.completed || [], 'Завершённых смен пока нет.'); };
  ctx.acts.fav = async () => { const on = await api.toggleFav(id); toast(on ? 'Добавлено в избранное' : 'Убрано из избранного', 'ok'); contractorPage(ctx, id); };
  ctx.acts.open = (el) => go('#/w/shift/' + el.dataset.id);
  ctx.acts.rep = () => reportSheet('contractor', id);
}

// ---------- профиль исполнителя ----------
export function profileBlock(w, own) {
  const rows = [['pin', 'Город', w.city && esc(w.city)], ['user', 'Возраст', w.age && `${w.age} ${plural(w.age, 'год', 'года', 'лет')}`], ['work', 'Опыт', w.experience && esc(w.experience)], ['car', 'Права', (w.license || []).length && 'категории ' + esc(w.license.join(', '))]].filter(([, , v]) => v);
  const feats = [w.selfemployed && pill('money', 'Самозанятый'), w.night && pill('moon', 'Ночные смены'), w.tools && pill('bolt', 'С инструментом')].filter(Boolean);
  const skills = (w.skills || []).map((s) => `<span class="pill plain">${esc(s)}</span>`);
  return heroCard({ rev: ['worker', w.user_id, w.reviews], pro: w.pro, av: w.avatar, name: w.name, verified: w.verified, tags: verifiedTag(w.verified, 'Проверенный исполнитель'),
      stats: [[w.rating == null ? '—' : w.rating.toFixed(1) + ' <small class="star">★</small>', w.reviews ? `${w.reviews} ${plural(w.reviews, 'отзыв', 'отзыва', 'отзывов')}` : 'нет оценок'], [w.shifts_done, plural(w.shifts_done, 'смена', 'смены', 'смен')], [w.percent + '%', 'профиль']] })
    + (w.about ? `<div class="about">${esc(w.about)}</div>` : '') + infoRows(rows)
    + (skills.length ? sect('Навыки') + `<div class="row wrap gap">${skills.join('')}</div>` : '') + (feats.length ? sect('Особенности') + `<div class="row wrap gap">${feats.join('')}</div>` : '')
    + (phone10(w.phone) ? `<button class="callbtn" data-act="call" data-phone="+7${phone10(w.phone)}" data-name="${esc(w.name || '')}">${ICON.phone}<span>${esc(fmtPhone(w.phone))}</span><small>${w.phone_ok ? '✓ подтверждён · ' : ''}Позвонить</small></button>` : '');
}
// что именно добавить в профиль: пункты с «+N%», по нажатию — сразу в редактирование
const TODO = [['avatar', 'Добавьте фото', 10, (w) => !!w.avatar], ['experience', 'Расскажите об опыте', 10, (w) => !!w.experience], ['skills', 'Укажите навыки', 10, (w) => (w.skills || []).length > 0],
  ['phone', 'Добавьте телефон', 5, (w) => !!w.phone], ['about', 'Напишите о себе', 5, (w) => !!w.about], ['license', 'Укажите водительские права', 5, (w) => (w.license || []).length > 0],
  ['flags', 'Отметьте особенности (самозанятость, ночные, инструмент)', 5, (w) => w.selfemployed && w.night && w.tools]];
function todoList(w) {
  if (w.percent >= 100) return '<p class="mut sm" style="margin:12px 0 0">Профиль заполнен полностью — отлично!</p>';
  const left = TODO.filter(([, , , has]) => !has(w)).slice(0, 3);
  return `<div class="mut sm" style="margin-top:12px">Что добавить, чтобы подрядчики вам доверяли:</div>${left.map(([k, t, n]) => `<button class="todo" data-act="edit"><span>${t}</span><span class="pl">+${n}%</span></button>`).join('')}`;
}
async function profile(ctx) {
  const u = await refreshMe(); const w = u.worker, ok = w.percent >= CONFIG.MIN_VERIFIED_PERCENT;
  const P = await api.workerPage(u.id).catch(() => null), R = await api.userReviews(u.id, 'worker', 0).catch(() => null);
  const active = P && (P.active || []).length ? sect('Активные задания') + P.active.map((a) => `<div class="card click row sp" data-act="openShift" data-id="${a.id}"><div class="grow"><b>${esc(a.title)}</b><div class="mut sm">${esc(dateLabel(a.date))} · ${esc(timeRange(a))}</div></div>›</div>`).join('') : '';
  ctx.render(`${profileBlock(w, true)}${phoneStatus(u)}
    <div class="card prog"><div class="row">${ring(w.percent, 64)}<div class="grow"><b>Профиль заполнен на ${w.percent}%</b><div class="mut sm">${ok ? 'У вас статус «Проверенный исполнитель»' : `Ещё ${CONFIG.MIN_VERIFIED_PERCENT - w.percent}% до статуса «Проверенный»`}</div></div></div>
    ${todoList(w)}</div>
    ${CONFIG.GAME_ENABLED ? gameBanner() : ''}${proCard(u)}${active}${reviewsBlock(R ? R.items.slice(0, 5) : [], R ? R.total : 0, 'worker', u.id)}<button class="btn block" data-act="toTop"  style="margin-top:12px">${ICON.trophy}Рейтинг исполнителей</button><div style="height:8px"></div><button class="btn block" data-act="edit">${ICON.edit}Редактировать профиль</button><div style="height:8px"></div>${roleSwitch()}${devPanel(u)}${helpBlock()}`);
  bindCommonProfile(ctx, u); bindReviews(ctx); ctx.acts.edit = () => go('#/w/edit'); ctx.acts.toTop = () => go('#/w/top'); ctx.acts.openShift = (el) => go('#/w/shift/' + el.dataset.id);
  ctx.poll = async () => { if (!u.phone_verified && S.user.phone_verified) profile(ctx); };   // подтвердили в боте — обновляем статус
}
// статус номера в своём профиле: подтверждён — номер, галочка и смена номера; нет — кнопка подтверждения
export const phoneStatus = (u, need = '') => (u.phone_verified
  ? `<div class="okline">✓ Номер ${u.phone_number ? esc(fmtPhone(u.phone_number)) + ' ' : ''}подтверждён${need ? ' — ' + need : ''}</div>${u.phone_number ? '<button class="btn sm ghost" data-act="changePhone" style="margin-top:6px">Изменить номер</button>' : ''}`
  : `<button class="btn block" data-act="verifyPhone" style="margin-top:10px">${ICON.phone}Подтвердить номер телефона${need ? ', чтобы ' + need : ''}</button>`);
// «Документы» и «Помощь»: документы №1–3, дополнительные данные, поддержка, удаление аккаунта (право на удаление данных — 152-ФЗ)
export function helpBlock() {
  const link = (ic, t, act, extra = '') => `<div class="irow click" data-act="${act}" ${extra}><span class="ico">${ICON[ic]}</span><span class="k" style="color:var(--txt);font-size:15px">${t}</span><span class="v mut">›</span></div>`;
  return `<div class="sect">Уведомления</div><div class="card"><div class="row sp"><span>Звук</span>${toggle(prefs.sound, 'setSound')}</div><div class="row sp" style="margin-top:12px"><span>Вибрация</span>${toggle(prefs.haptic, 'setHaptic')}</div>
    <p class="mut sm" style="margin:10px 0 0">Сигнал о новых уведомлениях и сообщениях, пока приложение открыто. Уведомления в Telegram настраиваются в самом Telegram.</p></div>
    <div class="sect">Документы</div><div class="info">${link('info', LEGAL_TITLE.terms, 'legal', 'data-u="terms"')}${link('shield', LEGAL_TITLE.privacy, 'legal', 'data-u="privacy"')}${link('edit', LEGAL_TITLE.additional, 'legal', 'data-u="additional"')}${link('user', 'Дополнительные данные и отзыв согласия', 'extraData')}</div>
    ${S.user.is_support || (S.cfg && (S.cfg.support || S.cfg.support_url)) ? `<div class="sect">Помощь</div><div class="info">${S.user.is_support ? link('users', 'Обращения в поддержку', 'supportInbox') : ''}${S.cfg && (S.cfg.support || S.cfg.support_url) ? link('chats', 'Написать в поддержку', 'support') : ''}</div>` : ''}
    <button class="btn danger block" data-act="delAccount" style="margin-top:14px">Удалить аккаунт</button>`;
}
export function roleSwitch() {
  const other = S.role === 'worker' ? 'contractor' : 'worker';
  return `<button class="btn block ghost" data-act="switch">${ICON.swap}${other === 'contractor' ? 'Перейти в режим подрядчика' : 'Перейти в режим исполнителя'}</button>`;
}
export function devPanel(u) {
  if (MODE !== 'local') return u.is_admin ? '<div style="height:8px"></div><button class="btn block ghost" data-act="admin">Админ-панель</button>' : '';
  const users = devUsers();
  return `<h2>Режим разработки</h2><div class="card sm"><p class="mut" style="margin-top:0">Вы: Telegram ID ${u.tg_id}. Каждая вкладка браузера — отдельный пользователь. Чтобы проверить цепочку, откройте вторую вкладку как другого пользователя.</p>
    <div class="row wrap gap">${users.map((x) => `<span class="chip ${x.tg_id === u.tg_id ? 'on' : ''}" data-act="dev" data-id="${x.tg_id}">${esc(x.name)} (${x.tg_id})${x.is_admin ? ' ★' : ''}</span>`).join('')}<span class="chip" data-act="devnew">+ новый</span><span class="chip" data-act="devadmin">Админ (ID 1)</span></div>
    <button class="btn danger sm" data-act="devreset" style="margin-top:10px">Стереть все локальные данные</button></div>${u.is_admin ? '<button class="btn block ghost" data-act="admin">Админ-панель</button>' : ''}`;
}
export function bindCommonProfile(ctx, u) {
  ctx.acts.topro = () => go('#/pro');
  ctx.acts.setHaptic = (el) => { el.classList.toggle('on'); prefs.set('haptic', el.classList.contains('on')); haptic('medium'); };
  ctx.acts.setSound = (el) => { el.classList.toggle('on'); prefs.set('sound', el.classList.contains('on')); tick('ok'); };
  ctx.acts.legal = (el) => openLegal(el.dataset.u);
  ctx.acts.support = () => openSupport();
  ctx.acts.supportInbox = () => go('#/support-inbox');
  ctx.acts.verifyPhone = () => startPhoneCheck(() => go(location.hash));
  // смена номера: подтверждение сбрасывается, новый номер подтверждается заново
  ctx.acts.changePhone = async () => {
    if (!(await confirmBox('Изменить номер?', { ok: 'Изменить', sub: 'Текущее подтверждение будет сброшено. Пока новый номер не подтверждён, публиковать смены нельзя.' }))) return;
    await api.phoneReset(); await refreshMe(); toast('Подтверждение сброшено', 'ok'); go(location.hash); startPhoneCheck(() => go(location.hash));
  };
  ctx.acts.extraData = () => extraDataSheet();
  ctx.acts.delAccount = async () => {
    if (!(await confirmBox('Удалить аккаунт?', { ok: 'Продолжить', danger: true, sub: 'Профиль, избранное и уведомления будут стёрты, активные смены и отклики отменены. Это нельзя отменить.' }))) return;
    if (!(await confirmBox('Точно удалить навсегда?', { ok: 'Да, удалить', danger: true, sub: 'Рейтинг и история смен будут потеряны.' }))) return;
    await api.deleteAccount(); localStorage.removeItem('sh_role_' + S.user.id); S.role = null; await refreshMe(); toast('Аккаунт удалён', 'ok'); go('#/');
  };
  ctx.acts.switch = () => { const o = S.role === 'worker' ? 'contractor' : 'worker'; setRole(o); go(S.user.roles.includes(o) ? '#/' : (o === 'worker' ? '#/w/onboard' : '#/c/onboard')); };
  ctx.acts.admin = () => go('#/admin');
  ctx.acts.dev = (el) => setDevUser(el.dataset.id);
  ctx.acts.devnew = () => setDevUser(2000 + Math.floor(Math.random() * 8000));
  ctx.acts.devadmin = () => setDevUser(1);
  ctx.acts.devreset = async () => { if (await confirmBox('Стереть все локальные данные?', { danger: true, ok: 'Стереть' })) { localReset(); sessionStorage.clear(); location.hash = '#/'; location.reload(); } };
}

export const workerRoutes = [
  [/^#\/w\/top$/, top], [/^#\/w\/search$/, search], [/^#\/w\/skipped$/, skippedPage],[/^#\/w\/shift\/(\d+)$/, shiftPage], [/^#\/w\/mine$/, mine], [/^#\/w\/fav$/, fav], [/^#\/w\/contractor\/(\d+)$/, contractorPage], [/^#\/w\/profile$/, profile],
];
