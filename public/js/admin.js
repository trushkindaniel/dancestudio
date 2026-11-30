/* Админка /admin: вход по паролю, список броней, добавить и снять бронь. Сервер: server/admin.js */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var state = { from: '', days: 7, today: '', data: null, cancelCode: null };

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
      $('pw').value = ''; load();
    }).catch(function (err) {
      $('pwErr').textContent = err.message; $('pw').focus();
    }).then(function () { btn.disabled = false; });
  });
  $('logoutBtn').addEventListener('click', function () {
    api('POST', '/api/admin/logout').then(function () { show('login'); $('pw').focus(); });
  });

  /* ---------- список ---------- */
  function load() {
    var q = '?days=' + state.days + (state.from ? '&from=' + state.from : '');
    $('list').setAttribute('aria-busy', 'true');
    return api('GET', '/api/admin/bookings' + q).then(function (d) {
      state.data = d; state.from = d.from; state.today = d.today;
      $('fromDate').value = d.from;
      show('main'); render();
    }).catch(function (err) {
      if (err.status === 401) { show('login'); $('pw').focus(); return; }
      if (err.status === 404) { show('login'); $('pwErr').textContent = err.message; return; }
      show('main'); say(err.message, false);
    }).then(function () { $('list').setAttribute('aria-busy', 'false'); });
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

  function render() {
    var html = '';
    state.data.dates.forEach(function (day) {
      var label = day.label + (day.date === state.today ? ' · сегодня' : '');
      html += '<section class="day"><h2>' + esc(label) + '</h2>';
      if (!day.bookings.length && !day.other.length) html += '<p class="day-empty">Броней нет</p>';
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
        html += '<article class="bk"><div class="bk-time">' + esc(b.timeLabel) + '</div>' +
          '<div class="bk-who"><div class="bk-name">' + esc(b.name || 'Без имени') + '</div>' +
          '<div class="bk-meta">' + meta.map(function (m) { return '<span>' + m + '</span>'; }).join('') + '</div>' +
          '<div class="bk-tags">' + tags + '</div></div>' +
          '<div class="bk-side"><span class="bk-sum">' + money(b.total) + '</span>' +
          '<button class="btn btn-sm btn-danger" type="button" data-cancel="' + esc(b.code) + '" data-id="' + esc(b.id) + '">Снять</button></div></article>';
      });
      ranges(day.other).forEach(function (r) {
        html += '<div class="bk other"><div class="bk-time">' + hh(r[0]) + '–' + hh(r[1] + 1) + '</div>' +
          '<div>Занято событием, которое добавили прямо в календарь. Снять можно только там.</div></div>';
      });
      html += '</section>';
    });
    $('list').innerHTML = html;
  }

  $('fromDate').addEventListener('change', function () { if (this.value) { state.from = this.value; load(); } });
  $('days').addEventListener('change', function () { state.days = Number(this.value); load(); });
  $('prevBtn').addEventListener('click', function () { state.from = addDays(state.from, -state.days); load(); });
  $('nextBtn').addEventListener('click', function () { state.from = addDays(state.from, state.days); load(); });
  $('todayBtn').addEventListener('click', function () { state.from = ''; load(); });

  /* ---------- окна ---------- */
  document.querySelectorAll('dialog [data-close]').forEach(function (b) {
    b.addEventListener('click', function () { b.closest('dialog').close(); });
  });

  /* ---------- добавить ---------- */
  function fillHours() {
    var f = $('aFrom'), t = $('aTo'), fv = Number(f.value), tv = Number(t.value), i, o = '';
    if (!f.options.length) {
      for (i = 0; i < 24; i++) o += '<option value="' + i + '">' + hh(i) + '</option>';
      f.innerHTML = o; fv = state.data ? state.data.openHour : 9; f.value = fv; tv = fv + 1;
    }
    o = '';
    for (i = fv + 1; i <= 24; i++) o += '<option value="' + i + '">' + (i === 24 ? '24:00' : hh(i)) + '</option>';
    t.innerHTML = o;
    t.value = tv > fv ? tv : fv + 1;
  }
  $('aFrom').addEventListener('change', fillHours);
  $('aEmail').addEventListener('input', function () {
    var ok = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(this.value.trim());
    $('aNotify').disabled = !ok; if (!ok) $('aNotify').checked = false;
  });

  $('addBtn').addEventListener('click', function () {
    $('addForm').reset(); $('addErr').textContent = ''; $('aHoursErr').textContent = ''; $('aNotify').disabled = true;
    $('aDate').value = state.from && state.from >= state.today ? state.from : state.today;
    $('aDate').min = state.today;
    $('aFrom').innerHTML = ''; fillHours();
    $('addDlg').showModal(); $('aName').focus();
  });

  $('addForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('addSubmit'); btn.disabled = true; $('addErr').textContent = ''; $('aHoursErr').textContent = '';
    var body = {
      date: $('aDate').value, from: Number($('aFrom').value), to: Number($('aTo').value),
      name: $('aName').value, phone: $('aPhone').value, email: $('aEmail').value, note: $('aNote').value,
      total: $('aTotal').value === '' ? null : Number($('aTotal').value),
      paid: $('aPaid').checked, notifyClient: $('aNotify').checked,
    };
    api('POST', '/api/admin/bookings', body).then(function (r) {
      $('addDlg').close();
      say('Бронь ' + r.code + ' добавлена: ' + r.whenLabel + ', ' + money(r.total) + '.', true);
      state.from = state.from || body.date;
      return load();
    }).catch(function (err) {
      if (err.fields && err.fields.hours) $('aHoursErr').textContent = err.fields.hours;
      $('addErr').textContent = err.message;
    }).then(function () { btn.disabled = false; });
  });

  /* ---------- снять ---------- */
  function findBooking(code) {
    var found = [];
    state.data.dates.forEach(function (d) { d.bookings.forEach(function (b) { if (b.code === code) found.push(b); }); });
    return found;
  }

  $('list').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-cancel]'); if (!btn) return;
    var code = btn.getAttribute('data-cancel'), parts = findBooking(code), b = parts[0];
    if (!b) return;
    state.cancelCode = code;
    $('cancelForm').reset(); $('cancelErr').textContent = '';
    var text = 'Бронь ' + code + ': ' + (b.name || 'без имени') + ', ' + b.date.split('-').reverse().join('.') + ' ' + b.timeLabel + '.';
    if (b.parts > 1) text += ' В брони ' + b.parts + ' промежутка: снимутся все.';
    if (b.sub) text += ' Это занятие постоянной брони: снимется только оно, следующие недели останутся.';
    if (b.status === 'paid' && !b.refundable) text += ' Оплата была не через ЮKassa: если нужен возврат, верните деньги сами.';
    $('cancelText').textContent = text;
    $('refundWrap').hidden = !b.refundable;
    $('refundLabel').textContent = 'Вернуть ' + money(b.orderTotal) + ' клиенту через ЮKassa';
    $('cNotifyWrap').hidden = !b.email;
    $('cNotifyHint').textContent = b.email ? 'Письмо придёт на ' + b.email : '';
    $('cancelDlg').showModal();
  });

  $('cancelForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('cancelSubmit'), code = state.cancelCode; btn.disabled = true; $('cancelErr').textContent = '';
    api('POST', '/api/admin/bookings/' + code + '/cancel', { refund: $('cRefund').checked, notifyClient: $('cNotify').checked }).then(function (r) {
      $('cancelDlg').close();
      say('Бронь ' + code + ' снята' + (r.refunded ? ', ' + money(r.refunded) + ' возвращено клиенту.' : '.'), true);
      return load();
    }).catch(function (err) {
      $('cancelErr').textContent = err.message;
    }).then(function () { btn.disabled = false; });
  });

  load();
})();
