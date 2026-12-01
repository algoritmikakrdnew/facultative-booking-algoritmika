// Вход в backoffice через браузер на сервере. Куратор видит картинку страницы входа на сайте
// (CDP Page.startScreencast) и сам вводит логин, пароль, капчу и код из почты — сервер лишь пересылает
// клики и нажатия клавиш в браузер (Input.dispatchMouseEvent / insertText / dispatchKeyEvent).
// Пароль нигде не сохраняется и не пишется в журнал. Когда адрес уходит с /auth/ на backoffice,
// сохраняем куки и закрываем браузер. Браузер живёт только на время входа.
import { BO_ORIGIN, checkSession, saveSession } from './attendance.mjs';

const LOGIN_URL = `${BO_ORIGIN}/auth/v3/login`;
const IDLE_MS = 10 * 60_000;       // закрыть после 10 минут без действий
const MAX_MS = 20 * 60_000;        // и в любом случае через 20 минут
const VIEWPORT = { width: 1024, height: 720 };
// Флаги экономии памяти для слабого сервера (1 ГБ ОЗУ, 1 ядро).
const CHROMIUM_ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
  '--disable-component-update', '--disable-default-apps', '--disable-sync', '--no-first-run', '--mute-audio', '--renderer-process-limit=1',
  '--disable-features=Translate,MediaRouter,OptimizationHints,site-per-process', '--js-flags=--max-old-space-size=192'];

const KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Backspace: { code: 'Backspace', keyCode: 8 }, Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 }, Delete: { code: 'Delete', keyCode: 46 }, ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 },
};

let session = null;
let lastResult = null; // { status: 'done'|'closed'|'error', message, at }

export function loginState() {
  if (!session) return { active: false, last: lastResult };
  return { active: true, status: session.status, message: session.message, seq: session.frame?.seq || 0,
    idleSeconds: Math.round((Date.now() - session.lastActivity) / 1000), width: VIEWPORT.width, height: VIEWPORT.height };
}

async function close(status, message) {
  const s = session;
  if (!s) return;
  session = null;
  lastResult = { status, message, at: new Date().toISOString() };
  clearInterval(s.timer);
  s.waiters.splice(0).forEach(wake => wake());
  try { await s.browser?.close(); } catch {}
}

export async function stopLogin() { await close('closed', 'Окно входа закрыто'); }

// Разрешённые адреса для браузера окна входа: сам backoffice и Яндекс SmartCaptcha (капча на странице входа).
// Всё остальное (счётчики, виджеты и т. п.) не загружаем — меньше памяти и лишних обращений.
const ALLOWED_HOST = /(^|\.)algoritmika\.org$|^smartcaptcha\.yandexcloud\.net$|^yastatic\.net$/i;

export async function startLogin() {
  if (session) return loginState();
  // Сессию занимаем сразу, до первого await: второй быстрый запрос получит уже идущий запуск, а не второй Chromium.
  const s = session = { status: 'starting', message: 'Запускаем браузер…', frame: null, waiters: [], lastActivity: Date.now(), startedAt: Date.now(), checking: false };
  const stillMine = async () => {
    if (session === s) return;
    try { await s.browser?.close(); } catch {}
    throw new Error('Окно входа закрыто');
  };
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    await close('error', 'На сервере не установлен Playwright. См. README: npm ci и npx playwright install chromium.');
    throw new Error(lastResult.message);
  }
  try {
    await stillMine();
    s.browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
    await stillMine();
    // Если Chromium упал (например, не хватило памяти) — сразу закрываем окно входа, а не ждём 10 минут.
    s.browser.on('disconnected', () => { if (session === s) close('error', 'Браузер на сервере неожиданно закрылся. Попробуйте ещё раз.').catch(() => {}); });
    s.context = await s.browser.newContext({ viewport: VIEWPORT, locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
    await s.context.route('**/*', route => {
      let host = '';
      try { host = new URL(route.request().url()).hostname; } catch {}
      return (ALLOWED_HOST.test(host) ? route.continue() : route.abort('blockedbyclient')).catch(() => {});
    });
    s.page = await s.context.newPage();
    // Новые вкладки (если сайт откроет) закрываем — показываем только основное окно.
    s.context.on('page', async page => { if (session === s && page !== s.page) { try { await page.close(); } catch {} } });
    s.cdp = await s.context.newCDPSession(s.page);
    s.cdp.on('Page.screencastFrame', ({ data, sessionId, metadata }) => {
      s.frame = { seq: (s.frame?.seq || 0) + 1, data, width: metadata?.deviceWidth || VIEWPORT.width, height: metadata?.deviceHeight || VIEWPORT.height };
      s.cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      s.waiters.splice(0).forEach(wake => wake());
    });
    await s.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height, everyNthFrame: 1 });
    await stillMine();
    s.status = 'ready';
    s.message = 'Войдите в backoffice: логин, пароль, при необходимости капча и код из почты.';
    s.page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => { if (session === s) s.message = 'Страница входа загружается медленно — подождите или нажмите «Обновить страницу».'; });
    s.timer = setInterval(() => watch(s).catch(error => console.error('Backoffice login: ошибка проверки:', String(error?.message).split('\n')[0])), 1500);
  } catch (error) {
    if (session !== s) throw new Error(lastResult?.message || 'Окно входа закрыто');
    console.error('Backoffice login: не удалось запустить браузер:', String(error.message).split('\n')[0]);
    await close('error', 'Не удалось запустить браузер на сервере. Проверьте установку Chromium (см. README).');
    throw new Error(lastResult.message);
  }
  return loginState();
}

