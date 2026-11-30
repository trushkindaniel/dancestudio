'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { loadDotEnv, buildConfig, root } = require('./config');

loadDotEnv(path.join(root, '.env'));

const { createCalendar } = require('./calendar');
const { createNotifier } = require('./notify');
const { createBookingService } = require('./booking');
const { createPayments } = require('./payments');
const { createApp } = require('./app');
const { createJsonStore } = require('./store');
const { createSubscriptionService } = require('./subscriptions');
const { createAuthService, loadSecret } = require('./auth');
const { createAdminService } = require('./admin');
const { seedDemoBusy } = require('./seed');

// Сервер должен работать в одном экземпляре: защита от двойной брони и лимиты живут в памяти процесса.
// Второй запуск (в том числе кластерный режим pm2) останавливаем сразу.
const LOCK = path.join(root, 'run', 'server.lock');
function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  try {
    fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const pid = Number(fs.readFileSync(LOCK, 'utf8'));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (err) { alive = err.code === 'EPERM'; }
    if (alive && pid !== process.pid) throw new Error(`уже запущен другой экземпляр (pid ${pid}). Сервер должен работать в одном экземпляре.`);
    fs.writeFileSync(LOCK, String(process.pid)); // файл остался от упавшего процесса
  }
  process.on('exit', () => {
    try { if (fs.readFileSync(LOCK, 'utf8') === String(process.pid)) fs.rmSync(LOCK); } catch {}
  });
}

async function main() {
  const cfg = buildConfig();
  acquireLock();
  const calendar = createCalendar(cfg);
  const notify = createNotifier(cfg);
  const payments = createPayments(cfg);
  const booking = createBookingService({ calendar, cfg, notify, payments });
  // постоянная бронь с автосписанием: включается SUBSCRIPTIONS=1, когда в ЮKassa подключены автоплатежи
  const subsStore = createJsonStore(cfg.subscriptions.file);
  const subs = createSubscriptionService({ calendar, cfg, notify, payments, booking, store: subsStore });
  booking.setSubscriptions(cfg.subscriptions.enabled ? subs : null, subs.hooks);
  if (payments && payments.provider === 'fake') console.log('[dev] Оплата: имитация ЮKassa, деньги не списываются.');

  if (cfg.calendarDriver === 'memory') {
    const n = await seedDemoBusy(calendar, cfg);
    console.log(`[dev] Календарь в памяти, добавлено демо-занятых часов: ${n}. Настоящий Google не подключён.`);
  }

  const auth = createAuthService({ cfg, secret: loadSecret(cfg), accounts: createJsonStore(cfg.auth.accountsFile), notify, calendar, booking, subsStore });
  const admin = createAdminService({ cfg, secret: loadSecret(cfg), calendar, booking, payments, subs, notify });
  if (!admin.enabled) console.log('[admin] Админка выключена: задайте ADMIN_PASSWORD в .env (не короче 10 символов).');
  const server = createApp({ cfg, booking, calendar, payments, subs, auth, admin, trustProxy: process.env.TRUST_PROXY === '1' });

  const runSweep = () => booking.sweep()
    .then((r) => { if (r.paid || r.expired || r.errors) console.log('[sweep]', r); })
    .catch((e) => console.error('[sweep] сбой:', e.message))
    .then(() => subs.tick())
    .then((r) => { if (r && r.errors) console.log('[sub]', r); })
    .catch((e) => console.error('[sub] сбой:', e.message));
  const timer = setInterval(runSweep, cfg.sweepIntervalSec * 1000);
  timer.unref();
  runSweep();

  const onSocket = typeof cfg.port === 'string';
  if (onSocket) { try { fs.rmSync(cfg.port); } catch {} } // сокет мог остаться от прошлого запуска
  server.listen(cfg.port, () => {
    if (onSocket) fs.chmodSync(cfg.port, 0o666); // веб-сервер хостинга должен достучаться до сокета
    console.log(`Сайт: ${cfg.baseUrl.replace(/\/$/, '')}  (порт ${cfg.port}, календарь: ${cfg.calendarDriver}, оплата: ${cfg.payment.provider})`);
    if (process.send) process.send('ready'); // pm2 --wait-ready ждёт этого сигнала
  });

  const stop = () => { clearInterval(timer); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => { console.error('Не удалось запустить сервер:', e.message); process.exit(1); });
