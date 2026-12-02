'use strict';
// Админка: вход по паролю, список броней, добавить и снять бронь (server/admin.js и маршруты /api/admin/*)
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildConfig } = require('../server/config');
const { createMemoryCalendar } = require('../server/calendar/memory');
const { createBookingService } = require('../server/booking');
const { createFakePayments } = require('../server/payments');
const { createJsonStore } = require('../server/store');
const { createSubscriptionService } = require('../server/subscriptions');
const { createAdminService } = require('../server/admin');
const { createApp } = require('../server/app');
const T = require('../server/time');
const { NOW, valid } = require('./helpers');

const SECRET = 'x'.repeat(40);
const PW = 'correct-horse-battery';
const at = (date, hour) => T.zonedToUtc(date, hour, 'Europe/Moscow');

function env(extra = {}) {
  const cfg = buildConfig({
    CALENDAR_DRIVER: 'memory', PAYMENT_PROVIDER: 'fake', STUDIO_TZ: 'Europe/Moscow', SLOT_HOURS: '1', SUBSCRIPTIONS: '1',
    BASE_URL: 'https://site.test', ADMIN_PASSWORD: PW, ADMIN_SESSION_HOURS: '12', ...extra,
  });
  const clock = { now: NOW };
  const now = () => clock.now;
  const calendar = createMemoryCalendar();
  const payments = cfg.payment.provider === 'fake' ? createFakePayments(cfg) : null;
  const sent = [];
  const notify = Object.fromEntries(['created', 'paid', 'expired', 'cancelled', 'refunded', 'adminBooked', 'adminApproved', 'adminCancelled']
    .map((k) => [k, async (b, o) => sent.push([k, b, o])]));
  notify.subscription = async (kind, s) => sent.push(['sub:' + kind, s]);
  const log = { error() {}, log() {} };
  const booking = createBookingService({ calendar, cfg, notify, payments, now, log, releaseTimers: false });
  const store = createJsonStore(null);
  const subs = createSubscriptionService({ calendar, cfg, notify, payments, booking, store, now, log });
  booking.setSubscriptions(subs, subs.hooks);
  const admin = createAdminService({ cfg, secret: SECRET, calendar, booking, payments, subs, notify, now, log });
  const cookie = cfg.admin.password === PW ? admin.login({ password: PW }).cookies[0].split(';')[0] : null;
  return { cfg, clock, calendar, payments, sent, booking, store, subs, admin, cookie };
}

const add = (over = {}) => ({ date: '2026-11-13', from: 18, to: 20, name: 'Ольга', phone: '+7 900 111-22-33', email: 'olga@example.com', ...over });

test('вход: неверный пароль — 401, верный — cookie HttpOnly, SameSite=Strict, Secure', () => {
  const { admin } = env();
  assert.throws(() => admin.login({ password: 'wrong-password' }), (e) => e.status === 401);
  const c = admin.login({ password: PW }).cookies[0];
  assert.match(c, /^az55_admin=[^;]+; Path=\/; Max-Age=43200; HttpOnly; SameSite=Strict; Secure$/);
  assert.ok(admin.isAdmin(c.split(';')[0]));
  assert.ok(!admin.isAdmin('az55_admin=подделка.подпись'));
  assert.ok(!admin.isAdmin(''));
});

test('вход: истёк срок или сменили пароль — cookie больше не действует', () => {
  const e = env();
  e.clock.now = new Date(NOW.getTime() + 13 * 3600_000);
  assert.ok(!e.admin.isAdmin(e.cookie));
  const e2 = env({ ADMIN_PASSWORD: 'другой-пароль-123' });
  assert.ok(!e2.admin.isAdmin(env().cookie));
});

