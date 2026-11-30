/* Админка /admin: вход по паролю, новая бронь через календарь (как на главной), список броней,
   утвердить неоплаченную и снять бронь. Календарь — public/js/admin-calendar.js, сервер — server/admin.js */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var state = { from: '', days: 7, today: '', data: null, code: null, calReady: false };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₽'; }
  function hh(h) { return (h < 10 ? '0' : '') + h + ':00'; }
  function addDays(key, n) {
    var p = key.split('-').map(Number), d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
    return d.toISOString().slice(0, 10);
  }

  function api(method, path, body) {
    return fetch(path, {
      method: method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.message || 'Ошибка ' + r.status); e.status = r.status; e.fields = j.fields; throw e; }
        return j;
      });
    });
  }

  function show(view) {
    $('loginView').hidden = view !== 'login';
    $('mainView').hidden = view !== 'main';
  }
  function say(text, ok) { var m = $('msg'); m.className = 'msg ' + (ok ? 'ok' : 'bad'); m.textContent = text || ''; }

  /* ---------- вход ---------- */
  $('loginForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = e.target.querySelector('button'); btn.disabled = true; $('pwErr').textContent = '';
    api('POST', '/api/admin/login', { password: $('pw').value }).then(function () {
      $('pw').value = ''; start();
    }).catch(function (err) {
      $('pwErr').textContent = err.message; $('pw').focus();
    }).then(function () { btn.disabled = false; });
  });
  $('logoutBtn').addEventListener('click', function () {
    api('POST', '/api/admin/logout').then(function () { show('login'); $('pw').focus(); });
  });

  /* ---------- календарь ---------- */
  function initCalendar() {
    return api('GET', '/api/config').then(function (cfg) {
      state.calReady = true;
      return window.AdminCal.init(cfg, { onChange: onPicks });
    });
  }
  function onPicks() {
    $('addErr').textContent = '';
  }
  $('aEmail').addEventListener('input', function () {
    var ok = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(this.value.trim());
    $('aNotify').disabled = !ok; if (!ok) $('aNotify').checked = false;
  });

  $('addForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var ranges = window.AdminCal.ranges().map(function (r) { return { date: r.date, hours: r.hours }; });
    if (!ranges.length) { $('addErr').textContent = 'Выберите время в календаре'; return; }
    if ($('aName').value.trim().length < 2) { $('aNameErr').textContent = 'Введите имя клиента'; $('aName').focus(); return; }
    $('aNameErr').textContent = '';
    var btn = $('addSubmit'); btn.disabled = true; $('addErr').textContent = '';
    var body = {
      ranges: ranges,
      name: $('aName').value, phone: $('aPhone').value, email: $('aEmail').value, note: $('aNote').value,
      total: $('aTotal').value === '' ? null : Number($('aTotal').value),
      paid: $('aPaid').checked, notifyClient: $('aNotify').checked,
    };
    api('POST', '/api/admin/bookings', body).then(function (r) {
      say('Бронь ' + r.code + ' добавлена: ' + r.whenLabel + ', ' + money(r.total) + '.', true);
      ['aName', 'aPhone', 'aEmail', 'aNote', 'aTotal'].forEach(function (id) { $(id).value = ''; });
      $('aPaid').checked = false; $('aNotify').checked = false; $('aNotify').disabled = true;
      window.AdminCal.clear();
      window.AdminCal.reload();
      loadList();
      $('msg').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }).catch(function (err) {
      $('addErr').textContent = err.message;
      if (err.status === 409) window.AdminCal.reload();
      if (err.status === 401) show('login');
    }).then(function () { btn.disabled = false; });
  });

  /* ---------- список ---------- */
  function loadList() {
    var q = '?days=' + state.days + (state.from ? '&from=' + state.from : '');
    $('listBox').setAttribute('aria-busy', 'true');
    return api('GET', '/api/admin/bookings' + q).then(function (d) {
      state.data = d; state.from = d.from; state.today = d.today;
      $('fromDate').value = d.from;
      renderList();
    }).catch(function (err) {
      if (err.status === 401) { show('login'); $('pw').focus(); return; }
      if (err.status === 404) { show('login'); $('pwErr').textContent = err.message; return; }
      say(err.message, false);
    }).then(function () { $('listBox').setAttribute('aria-busy', 'false'); });
  }

  function ranges(hours) {
    var out = [], s = null, prev = null;
    hours.forEach(function (h) {
      if (s === null) { s = h; } else if (h !== prev + 1) { out.push([s, prev]); s = h; }
      prev = h;
    });
    if (s !== null) out.push([s, prev]);
    return out;
  }

  function canApprove(b) { return !b.sub && (b.status === 'pending' || b.status === 'hold'); }

  function renderList() {
    var html = '';
    state.data.dates.forEach(function (day) {
      var label = day.label + (day.date === state.today ? ' · сегодня' : '');
      html += '<section class="adm-day"><h3>' + esc(label) + '</h3>';
      if (!day.bookings.length && !day.other.length) html += '<p class="adm-day-empty">Броней нет</p>';
      day.bookings.forEach(function (b) {
        var tags = '<span class="tag ' + esc(b.status) + '">' + esc(b.statusLabel) + '</span>';
        if (b.sub) tags += '<span class="tag">каждую неделю</span>';
        if (b.byAdmin) tags += '<span class="tag">добавлена в админке</span>';
        if (b.parts > 1) tags += '<span class="tag">часть ' + esc(b.part) + '</span>';
        var meta = [];
        if (b.phone) meta.push('<a href="tel:' + esc(b.phone.replace(/[^\d+]/g, '')) + '">' + esc(b.phone) + '</a>');
        if (b.email) meta.push('<a href="mailto:' + esc(b.email) + '">' + esc(b.email) + '</a>');
        if (b.purpose) meta.push(esc(b.purpose) + (b.people ? ', ' + esc(b.people) + ' чел.' : ''));
        meta.push('код ' + esc(b.code));
        var actions = (canApprove(b) ? '<button class="btn btn-sm" type="button" data-approve="' + esc(b.code) + '">Утвердить</button>' : '') +
          '<button class="btn btn-sm btn-danger" type="button" data-cancel="' + esc(b.code) + '">Снять</button>';
        html += '<article class="bk"><div class="bk-time">' + esc(b.timeLabel) + '</div>' +
          '<div class="bk-who"><div class="bk-name">' + esc(b.name || 'Без имени') + '</div>' +
          '<div class="bk-meta">' + meta.map(function (m) { return '<span>' + m + '</span>'; }).join('') + '</div>' +
          '<div class="bk-tags">' + tags + '</div></div>' +
          '<div class="bk-side"><span class="bk-sum">' + money(b.total) + '</span>' + actions + '</div></article>';
      });
      ranges(day.other).forEach(function (r) {
        html += '<div class="bk other"><div class="bk-time">' + hh(r[0]) + '–' + hh(r[1] + 1) + '</div>' +
          '<div>Занято событием, которое добавили прямо в календарь. Снять можно только там.</div></div>';
      });
      html += '</section>';
    });
    $('listBox').innerHTML = html;
  }

  $('fromDate').addEventListener('change', function () { if (this.value) { state.from = this.value; loadList(); } });
  $('days').addEventListener('change', function () { state.days = Number(this.value); loadList(); });
  $('prevBtn').addEventListener('click', function () { state.from = addDays(state.from, -state.days); loadList(); });
  $('nextBtn').addEventListener('click', function () { state.from = addDays(state.from, state.days); loadList(); });
  $('todayBtn').addEventListener('click', function () { state.from = ''; loadList(); });

  /* ---------- окна ---------- */
  document.querySelectorAll('dialog [data-close]').forEach(function (b) {
    b.addEventListener('click', function () { b.closest('dialog').close(); });
  });
  function findBooking(code) {
    var found = [];
    state.data.dates.forEach(function (d) { d.bookings.forEach(function (b) { if (b.code === code) found.push(b); }); });
    return found;
  }
  function about(b) {
    var t = 'Бронь ' + b.code + ': ' + (b.name || 'без имени') + ', ' + b.date.split('-').reverse().join('.') + ' ' + b.timeLabel + ', ' + money(b.orderTotal) + '.';
    if (b.parts > 1) t += ' В брони ' + b.parts + ' промежутка, действие касается всех.';
    return t;
  }
  function afterChange() { loadList(); if (state.calReady) window.AdminCal.reload(); }

  $('listBox').addEventListener('click', function (e) {
    var ap = e.target.closest('[data-approve]'), cn = e.target.closest('[data-cancel]');
    var btn = ap || cn; if (!btn) return;
    var code = btn.getAttribute(ap ? 'data-approve' : 'data-cancel'), b = findBooking(code)[0];
    if (!b) return;
    state.code = code;
    if (ap) {
      $('approveForm').reset(); $('approveErr').textContent = '';
      var t = about(b);
      t += b.status === 'pending' ? ' Клиент ещё не оплатил онлайн, сайт снимет бронь, если оплаты не будет.' : ' Бронь добавлена без оплаты.';
      $('approveText').textContent = t;
      $('apHoldWrap').hidden = b.status !== 'pending';
      $('apNotifyWrap').hidden = !b.email;
      $('apNotifyHint').textContent = b.email ? 'Письмо придёт на ' + b.email : '';
      $('approveDlg').showModal();
      return;
    }
    $('cancelForm').reset(); $('cancelErr').textContent = '';
    var text = about(b);
    if (b.sub) text += ' Это занятие постоянной брони: снимется только оно, следующие недели останутся.';
    if (b.status === 'paid' && !b.refundable) text += ' Оплата была не через ЮKassa: если нужен возврат, верните деньги сами.';
    $('cancelText').textContent = text;
    $('refundWrap').hidden = !b.refundable;
    $('refundLabel').textContent = 'Вернуть ' + money(b.orderTotal) + ' клиенту через ЮKassa';
    $('cNotifyWrap').hidden = !b.email;
    $('cNotifyHint').textContent = b.email ? 'Письмо придёт на ' + b.email : '';
    $('cancelDlg').showModal();
  });

  $('approveForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('approveSubmit'), code = state.code; btn.disabled = true; $('approveErr').textContent = '';
    var paid = $('approveForm').querySelector('input[name="apMode"]:checked').value === 'paid';
    api('POST', '/api/admin/bookings/' + code + '/approve', { paid: paid, notifyClient: $('apNotify').checked }).then(function () {
      $('approveDlg').close();
      say('Бронь ' + code + ' утверждена: ' + (paid ? 'оплачено.' : 'без оплаты, сама не снимется.'), true);
      afterChange();
    }).catch(function (err) {
      $('approveErr').textContent = err.message;
    }).then(function () { btn.disabled = false; });
  });

  $('cancelForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('cancelSubmit'), code = state.code; btn.disabled = true; $('cancelErr').textContent = '';
    api('POST', '/api/admin/bookings/' + code + '/cancel', { refund: $('cRefund').checked, notifyClient: $('cNotify').checked }).then(function (r) {
      $('cancelDlg').close();
      say('Бронь ' + code + ' снята' + (r.refunded ? ', ' + money(r.refunded) + ' возвращено клиенту.' : '.'), true);
      afterChange();
    }).catch(function (err) {
      $('cancelErr').textContent = err.message;
    }).then(function () { btn.disabled = false; });
  });

  /* ---------- старт ---------- */
  function start() {
    return loadList().then(function () {
      if ($('loginView').hidden === false && state.data === null) return;
      show('main');
      if (!state.calReady) initCalendar().catch(function () { /* ошибку покажет сам календарь */ });
    });
  }
  start();
})();
