/*
 * Календарь админки: тот же календарь, что на главной (public/js/app.js, строки 7–226: неделя, вкладки дней,
 * ночные часы, выбор нескольких промежутков в разные дни). Отличия — правила админа:
 * можно бронировать с текущего часа, на год вперёд, сколько угодно часов подряд, до 60 промежутков за раз.
 * Поменяли календарь на сайте — перенесите правку сюда.
 */
window.AdminCal = (function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var nf = new Intl.NumberFormat('ru-RU');
  var num = function (n) { return nf.format(n).replace(/ /g, ' '); };
  var money = function (n) { return num(n) + ' ₽'; };   // неразрывный пробел: «₽» не уходит на новую строку
  var plural = function (n, f) { var a = n % 10, b = n % 100; return f[(b > 10 && b < 20) ? 2 : a === 1 ? 0 : (a > 1 && a < 5) ? 1 : 2]; };

  var fmtLong = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  var fmtShort = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
  var fmtMonthYear = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
  var WD = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

  // ---------- даты как строки «ГГГГ-ММ-ДД», без привязки к часовому поясу браузера ----------
  function keyOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function dateFromKey(k) { var p = k.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function addDays(k, n) { var d = dateFromKey(k); d.setDate(d.getDate() + n); return keyOf(d); }
  function daysBetween(a, b) { return Math.round((Date.UTC.apply(null, b.split('-').map(function (v, i) { return i === 1 ? v - 1 : +v; })) - Date.UTC.apply(null, a.split('-').map(function (v, i) { return i === 1 ? v - 1 : +v; }))) / 86400000); }

  var CONFIG = null;
  var clock = null;                       // «сейчас» в часовом поясе студии, по данным сервера
  // picks: выбранные часы по дням { '2026-11-16': [9, 10], … } — можно в разные дни и несколько промежутков
  var state = { weekOffset: 0, day: null, picks: {}, busy: {}, loading: false, failed: false, showNight: false };
  // ночные часы (до 08:00) бронируют редко: по умолчанию свёрнуты под стрелку
  var NIGHT_END = 8;
  var MAX_WEEK = 52;                      // админ бронирует на год вперёд

  function studioNow() {
    var elapsed = Math.floor((Date.now() - clock.at) / 60000);
    var total = clock.minutes + elapsed;
    return { date: addDays(clock.date, Math.floor(total / 1440)), minutes: total % 1440 };
  }
  var priceOf = function (h) { return h >= CONFIG.peakFrom ? CONFIG.pricePeak : CONFIG.priceDay; };
  // бронь блоками по SLOT часов: 09–11, 11–13, …
  var slotH = function () { return (CONFIG && CONFIG.slotHours) || 1; };
  var blockHours = function (h) { var a = []; for (var i = 0; i < slotH(); i++) a.push(h + i); return a; };
  var blockPrice = function (h) { return blockHours(h).reduce(function (t, x) { return t + priceOf(x); }, 0); };
  function blockStatus(dk, h) {
    var st = blockHours(h).map(function (x) { return slotStatus(dk, x); });
    if (st.indexOf('past') > -1) return 'past';
    if (st.indexOf('busy') > -1) return 'busy';
    return st[0];
  }

  function weekDays() {
    var t = studioNow().date, dow = (dateFromKey(t).getDay() + 6) % 7;
    var start = addDays(t, -dow + state.weekOffset * 7), out = [];
    for (var i = 0; i < 7; i++) out.push(addDays(start, i));
    return out;
  }

  function slotStatus(dk, h) {
    var now = studioNow();
    if (dk < now.date) return 'past';
    if (dk === now.date && (h + 1) * 60 <= now.minutes) return 'past';   // админ: можно и текущий час
    if (daysBetween(now.date, dk) > 366) return 'past';
    var busy = state.busy[dk];
    if (!busy) return 'past';                           // расписание ещё не загрузилось
    if (busy.indexOf(h) > -1) return 'busy';
    return h >= CONFIG.peakFrom ? 'peak' : 'day';
  }


  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) { var e = new Error(data.message || 'Ошибка ' + res.status); e.status = res.status; e.data = data; throw e; }
        return data;
      });
    });
  }

  function loadWeek() {
    var days = weekDays();
    state.loading = true; renderCalendar();
    return api('/api/slots?from=' + days[0] + '&to=' + days[6]).then(function (r) {
      Object.keys(r.busy).forEach(function (d) { state.busy[d] = r.busy[d]; });
      state.failed = false;
      // выбранное время могли занять другие клиенты: такие блоки снимаем
      var lost = false;
      Object.keys(state.picks).forEach(function (d) {
        var busy = state.busy[d]; if (!busy) return;
        var keep = state.picks[d].filter(function (h) { return busy.indexOf(h) < 0; });
        if (keep.length !== state.picks[d].length) {
          lost = true;
          // снимаем блок целиком
          var bad = state.picks[d].filter(function (h) { return busy.indexOf(h) > -1; }).map(function (h) { return h - (h - CONFIG.openHour) % slotH(); });
          keep = state.picks[d].filter(function (h) { return bad.indexOf(h - (h - CONFIG.openHour) % slotH()) < 0; });
          if (keep.length) state.picks[d] = keep; else delete state.picks[d];
        }
      });
      if (lost) $('selNote').textContent = 'Часть выбранного времени только что заняли, мы её сняли.';
    }).catch(function () {
      state.failed = true;
    }).then(function () {
      state.loading = false; $('calError').hidden = !state.failed; render();
    });
  }

  // ---------- выбор часов ----------
  function isPicked(dk, h) { return !!state.picks[dk] && state.picks[dk].indexOf(h) > -1; }

  /** Выбор → список промежутков: по дням, часы подряд */
  function pickedRanges() {
    var out = [];
    Object.keys(state.picks).sort().forEach(function (d) {
      var hs = state.picks[d].slice().sort(function (x, y) { return x - y; }), run = [];
      hs.forEach(function (h) {
        if (run.length && h !== run[run.length - 1] + 1) { out.push({ date: d, hours: run }); run = []; }
        run.push(h);
      });
      if (run.length) out.push({ date: d, hours: run });
    });
    return out;
  }

  function toggle(dk, h) {
    var note = $('selNote'), blk = blockHours(h), cur = (state.picks[dk] || []).slice();
    note.textContent = '';
    if (isPicked(dk, h)) {
      cur = cur.filter(function (x) { return blk.indexOf(x) < 0; });
      if (cur.length) state.picks[dk] = cur; else delete state.picks[dk];
      return;
    }
    var before = JSON.stringify(state.picks);
    state.picks[dk] = cur.concat(blk).sort(function (x, y) { return x - y; });
    var ranges = pickedRanges();
    var tooLong = false;                  // админ: без лимита часов подряд
    var tooMany = ranges.length > 60;
    if (tooLong || tooMany) {
      state.picks = JSON.parse(before);
      note.textContent = tooLong ? 'Подряд в один день можно взять не больше ' + CONFIG.maxHours + ' часов.'
        : 'За одну бронь не больше 60 промежутков.';
    }
  }

  function clearPicks() { state.picks = {}; $('selNote').textContent = ''; render(); }

  // ---------- отрисовка календаря ----------
  function slotButton(dk, h, withPrice) {
    var st = blockStatus(dk, h), n = slotH();
    var selected = isPicked(dk, h);
    var disabled = !selected && (st === 'busy' || st === 'past');
    var p = blockPrice(h), date = dateFromKey(dk), range = pad(h) + ':00–' + pad(h + n) + ':00';
    var label = fmtLong.format(date) + ', ' + range + ', ' +
      (st === 'busy' ? 'занято' : st === 'past' ? 'недоступно' : p + ' рублей' + (selected ? ', выбрано' : ', свободно'));
    var inner = withPrice
      ? '<span>' + range + '</span><span class="p-val">' + (st === 'busy' ? 'занято' : st === 'past' ? '—' : money(p)) + '</span>'
      : (st === 'busy' || st === 'past' ? '' : num(p));
    return '<button type="button" class="slot ' + (selected ? 'sel' : st) + '" data-date="' + dk + '" data-hour="' + h + '"' +
      (disabled ? ' disabled' : '') + ' aria-label="' + label + '"' + (disabled ? '' : ' aria-pressed="' + selected + '"') + '>' + inner + '</button>';
  }

  function weekLabel(days) {
    var a = dateFromKey(days[0]), b = dateFromKey(days[6]);
    if (a.getMonth() === b.getMonth()) return a.getDate() + '–' + fmtMonthYear.format(b);
    return fmtShort.format(a) + ' – ' + fmtShort.format(b) + ' ' + b.getFullYear();
  }

  function renderCalendar() {
    var ae = document.activeElement, focusKey = null;
    if (ae && ae.dataset && ae.dataset.date) focusKey = { c: ae.closest('#weekGrid') ? 'weekGrid' : 'slotList', d: ae.dataset.date, h: ae.dataset.hour };

    var days = weekDays(), today = studioNow().date;
    $('weekLabel').textContent = weekLabel(days);
    $('prevWeek').disabled = state.weekOffset <= 0;
    $('nextWeek').disabled = state.weekOffset >= MAX_WEEK;
    $('weekGrid').setAttribute('aria-busy', String(state.loading));
    $('slotList').setAttribute('aria-busy', String(state.loading));

    // ночь свёрнута, пока её не раскрыли или пока в ней нет выбранных часов
    var hasNight = CONFIG.openHour < NIGHT_END;
    var nightPicked = days.some(function (d) { return (state.picks[d] || []).some(function (h) { return h < NIGHT_END; }); });
    var showNight = !hasNight || state.showNight || nightPicked;
    var nightBtn = function () {
      if (!hasNight || nightPicked) return '';
      return '<button type="button" class="night-toggle" data-night aria-expanded="' + showNight + '">' +
        (showNight ? 'Свернуть ночные часы' : 'Ночные часы ' + pad(CONFIG.openHour) + ':00–' + pad(NIGHT_END) + ':00') +
        '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>';
    };
    var g = '<div></div>';
    days.forEach(function (d, i) {
      g += '<div class="wk-day' + (d === today ? ' today' : '') + '"><b>' + WD[i] + '</b><span>' + dateFromKey(d).getDate() + '</span></div>';
    });
    g += nightBtn();
    for (var h = CONFIG.openHour; h < CONFIG.closeHour; h += slotH()) {
      if (!showNight && h < NIGHT_END) continue;
      g += '<div class="wk-time">' + pad(h) + '–' + pad(h + slotH()) + '</div>';
      days.forEach(function (d) { g += slotButton(d, h, false); });
    }
    $('weekGrid').innerHTML = g;

    if (!state.day || days.indexOf(state.day) < 0) state.day = days.filter(function (d) { return d >= today; })[0] || days[0];
    var tabs = '';
    days.forEach(function (d, i) {
      var closed = d < today || daysBetween(today, d) > 366;
      tabs += '<button type="button" role="tab" class="daytab' + (state.picks[d] ? ' has-pick' : '') + '" data-day="' + d + '" aria-selected="' + (d === state.day) + '"' + (closed ? ' disabled' : '') +
        ' aria-label="' + fmtLong.format(dateFromKey(d)) + '"><b>' + WD[i] + '</b><span>' + dateFromKey(d).getDate() + '</span></button>';
    });
    $('dayTabs').innerHTML = tabs;
    var list = nightBtn();
    for (var hh = CONFIG.openHour; hh < CONFIG.closeHour; hh += slotH()) { if (showNight || hh >= NIGHT_END) list += slotButton(state.day, hh, true); }
    $('slotList').innerHTML = list;

    if (focusKey) {
      var el = $(focusKey.c).querySelector('[data-date="' + focusKey.d + '"][data-hour="' + focusKey.h + '"]');
      if (el && !el.disabled) el.focus({ preventScroll: true });
    }
  }

  function totals(hours) {
    var nd = hours.filter(function (h) { return h < CONFIG.peakFrom; }).length, np = hours.length - nd;
    return { nd: nd, np: np, total: nd * CONFIG.priceDay + np * CONFIG.pricePeak };
  }


  function renderSummary() {
    var ranges = pickedRanges(), has = ranges.length > 0;
    $('summaryEmpty').hidden = has;
    $('addForm').hidden = !has;
    if (!has) return;
    var all = [], lines = '';
    ranges.forEach(function (r) { all = all.concat(r.hours); });
    var t = totals(all);
    if (ranges.length === 1) {
      var r0 = ranges[0], min = r0.hours[0], max = r0.hours[r0.hours.length - 1];
      $('chosenDate').textContent = fmtLong.format(dateFromKey(r0.date));
      $('chosenTime').textContent = pad(min) + ':00–' + pad(max + 1) + ':00';
      if (t.nd) lines += '<li><span>' + t.nd + ' ' + plural(t.nd, ['час', 'часа', 'часов']) + ' × ' + money(CONFIG.priceDay) + '</span><span>' + money(t.nd * CONFIG.priceDay) + '</span></li>';
      if (t.np) lines += '<li><span>' + t.np + ' ' + plural(t.np, ['час', 'часа', 'часов']) + ' × ' + money(CONFIG.pricePeak) + '</span><span>' + money(t.np * CONFIG.pricePeak) + '</span></li>';
    } else {
      var days = Object.keys(state.picks).length;
      $('chosenDate').textContent = ranges.length + ' ' + plural(ranges.length, ['промежуток', 'промежутка', 'промежутков']) +
        (days > 1 ? ' в ' + days + ' ' + plural(days, ['день', 'дня', 'дней']) : '');
      $('chosenTime').textContent = all.length + ' ' + plural(all.length, ['час', 'часа', 'часов']);
      ranges.forEach(function (r) {
        var a = r.hours[0], z = r.hours[r.hours.length - 1];
        lines += '<li class="range"><span>' + fmtShort.format(dateFromKey(r.date)) + ' · ' + pad(a) + ':00–' + pad(z + 1) + ':00</span><span>' + money(totals(r.hours).total) + '</span></li>';
      });
    }
    lines += '<li class="clear-line"><button type="button" class="link-btn" id="clearPicks">Очистить выбор</button></li>';
    $('chosenLines').innerHTML = lines;
    $('chosenTotal').textContent = money(t.total);
    $('clearPicks').onclick = clearPicks;
  }

  var onChange = function () {};
  function render() { renderCalendar(); renderSummary(); onChange(); }
  function onSlotClick(e) {
    var b = e.target.closest('.slot'); if (!b || b.disabled) return;
    toggle(b.dataset.date, +b.dataset.hour);
    render();
  }
  function bind() {
    $('weekGrid').addEventListener('click', onSlotClick);
    $('slotList').addEventListener('click', onSlotClick);
    ['weekGrid', 'slotList'].forEach(function (id) {
      $(id).addEventListener('click', function (e) {
        if (!e.target.closest('[data-night]')) return;
        state.showNight = !state.showNight; renderCalendar();
        var t = $(id).querySelector('[data-night]'); if (t) t.focus({ preventScroll: true });
      });
    });
    $('dayTabs').addEventListener('click', function (e) {
      var t = e.target.closest('.daytab'); if (!t || t.disabled) return;
      state.day = t.dataset.day; render();
    });
    $('prevWeek').addEventListener('click', function () { if (state.weekOffset > 0) { state.weekOffset--; state.day = null; loadWeek(); } });
    $('nextWeek').addEventListener('click', function () { if (state.weekOffset < MAX_WEEK) { state.weekOffset++; state.day = null; loadWeek(); } });
    $('calRetry').addEventListener('click', function () { loadWeek(); });
  }

  var bound = false;
  /** cfg — ответ /api/config; opts.onChange — вызывается после каждого изменения выбора */
  function init(cfg, opts) {
    CONFIG = cfg;
    clock = { date: cfg.today, minutes: cfg.nowMinutes, at: Date.now() };
    onChange = (opts && opts.onChange) || onChange;
    if (!bound) { bind(); bound = true; }
    return loadWeek();
  }

  return {
    init: init, reload: function () { return loadWeek(); }, ranges: pickedRanges, clear: clearPicks, totals: totals,
    money: money, plural: plural, fmtShort: fmtShort, dateFromKey: dateFromKey, pad: pad,
  };
})();