async function watch(s) {
  if (session !== s || s.checking) return;
  const now = Date.now();
  if (now - s.lastActivity > IDLE_MS) return close('closed', 'Окно входа закрыто: 10 минут без действий.');
  if (now - s.startedAt > MAX_MS) return close('closed', 'Окно входа закрыто: прошло 20 минут.');
  let url;
  try { url = new URL(s.page.url()); } catch { return; }
  if (url.origin !== BO_ORIGIN || url.pathname.startsWith('/auth')) return;
  // Адрес ушёл со страницы входа — проверяем, что сессия действительно работает, и сохраняем куки.
  s.checking = true;
  try {
    const cookies = await s.context.cookies(BO_ORIGIN);
    const userAgent = await s.page.evaluate(() => navigator.userAgent).catch(() => '');
    const check = await checkSession(cookies, userAgent);
    if (session !== s) return;
    if (!check.ok) { s.message = 'Вход ещё не завершён…'; return; }
    saveSession({ cookies, userAgent, account: check.account });
    console.log('Backoffice login: вход выполнен, куки сохранены');
    await close('done', check.account ? `Подключено: ${check.account}` : 'Подключено');
  } catch (error) {
    console.error('Backoffice login: ошибка проверки входа:', error.message.split('\n')[0]);
  } finally {
    s.checking = false;
  }
}

// Ждём кадр новее after (long-poll до 15 секунд).
export async function nextFrame(after) {
  const s = session;
  if (!s) return null;
  if (!(s.frame && s.frame.seq > after)) {
    await new Promise(resolve => { const t = setTimeout(resolve, 15_000); s.waiters.push(() => { clearTimeout(t); resolve(); }); });
  }
  return session === s && s.frame && s.frame.seq > after ? s.frame : null;
}

// Действие пользователя: координаты x, y — доли от ширины/высоты картинки (0..1).
export async function sendInput(event) {
  const s = session;
  if (!s || s.status !== 'ready') throw new Error('Окно входа не открыто');
  s.lastActivity = Date.now();
  const px = v => Math.max(0, Math.min(1, Number(v) || 0));
  const x = px(event.x) * VIEWPORT.width, y = px(event.y) * VIEWPORT.height;
  const mouse = (type, extra = {}) => s.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'none', ...extra });
  switch (event.type) {
    case 'click':
      await mouse('mouseMoved');
      await mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
      return;
    case 'wheel':
      await mouse('mouseWheel', { deltaX: 0, deltaY: Math.max(-2000, Math.min(2000, Number(event.deltaY) || 0)) });
      return;
    case 'text': {
      const text = String(event.text ?? '').slice(0, 500);
      if (text) await s.cdp.send('Input.insertText', { text });
      return;
    }
    case 'key': {
      const key = KEYS[event.key];
      if (!key) throw new Error('Неизвестная клавиша');
      const base = { key: event.key, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode };
      await s.cdp.send('Input.dispatchKeyEvent', { type: key.text ? 'keyDown' : 'rawKeyDown', ...base, ...(key.text ? { text: key.text, unmodifiedText: key.text } : {}) });
      await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      return;
    }
    case 'reload':
      await s.page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      return;
    default:
      throw new Error('Неизвестное действие');
  }
}