test('без ADMIN_PASSWORD или с коротким паролем админка выключена', async () => {
  for (const pw of ['', 'short']) {
    const cfg = buildConfig({ CALENDAR_DRIVER: 'memory', PAYMENT_PROVIDER: 'transfer', ADMIN_PASSWORD: pw });
    const calendar = createMemoryCalendar();
    const booking = createBookingService({ calendar, cfg, notify: {}, now: () => NOW, releaseTimers: false });
    const admin = createAdminService({ cfg, secret: SECRET, calendar, booking, notify: {}, now: () => NOW });
    assert.equal(admin.enabled, false);
    assert.throws(() => admin.login({ password: pw }), (e) => e.status === 404);
    await assert.rejects(admin.list('', null, 7), (e) => e.status === 404);
  }
});

test('без входа список, добавление и снятие недоступны', async () => {
  const { admin } = env();
  await assert.rejects(admin.list('', null, 7), (e) => e.status === 401);
  await assert.rejects(admin.create('', add()), (e) => e.status === 401);
  await assert.rejects(admin.cancel('', 'ABCD', {}), (e) => e.status === 401);
});

test('добавить бронь «оплачено»: занимает время, ✅, сумма по тарифу, письмо клиенту по галочке', async () => {
  const e = env();
  const r = await e.admin.create(e.cookie, add({ paid: true, notifyClient: true }));
  assert.equal(r.ok, true);
  assert.equal(r.total, 2000); // 18:00–20:00 вечерний тариф 1000 ₽/ч
  const [ev] = await e.calendar.findAllByCode(r.code);
  assert.equal(ev.private.status, 'paid');
  assert.equal(ev.private.admin, '1');
  assert.equal(ev.private.pdConsentAt, undefined);
  assert.match(ev.summary, /^✅ /);
  assert.match(ev.description, /Добавлено администратором/);
  const [kind, b, o] = e.sent.at(-1);
  assert.equal(kind, 'adminBooked');
  assert.equal(b.paid, true);
  assert.deepEqual(o, { toClient: true });
  // на сайте это время занято
  const busy = await e.booking.getBusy('2026-11-13', '2026-11-13');
  assert.deepEqual(busy['2026-11-13'], [18, 19]);
});

test('добавить бронь «без оплаты»: 📌, своя сумма, проверка оплаты её не снимает', async () => {
  const e = env();
  const r = await e.admin.create(e.cookie, add({ total: 500 }));
  const [ev] = await e.calendar.findAllByCode(r.code);
  assert.equal(ev.private.status, 'hold');
  assert.equal(ev.private.total, '500');
  assert.match(ev.summary, /^📌 /);
  e.clock.now = new Date(NOW.getTime() + 48 * 3600_000);
  await e.booking.sweep();
  assert.equal((await e.calendar.findAllByCode(r.code)).length, 1);
});

test('добавить бронь: занятое время, прошлое и плохие поля — ошибки', async () => {
  const e = env();
  await e.admin.create(e.cookie, add());
  await assert.rejects(e.admin.create(e.cookie, add({ from: 19, to: 21 })), (x) => x.status === 409);
  // событие, добавленное прямо в календарь, тоже занимает время
  await e.calendar.createEvent({ summary: 'Ремонт', start: at('2026-11-14', 12), end: at('2026-11-14', 14), private: {} });
  await assert.rejects(e.admin.create(e.cookie, add({ date: '2026-11-14', from: 13, to: 15 })), (x) => x.status === 409);
  await assert.rejects(e.admin.create(e.cookie, add({ date: '2026-11-08' })), (x) => Boolean(x.status === 400 && x.fields && x.fields.date));
  await assert.rejects(e.admin.create(e.cookie, add({ date: '2026-11-09', from: 8, to: 10 })), (x) => Boolean(x.status === 400 && x.fields && x.fields.hours));
  await assert.rejects(e.admin.create(e.cookie, add({ from: 20, to: 20 })), (x) => Boolean(x.fields && x.fields.hours));
  await assert.rejects(e.admin.create(e.cookie, add({ name: 'A' })), (x) => Boolean(x.fields && x.fields.name));
  await assert.rejects(e.admin.create(e.cookie, add({ email: 'не почта' })), (x) => Boolean(x.fields && x.fields.email));
  await assert.rejects(e.admin.create(e.cookie, add({ total: -5 })), (x) => Boolean(x.fields && x.fields.total));
  // сегодня, но текущий час ещё идёт (10:00) — можно
  const r = await e.admin.create(e.cookie, add({ date: '2026-11-09', from: 10, to: 11, email: '' }));
  assert.equal(r.ok, true);
});

