'use strict';
/*
 * Админка /admin: посмотреть брони, добавить бронь вручную, снять бронь.
 *
 * Вход по паролю ADMIN_PASSWORD из .env (пусто или короче 10 символов — админка выключена).
 * После входа браузер получает cookie az55_admin на ADMIN_SESSION_HOURS часов: HttpOnly, SameSite=Strict,
 * подписана секретом сервера. Сменили пароль — все прежние входы перестают действовать.
 *
 * Добавленная бронь — обычные события сайта в календаре (managed=1) с пометкой admin=1:
 *  - «оплачено» (наличные, перевод) → ✅, status=paid;
 *  - «без оплаты» → 📌, status=hold: время занято, сайт её сам не снимает и оплату не ждёт.
 * Снять можно любую бронь сайта. Оплаченную онлайн через ЮKassa — с полным возвратом денег (по галочке).
 * Занятие постоянной брони снимается только на эту неделю: постоянная бронь продолжается,
 * за снятую неделю ничего не спишется.
 */
const crypto = require('node:crypto');
const { AppError } = require('./errors');
const { priceFor } = require('./pricing');
const T = require('./time');

const COOKIE = 'az55_admin';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CODE_RE = /^[A-Z2-9]{4}$/;
const MIN_PASSWORD = 10;
const MAX_DAYS = 31;
const MAX_RANGES = 60;
const b64 = (s) => Buffer.from(s).toString('base64url');

const STATUS_LABEL = {
  pending: 'ждёт оплату на сайте',
  paid: 'оплачено',
  reserved: 'постоянная, ещё не оплачена',
  hold: 'без оплаты на сайте',
};