test('список: брони по дням, статусы и часы, занятые событиями из календаря', async () => {
  const e = env();
  const site = await e.booking.book(valid({ date: '2026-11-13', hours: [12, 13] }));
  await e.admin.create(e.cookie, add());
  await e.calendar.createEvent({ summary: 'Ремонт', start: at('2026-11-13', 8), end: at('2026-11-13', 10), private: {} });
  const l = await e.admin.list(e.cookie, '2026-11-13', 2);
  assert.equal(l.dates.length, 2);
  const d = l.dates[0];
  assert.equal(d.date, '2026-11-13');
  assert.deepEqual(d.bookings.map((b) => [b.code, b.timeLabel, b.status]), [
    [site.code, '12:00–14:00', 'pending'],
    [d.bookings[1].code, '18:00–20:00', 'hold'],
  ]);
  assert.equal(d.bookings[1].byAdmin, true);
  assert.deepEqual(d.other, [8, 9]);
  assert.deepEqual(l.dates[1].bookings, []);
});

test('снять бронь без возврата: время свободно, клиенту письмо по галочке', async () => {
  const e = env();
  const r = await e.admin.create(e.cookie, add({ paid: true }));
  const c = await e.admin.cancel(e.cookie, r.code, { notifyClient: true });
  assert.deepEqual(c, { ok: true, code: r.code, refunded: 0 });
  assert.equal((await e.calendar.findAllByCode(r.code)).length, 0);
  const [kind, b, o] = e.sent.at(-1);
  assert.equal(kind, 'adminCancelled');
  assert.equal(b.refunded, 0);
  assert.deepEqual(o, { toClient: true });
  await assert.rejects(e.admin.cancel(e.cookie, r.code, {}), (x) => x.status === 404);
});

test('снять оплаченную онлайн бронь с возвратом: полный возврат через ЮKassa', async () => {
  const e = env();
  const r = await e.booking.book(valid({ ranges: [{ date: '2026-11-13', hours: [12] }, { date: '2026-11-14', hours: [12] }] }));
  const pid = (await e.calendar.findAllByCode(r.code))[0].private.paymentId;
  e.payments._set(pid, 'succeeded');
  await e.booking.syncPayment(pid);
  const l = await e.admin.list(e.cookie, '2026-11-13', 2);
  assert.equal(l.dates[0].bookings[0].refundable, true);
  assert.equal(l.dates[0].bookings[0].parts, 2);

  const c = await e.admin.cancel(e.cookie, r.code, { refund: true });
  assert.equal(c.refunded, 1600);
  assert.deepEqual(e.payments._refunds.map((x) => [x.id, x.amount]), [[pid, 1600]]);
  assert.equal((await e.calendar.findAllByCode(r.code)).length, 0, 'сняты оба промежутка');
});

test('возврат нельзя: бронь не оплачена онлайн или ЮKassa отказала — бронь остаётся', async () => {
  const e = env();
  const r = await e.admin.create(e.cookie, add({ paid: true }));
  await assert.rejects(e.admin.cancel(e.cookie, r.code, { refund: true }), (x) => x.status === 400);
  assert.equal((await e.calendar.findAllByCode(r.code)).length, 1);

  const s = await e.booking.book(valid({ date: '2026-11-14', hours: [12] }));
  const pid = (await e.calendar.findAllByCode(s.code))[0].private.paymentId;
  e.payments._set(pid, 'succeeded');
  await e.booking.syncPayment(pid);
  e.payments.refund = async () => { throw new Error('ЮKassa недоступна'); };
  await assert.rejects(e.admin.cancel(e.cookie, s.code, { refund: true }), (x) => x.status === 502);
  assert.equal((await e.calendar.findAllByCode(s.code)).length, 1);
});

test('снять занятие постоянной брони: только эта неделя, за неё ничего не спишется', async () => {
  const e = env();
  const r = await e.booking.book({ ...valid({ ranges: [{ date: '2026-11-11', hours: [12] }] }), recurring: true, autopayConsent: true });
  const [ev0] = await e.calendar.findAllByCode(r.code);
  e.payments._set(ev0.private.paymentId, 'succeeded');
  await e.booking.syncPayment(ev0.private.paymentId);
  const sub = e.store.get(r.subscription.id);
  const w1 = sub.weeks.find((w) => w.k === 1);
  assert.equal(w1.status, 'reserved');

  await e.admin.cancel(e.cookie, w1.code, {});
  assert.equal(e.store.get(sub.id).weeks.find((w) => w.k === 1).status, 'released');
  assert.equal(e.store.get(sub.id).status, 'active');
  assert.equal((await e.calendar.findAllByCode(w1.code)).length, 0);
  assert.equal((await e.calendar.findAllByCode(r.code)).length, 1, 'первое занятие на месте');

  // неделя 1 подошла к списанию — ничего не списывается
  e.clock.now = at('2026-11-17', 12);
  await e.subs.tick();
  const w1after = e.store.get(sub.id).weeks.find((w) => w.k === 1);
  assert.equal(w1after.status, 'released');
  assert.ok(!w1after.paymentId, 'платёж за снятую неделю не создавался');
});

/* ---------- HTTP ---------- */