function createAdminService({ cfg, secret, calendar, booking, payments = null, subs = null, notify, now = () => new Date(), log = console }) {
  if (!secret || secret.length < 32) throw new Error('Нужен секрет подписи (AUTH_SECRET или data/auth-secret)');
  const A = cfg.admin;
  const B = booking._internal;
  const enabled = A.password.length >= MIN_PASSWORD;
  const mac = (s) => crypto.createHmac('sha256', secret).update(s).digest();
  // отпечаток пароля в cookie: сменили пароль — старые входы недействительны
  const pwTag = mac(`admin-pw:${A.password}`).toString('base64url').slice(0, 16);
  const secure = /^https:/i.test(cfg.baseUrl);
  const cookieAttrs = (maxAge) => `Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;

  function sign(payload) {
    const body = b64(JSON.stringify(payload));
    return `${body}.${mac(body).toString('base64url')}`;
  }

  function off() {
    if (!enabled) throw new AppError(404, 'admin_off', 'Админка выключена: задайте ADMIN_PASSWORD в .env (не короче 10 символов)');
  }

  /** Пароль верный → cookie входа */
  function login(input) {
    off();
    const pw = String((input && input.password) || '');
    if (!crypto.timingSafeEqual(mac(`pw:${pw}`), mac(`pw:${A.password}`))) throw new AppError(401, 'bad_password', 'Неверный пароль');
    const maxAge = A.sessionHours * 3600;
    const token = sign({ p: 'admin', v: pwTag, x: now().getTime() + maxAge * 1000 });
    return { body: { ok: true }, cookies: [`${COOKIE}=${token}; ${cookieAttrs(maxAge)}`] };
  }

  const logoutCookies = () => [`${COOKIE}=; ${cookieAttrs(0)}`];

  function isAdmin(cookieHeader) {
    if (!enabled) return false;
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(String(cookieHeader || ''));
    if (!m) return false;
    const [body, sig] = m[1].split('.');
    if (!body || !sig) return false;
    let got;
    try { got = Buffer.from(sig, 'base64url'); } catch { return false; }
    const want = mac(body);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return false;
    let p;
    try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return false; }
    return Boolean(p && p.p === 'admin' && p.v === pwTag && p.x > now().getTime());
  }

  function requireAdmin(cookieHeader) {
    off();
    if (!isAdmin(cookieHeader)) throw new AppError(401, 'auth', 'Войдите в админку');
  }

  const paidOnline = (evs) => Boolean(payments) && evs.every((e) => e.private.status === 'paid') &&
    Boolean(evs[0].private.paymentId) && evs[0].private.admin !== '1';

  function item(e, all) {
    const p = e.private;
    const [first, last] = String(p.hours || '0-0').split('-').map(Number);
    const evs = all.get(p.code) || [e];
    return {
      code: p.code, id: e.id, date: p.date, first, last, timeLabel: `${T.hhmm(first)}–${T.hhmm(last + 1)}`,
      name: p.name || '', phone: p.phone || '', email: p.email || '',
      purpose: p.purpose || '', people: p.people || '',
      status: p.status, statusLabel: STATUS_LABEL[p.status] || p.status,
      total: Number(p.total) || 0, orderTotal: Number(p.orderTotal || p.total) || 0,
      parts: evs.length, part: p.part || '1/1',
      byAdmin: p.admin === '1', sub: p.sub || '', subUrl: p.subUrl || '',
      refundable: paidOnline(evs),
    };
  }

  /** Брони и другие занятые часы за days дней начиная с from (ГГГГ-ММ-ДД) */
  async function list(cookieHeader, fromIn, daysIn) {
    requireAdmin(cookieHeader);
    const today = T.nowInTz(now(), cfg.tz).date;
    const from = T.isDateKey(fromIn) ? fromIn : today;
    const days = Math.min(MAX_DAYS, Math.max(1, Number.parseInt(daysIn, 10) || 7));
    const to = T.addDays(from, days);
    const tFrom = T.zonedToUtc(from, 0, cfg.tz);
    const tTo = T.zonedToUtc(to, 0, cfg.tz);
    const [evs, busy] = await Promise.all([calendar.listBookings(tFrom, tTo), calendar.listBusy(tFrom, tTo)]);

    const byCode = new Map();
    for (const e of evs) { if (!byCode.has(e.private.code)) byCode.set(e.private.code, []); byCode.get(e.private.code).push(e); }

    const out = [];
    for (let i = 0; i < days; i++) {
      const date = T.addDays(from, i);
      const bookings = evs.filter((e) => e.private.date === date).map((e) => item(e, byCode)).sort((a, b) => a.first - b.first);
      // часы, занятые не бронями сайта (событие добавили прямо в календарь)
      const ours = new Set(bookings.flatMap((b) => Array.from({ length: b.last - b.first + 1 }, (_, k) => b.first + k)));
      const other = [];
      for (let h = 0; h < 24; h++) {
        const s = T.zonedToUtc(date, h, cfg.tz); const en = T.zonedToUtc(date, h + 1, cfg.tz);
        if (!ours.has(h) && busy.some((b) => b.start < en && b.end > s)) other.push(h);
      }
      out.push({ date, label: B.labels(date, 0, 0).dateLabel, bookings, other });
    }
    return { from, days, today, openHour: cfg.openHour, closeHour: cfg.closeHour, refunds: Boolean(payments), dates: out };
  }

  /**
   * Добавить бронь: любые часы в разные дни, как в календаре на сайте, но без ограничений для клиентов
   * (за час до начала, 8 часов подряд, 60 дней вперёд).
   * input: ranges [{date, hours:[…]}] (или date+from+to — один промежуток), name, phone, email, note,
   *        paid, total (своя сумма на всю бронь; пусто — по тарифу), notifyClient
   */
  async function create(cookieHeader, input) {
    requireAdmin(cookieHeader);
    const src = input && typeof input === 'object' ? input : {};
    const f = {};
    const name = String(src.name || '').trim();
    const phone = String(src.phone || '').trim();
    const email = String(src.email || '').trim().toLowerCase();
    const note = String(src.note || '').trim();
    const paid = src.paid === true;
    const t = T.nowInTz(now(), cfg.tz);

    let rawRanges = src.ranges;
    if (!Array.isArray(rawRanges) && src.date !== undefined) {
      const a = Number(src.from); const b = Number(src.to);
      const ok = Number.isInteger(a) && Number.isInteger(b) && a < b && b - a <= 24;
      rawRanges = [{ date: src.date, hours: ok ? Array.from({ length: b - a }, (_, k) => a + k) : [] }];
    }
    const ranges = [];
    if (!Array.isArray(rawRanges) || !rawRanges.length) f.hours = 'Выберите время в календаре';
    else if (rawRanges.length > MAX_RANGES) f.hours = `За один раз не больше ${MAX_RANGES} промежутков`;
    else {
      for (const r of rawRanges) {
        const date = r && typeof r.date === 'string' ? r.date : '';
        const hours = Array.isArray(r && r.hours) ? r.hours.map(Number) : [];
        if (!T.isDateKey(date)) { f.date = 'Неверная дата'; break; }
        if (T.daysBetween(t.date, date) < 0) { f.date = 'Дата уже прошла'; break; }
        if (T.daysBetween(t.date, date) > 366) { f.date = 'Не дальше чем на год вперёд'; break; }
        const ok = hours.length > 0 && hours.every((h, i) => Number.isInteger(h) && h >= 0 && h < 24 && (i === 0 || h === hours[i - 1] + 1));
        if (!ok) { f.hours = 'Выберите время: часы в промежутке идут подряд'; break; }
        if (date === t.date && (hours[0] + 1) * 60 <= t.minutes) { f.hours = 'Это время уже прошло'; break; }
        ranges.push({ date, hours });
      }
      const seen = new Set();
      for (const r of ranges) for (const h of r.hours) {
        if (seen.has(`${r.date}:${h}`)) f.hours = 'Промежутки пересекаются';
        seen.add(`${r.date}:${h}`);
      }
    }
    if (name.length < 2 || name.length > 80) f.name = 'Имя: 2–80 символов';
    const digits = phone.replace(/\D/g, '');
    if (phone && (digits.length < 10 || digits.length > 15 || phone.length > 30)) f.phone = 'Введите телефон полностью или оставьте пустым';
    if (email && (!EMAIL_RE.test(email) || email.length > 120)) f.email = 'Проверьте почту или оставьте пустой';
    if (note.length > 500) f.note = 'Комментарий не длиннее 500 символов';
    let total = null;
    if (src.total !== undefined && src.total !== null && src.total !== '') {
      total = Number(src.total);
      if (!Number.isInteger(total) || total < 0 || total > 1000000) f.total = 'Сумма: целое число рублей';
    }
    if (Object.keys(f).length) throw new AppError(400, 'validation', Object.values(f)[0], f);

    ranges.sort((a, b) => (a.date === b.date ? a.hours[0] - b.hours[0] : a.date < b.date ? -1 : 1));
    const parts = ranges.map((r) => ({ date: r.date, first: r.hours[0], last: r.hours[r.hours.length - 1], hours: r.hours, total: priceFor(r.hours, cfg).total }));
    if (total !== null) {
      // своя сумма на всю бронь: делим по промежуткам пропорционально тарифу, остаток — в последний
      const base = parts.reduce((x, p) => x + p.total, 0);
      const allHours = parts.reduce((x, p) => x + p.hours.length, 0);
      let left = total;
      parts.forEach((p, i) => {
        p.total = i === parts.length - 1 ? left : Math.round(total * (base ? p.total / base : p.hours.length / allHours));
        left -= p.total;
      });
    }

    return B.withLock(async () => {
      const taken = [];
      for (const p of parts) {
        const s = T.zonedToUtc(p.date, p.first, cfg.tz); const e = T.zonedToUtc(p.date, p.last + 1, cfg.tz);
        const busy = await calendar.listBusy(s, e);
        if (busy.some((b) => b.start < e && b.end > s)) taken.push(`${B.labels(p.date, 0, 0).dateLabel} ${T.hhmm(p.first)}–${T.hhmm(p.last + 1)}`);
      }
      if (taken.length) throw new AppError(409, 'slot_taken', `Уже занято: ${taken.join('; ')}. Обновите календарь и выберите другое время.`);
      const code = await B.uniqueCode();
      const { privs } = await B.createEvents({
        code, token: crypto.randomBytes(12).toString('hex'), parts,
        c: { name, phone, email, note },
        status: paid ? 'paid' : 'hold', icon: paid ? '✅' : '📌', byAdmin: true,
        colorId: paid ? cfg.paidColorId : cfg.pendingColorId,
        extra: { admin: '1', pay: 'admin', ...(paid ? { paidAt: now().toISOString() } : {}) },
        tail: [paid
          ? 'Оплата: администратор отметил «оплачено» (не через сайт).'
          : 'Оплата не через сайт. Бронь не снимется сама: снять можно в админке или удалить событие.'],
      });
      const d = B.describe(privs);
      await notify.adminBooked({ ...d, paid }, { toClient: src.notifyClient === true });
      return { ok: true, code, whenLabel: d.whenLabel, total: d.total, parts: parts.length };
    });
  }

  /**
   * Утвердить неоплаченную бронь: ждёт оплату на сайте (pending) или добавлена «без оплаты» (hold).
   * paid = true — «оплачено» (наличные, перевод): ✅. Онлайн-платёж отвязываем: если клиент всё же
   *   заплатит онлайн, сайт сам вернёт эти деньги, как за оплату после снятия брони.
   * paid = false — оставить без оплаты: 📌, сайт её больше не снимает. Заплатит онлайн — станет ✅.
   * Постоянную бронь так не утвердить: она живёт оплатой с карты.
   */
  async function approve(cookieHeader, codeIn, input) {
    requireAdmin(cookieHeader);
    const code = String(codeIn || '').toUpperCase();
    if (!CODE_RE.test(code)) throw new AppError(404, 'not_found', 'Бронь не найдена');
    const src = input && typeof input === 'object' ? input : {};
    const paid = src.paid === true;
    return B.withLock(async () => {
      const evs = await calendar.findAllByCode(code);
      if (!evs.length) throw new AppError(404, 'not_found', 'Бронь не найдена: возможно, её уже сняли');
      if (evs[0].private.sub) throw new AppError(400, 'is_sub', 'Постоянную бронь утвердить нельзя: она оплачивается с карты. Её можно только снять.');
      if (evs.some((e) => e.private.status === 'paid')) throw new AppError(409, 'already_paid', 'Бронь уже оплачена');
      if (!evs.every((e) => e.private.status === 'pending' || e.private.status === 'hold')) throw new AppError(409, 'bad_status', 'Эту бронь утвердить нельзя');
      if (!paid && evs.every((e) => e.private.status === 'hold')) throw new AppError(409, 'already_hold', 'Бронь уже утверждена без оплаты');

      const at = now().toISOString();
      for (const e of evs) {
        const priv = { ...e.private, status: paid ? 'paid' : 'hold', approvedAt: at };
        delete priv.expiresAt;
        if (paid) {
          priv.paidAt = at; priv.paidOffline = '1';
          if (priv.paymentId) { priv.prevPaymentId = priv.paymentId; priv.paymentId = ''; }
        }
        await calendar.patchEvent(e.id, {
          summary: String(e.summary || '').replace(/^(⏳|📌)\s*/u, paid ? '✅ ' : '📌 '),
          colorId: paid ? cfg.paidColorId : cfg.pendingColorId,
          private: priv,
        });
      }
      const d = B.describe(evs);
      await notify.adminApproved({ ...d, paid }, { toClient: src.notifyClient === true });
      log.log(`[admin] бронь ${code} утверждена: ${paid ? 'оплачено' : 'без оплаты'}`);
      return { ok: true, code, status: paid ? 'paid' : 'hold' };
    });
  }

  /** Снять бронь (все её промежутки). input: refund — вернуть деньги через ЮKassa, notifyClient — письмо клиенту */
  async function cancel(cookieHeader, codeIn, input) {
    requireAdmin(cookieHeader);
    const code = String(codeIn || '').toUpperCase();
    if (!CODE_RE.test(code)) throw new AppError(404, 'not_found', 'Бронь не найдена');
    const src = input && typeof input === 'object' ? input : {};
    return B.withLock(async () => {
      const evs = await calendar.findAllByCode(code);
      if (!evs.length) throw new AppError(404, 'not_found', 'Бронь не найдена: возможно, её уже сняли');
      if (subs && evs[0].private.sub && subs.weekStatus(evs) === 'charging') {
        throw new AppError(409, 'charging', 'Сейчас идёт списание оплаты за это занятие. Попробуйте через пару минут.');
      }
      let refunded = 0;
      if (src.refund === true) {
        if (!paidOnline(evs)) throw new AppError(400, 'not_refundable', 'Эта бронь не оплачена онлайн через ЮKassa: вернуть деньги через сайт нельзя');
        const p = await payments.getPayment(evs[0].private.paymentId);
        if (p.status !== 'succeeded') throw new AppError(409, 'not_refundable', 'Платёж в ЮKassa не в статусе «оплачен», вернуть деньги нельзя');
        try {
          await payments.refund(p.id, p.amount, `Бронь ${code} снята администратором, деньги возвращены`);
        } catch (e) {
          log.error(`[admin] возврат по брони ${code}:`, e.message);
          throw new AppError(502, 'refund_failed', 'ЮKassa не приняла возврат. Бронь не снята. Попробуйте позже или верните деньги в кабинете ЮKassa.');
        }
        refunded = p.amount;
      }
      for (const e of evs) await calendar.deleteEvent(e.id);
      if (subs && evs[0].private.sub) await subs.adminDropped(evs);
      const d = B.describe(evs);
      await notify.adminCancelled({ ...d, refunded }, { toClient: src.notifyClient === true });
      log.log(`[admin] бронь ${code} снята${refunded ? `, возврат ${refunded} ₽` : ''}`);
      return { ok: true, code, refunded };
    });
  }

  return { enabled, login, logoutCookies, isAdmin, list, create, approve, cancel, COOKIE };
}

module.exports = { createAdminService };