async function startHttp() {
  const e = env();
  const server = createApp({ cfg: e.cfg, booking: e.booking, calendar: e.calendar, payments: e.payments, subs: e.subs, admin: e.admin, now: () => e.clock.now, log: { error() {}, log() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { ...e, base, close: () => new Promise((r) => server.close(r)) };
}

test('HTTP: вход, список, добавить, снять, выйти; без cookie — 401; чужой Origin — 403', async () => {
  const s = await startHttp();
  const json = { 'Content-Type': 'application/json' };
  try {
    assert.equal((await fetch(s.base + '/api/admin/bookings')).status, 401);
    assert.equal((await fetch(s.base + '/api/admin/login', { method: 'POST', headers: json, body: JSON.stringify({ password: 'нет' }) })).status, 401);
    const login = await fetch(s.base + '/api/admin/login', { method: 'POST', headers: json, body: JSON.stringify({ password: PW }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const auth = { ...json, Cookie: cookie };

    const created = await fetch(s.base + '/api/admin/bookings', { method: 'POST', headers: auth, body: JSON.stringify(add()) });
    assert.equal(created.status, 201);
    const { code } = await created.json();

    const list = await (await fetch(s.base + '/api/admin/bookings?from=2026-11-13&days=1', { headers: auth })).json();
    assert.equal(list.dates[0].bookings[0].code, code);

    const evil = await fetch(s.base + `/api/admin/bookings/${code}/cancel`, { method: 'POST', headers: { ...auth, Origin: 'https://evil.example' }, body: '{}' });
    assert.equal(evil.status, 403);
    assert.equal((await s.calendar.findAllByCode(code)).length, 1);

    const cancel = await fetch(s.base + `/api/admin/bookings/${code}/cancel`, { method: 'POST', headers: auth, body: '{}' });
    assert.equal(cancel.status, 200);
    assert.equal((await s.calendar.findAllByCode(code)).length, 0);

    const out = await fetch(s.base + '/api/admin/logout', { method: 'POST', headers: auth });
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);

    const page = await fetch(s.base + '/admin');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /noindex/);
  } finally { await s.close(); }
});

test('HTTP: после 5 неверных паролей вход блокируется на 15 минут', async () => {
  const s = await startHttp();
  const post = (pw) => fetch(s.base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await post('нет')).status, 401);
    assert.equal((await post(PW)).status, 429);
  } finally { await s.close(); }
});

/* ---------- много промежутков, как в календаре на сайте ---------- */

test('добавить бронь на много часов в разные дни: один код, сумма по тарифу, без лимита 8 часов', async () => {
  const e = env();
  const ranges = [
    { date: '2026-11-14', hours: [9, 10, 11, 12, 13, 14, 15, 16, 17, 18] },   // 10 часов подряд
    { date: '2026-11-12', hours: [12, 13] },
    { date: '2026-11-20', hours: [20] },
  ];
  const r = await e.admin.create(e.cookie, { ranges, name: 'Студия Ритм', paid: true });
  assert.equal(r.parts, 3);
  const evs = await e.calendar.findAllByCode(r.code);
  assert.deepEqual(evs.map((x) => [x.private.date, x.private.hours, x.private.part]).sort(), [
    ['2026-11-12', '12-13', '1/3'], ['2026-11-14', '9-18', '2/3'], ['2026-11-20', '20-20', '3/3'],
  ]);
  // 12–13: 2×800; 9–18: 8×800 + 2×1000; 20: 1000
  assert.equal(r.total, 1600 + 8400 + 1000);
});

test('своя сумма на бронь из нескольких промежутков делится по тарифу без потери рублей', async () => {
  const e = env();
  const r = await e.admin.create(e.cookie, { ranges: [{ date: '2026-11-12', hours: [12] }, { date: '2026-11-13', hours: [18] }], name: 'Ольга', total: 1001 });
  const evs = await e.calendar.findAllByCode(r.code);
  assert.equal(evs.reduce((x, ev) => x + Number(ev.private.total), 0), 1001);
  assert.equal(r.total, 1001);
});

test('много промежутков: занятый, пересекающийся, с разрывом — ошибка, ничего не создано', async () => {
  const e = env();
  await e.admin.create(e.cookie, add());   // 13.11 18–20
  const before = (await e.calendar.listBookings(at('2026-11-01', 0), at('2026-12-31', 0))).length;
  await assert.rejects(e.admin.create(e.cookie, { name: 'Ольга', ranges: [{ date: '2026-11-12', hours: [12] }, { date: '2026-11-13', hours: [19] }] }),
    (x) => x.status === 409 && /13 ноября 19:00–20:00/.test(x.message));
  await assert.rejects(e.admin.create(e.cookie, { name: 'Ольга', ranges: [{ date: '2026-11-12', hours: [12, 13] }, { date: '2026-11-12', hours: [13] }] }),
    (x) => x.status === 400);
  await assert.rejects(e.admin.create(e.cookie, { name: 'Ольга', ranges: [{ date: '2026-11-12', hours: [12, 14] }] }), (x) => x.status === 400);
  await assert.rejects(e.admin.create(e.cookie, { name: 'Ольга', ranges: [] }), (x) => x.status === 400);
  const after = (await e.calendar.listBookings(at('2026-11-01', 0), at('2026-12-31', 0))).length;
  assert.equal(after, before);
});

/* ---------- утвердить неоплаченную бронь ---------- */

test('утвердить бронь с сайта «без оплаты»: сайт её не снимает, оплатит онлайн — станет оплаченной', async () => {
  const e = env();
  const r = await e.booking.book(valid({ date: '2026-11-13', hours: [12] }));
  const [ev] = await e.calendar.findAllByCode(r.code);
  const pid = ev.private.paymentId;
  const a = await e.admin.approve(e.cookie, r.code, { paid: false, notifyClient: true });
  assert.equal(a.status, 'hold');
  const [held] = await e.calendar.findAllByCode(r.code);
  assert.equal(held.private.status, 'hold');
  assert.match(held.summary, /^📌 /);
  assert.deepEqual(e.sent.at(-1).slice(0, 1), ['adminApproved']);
  assert.deepEqual(e.sent.at(-1)[2], { toClient: true });

  e.clock.now = new Date(NOW.getTime() + 3 * 3600_000);   // срок оплаты прошёл
  await e.booking.sweep();
  assert.equal((await e.calendar.findAllByCode(r.code)).length, 1, 'не снята');

  e.payments._set(pid, 'succeeded');
  assert.equal(await e.booking.syncPayment(pid), 'paid');
  const [paidEv] = await e.calendar.findAllByCode(r.code);
  assert.equal(paidEv.private.status, 'paid');
  assert.equal(e.payments._refunds.length, 0);
});

test('утвердить бронь с сайта «оплачено»: ✅, а онлайн-оплата после этого возвращается автоматически', async () => {
  const e = env();
  const r = await e.booking.book(valid({ date: '2026-11-13', hours: [12] }));
  const pid = (await e.calendar.findAllByCode(r.code))[0].private.paymentId;
  await e.admin.approve(e.cookie, r.code, { paid: true });
  const [ev] = await e.calendar.findAllByCode(r.code);
  assert.equal(ev.private.status, 'paid');
  assert.equal(ev.private.paymentId, '');
  assert.equal(ev.private.prevPaymentId, pid);
  assert.match(ev.summary, /^✅ /);
  const l = await e.admin.list(e.cookie, '2026-11-13', 1);
  assert.equal(l.dates[0].bookings[0].refundable, false, 'оплачено не через ЮKassa — возврат через сайт не предлагаем');

  e.payments._set(pid, 'succeeded');
  assert.equal(await e.booking.syncPayment(pid), 'refunded');
  assert.deepEqual(e.payments._refunds.map((x) => x.id), [pid]);
  assert.equal((await e.calendar.findAllByCode(r.code))[0].private.status, 'paid', 'бронь осталась');
});

test('утвердить бронь из админки «без оплаты» как оплаченную; нельзя: оплаченную, повторно, постоянную', async () => {
  const e = env();
  const r = await e.admin.create(e.cookie, add());
  await assert.rejects(e.admin.approve(e.cookie, r.code, { paid: false }), (x) => x.status === 409);
  await e.admin.approve(e.cookie, r.code, { paid: true });
  assert.equal((await e.calendar.findAllByCode(r.code))[0].private.status, 'paid');
  await assert.rejects(e.admin.approve(e.cookie, r.code, { paid: true }), (x) => x.status === 409);
  await assert.rejects(e.admin.approve(e.cookie, 'ZZZZ', { paid: true }), (x) => x.status === 404);
  await assert.rejects(e.admin.approve('', r.code, { paid: true }), (x) => x.status === 401);

  const s = await e.booking.book({ ...valid({ ranges: [{ date: '2026-11-11', hours: [12] }] }), recurring: true, autopayConsent: true });
  await assert.rejects(e.admin.approve(e.cookie, s.code, { paid: true }), (x) => x.status === 400);
});

test('HTTP: утвердить бронь', async () => {
  const s = await startHttp();
  const json = { 'Content-Type': 'application/json' };
  try {
    const login = await fetch(s.base + '/api/admin/login', { method: 'POST', headers: json, body: JSON.stringify({ password: PW }) });
    const auth = { ...json, Cookie: login.headers.get('set-cookie').split(';')[0] };
    const r = await s.booking.book(valid({ date: '2026-11-13', hours: [12] }));
    const res = await fetch(s.base + `/api/admin/bookings/${r.code}/approve`, { method: 'POST', headers: auth, body: JSON.stringify({ paid: true }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'paid');
    const page = await (await fetch(s.base + '/admin')).text();
    assert.match(page, /id="weekGrid"/);
    assert.match(page, /admin-calendar\.js/);
  } finally { await s.close(); }
});
