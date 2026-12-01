// Выгрузка посещаемости и решённых задач из backoffice Алгоритмики и хранение снимков в SQLite.
// Сервер ходит в backoffice обычным fetch с сохранёнными куками (браузер нужен только для входа — см. bo-login.mjs).
// Персональные данные учеников хранятся только в базе; в журнал сервера пишутся лишь числа и тексты ошибок.
import { normalizeLessons, parseGroupList, parseLessonStats, parseStudentList, summarizeStudent } from './bo-parse.mjs';

export const BO_ORIGIN = 'https://backoffice.algoritmika.org';
export const BRANCHES = [
  { id: 40, city: 'Краснодар', title: 'Краснодар Микрорайоны' },
  { id: 2343, city: 'Санкт-Петербург', title: 'Санкт-Петербург Фрунзенский' },
  { id: 2755, city: 'Нефтеюганск', title: 'Нефтеюганск' },
];
const PARALLEL = 2;            // одновременно не больше двух запросов к backoffice
const PAUSE_MS = 350;          // пауза после каждого запроса
const REQUEST_TIMEOUT_MS = 30_000;
const KEEP_RUNS = 5;           // сколько успешных снимков хранить
const DEFAULT_THRESHOLD = 50;

const STUDENT_FILTER = 'StudentSearch[groupStatus]=active&StudentSearch[content_type][0]=course&StudentSearch[content_type][1]=intensive'
  + '&StudentSearch[group_student_status]=0&StudentSearch[groupType][0]=regular&StudentSearch[isCourseInProgress]=1';
const GROUP_FILTER = 'GroupSearch[status][]=active&GroupSearch[type][]=regular&GroupSearch[courseContentType][]=course'
  + '&GroupSearch[courseContentType][]=intensive&presetType=active';

let db;
let fixture = null;       // режим проверки без backoffice: BO_FIXTURE=1
let current = null;       // идущая выгрузка
let stateListener = () => {};

export class BoAuthError extends Error {
  constructor() { super('Нужно войти в backoffice заново'); this.name = 'BoAuthError'; }
}

// ===== Настройки в app_meta =====
function meta(key) { return db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key)?.value ?? null; }
function setMeta(key, value) {
  if (value === null) db.prepare('DELETE FROM app_meta WHERE key = ?').run(key);
  else db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
export function getThreshold() {
  const value = Number(meta('attendance_threshold'));
  return Number.isFinite(value) && value > 0 && value <= 100 ? value : DEFAULT_THRESHOLD;
}
export function setThreshold(value) { setMeta('attendance_threshold', value); }

export async function initAttendance(database, { onState } = {}) {
  db = database;
  if (onState) stateListener = onState;
  db.exec(`
    CREATE TABLE IF NOT EXISTS bo_sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, trigger TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
      status TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, stage TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '', students INTEGER NOT NULL DEFAULT 0, groups INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS bo_students (
      run_id INTEGER NOT NULL, branch_id INTEGER NOT NULL, city TEXT NOT NULL, group_id INTEGER NOT NULL, group_title TEXT NOT NULL,
      venue TEXT NOT NULL DEFAULT '', is_online INTEGER NOT NULL DEFAULT 0, teacher_bo TEXT NOT NULL DEFAULT '', course TEXT NOT NULL DEFAULT '',
      student_id INTEGER NOT NULL, student_name TEXT NOT NULL, age INTEGER, parent_name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
      lessons_passed INTEGER NOT NULL DEFAULT 0, lessons_total INTEGER NOT NULL DEFAULT 0, data_json TEXT NOT NULL,
      PRIMARY KEY (run_id, group_id, student_id)
    );
    -- Предложения педагогов «на отработку». status: open — ждёт куратора; done — ученик записан (booking_id);
    -- rejected — куратор отклонил; withdrawn — педагог отозвал.
    CREATE TABLE IF NOT EXISTS makeup_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER NOT NULL, group_id INTEGER NOT NULL, student_name TEXT NOT NULL,
      group_title TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '', teacher TEXT NOT NULL, kind TEXT NOT NULL, lesson_id INTEGER,
      topic TEXT NOT NULL DEFAULT '', comment TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', booking_id TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS makeup_proposals_student ON makeup_proposals (group_id, student_id, status);
  `);
  // Если сервер перезапустился посреди выгрузки, незавершённый снимок не показываем.
  for (const run of db.prepare("SELECT id FROM bo_sync_runs WHERE status = 'running'").all()) {
    db.prepare('DELETE FROM bo_students WHERE run_id = ?').run(run.id);
    db.prepare("UPDATE bo_sync_runs SET status = 'error', message = 'Прервано перезапуском сервера', finished_at = ? WHERE id = ?").run(new Date().toISOString(), run.id);
  }
  if (process.env.BO_FIXTURE === '1') {
    fixture = (await import('./attendance-fixture.mjs')).createFixture();
    console.log('Backoffice: режим проверки на вымышленных учениках (BO_FIXTURE=1)');
  }
}

// ===== Куки backoffice =====
function loadCookies() {
  try { return JSON.parse(meta('bo_cookies') || '[]'); } catch { return []; }
}
export function saveSession({ cookies, userAgent, account }) {
  setMeta('bo_cookies', JSON.stringify(cookies.filter(c => /(^|\.)algoritmika\.org$/i.test(String(c.domain).replace(/^\./, '')))));
  setMeta('bo_user_agent', userAgent || '');
  setMeta('bo_account', account || '');
  setMeta('bo_auth_state', 'ok');
  setMeta('bo_connected_at', new Date().toISOString());
  stateListener();
}
export function forgetSession() {
  ['bo_cookies', 'bo_user_agent', 'bo_account', 'bo_connected_at'].forEach(key => setMeta(key, null));
  setMeta('bo_auth_state', 'none');
}
const domainMatches = (host, domain) => { const d = String(domain || '').replace(/^\./, '').toLowerCase(); return host === d || host.endsWith('.' + d); };
export function cookieHeader(cookies, url) {
  const { hostname, pathname } = new URL(url);
  const now = Date.now() / 1000;
  return cookies.filter(c => domainMatches(hostname, c.domain) && pathname.startsWith(c.path || '/') && (!(c.expires > 0) || c.expires > now))
    .map(c => `${c.name}=${c.value}`).join('; ');
}
// Backoffice может продлевать сессию через Set-Cookie — сохраняем обновлённые значения.
function applySetCookies(cookies, setCookies, url) {
  if (!setCookies?.length) return false;
  const host = new URL(url).hostname;
  for (const header of setCookies) {
    const [pair, ...attrs] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq < 1) continue;
    const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
    const attr = Object.fromEntries(attrs.map(a => { const i = a.indexOf('='); return i < 0 ? [a.trim().toLowerCase(), true] : [a.slice(0, i).trim().toLowerCase(), a.slice(i + 1).trim()]; }));
    const domain = typeof attr.domain === 'string' ? attr.domain : host;
    const path = typeof attr.path === 'string' ? attr.path : '/';
    let expires = -1;
    if (attr['max-age'] !== undefined) expires = Date.now() / 1000 + Number(attr['max-age']);
    else if (typeof attr.expires === 'string' && !Number.isNaN(Date.parse(attr.expires))) expires = Date.parse(attr.expires) / 1000;
    const index = cookies.findIndex(c => c.name === name && String(c.domain).replace(/^\./, '') === domain.replace(/^\./, '') && (c.path || '/') === path);
    const removed = expires !== -1 && expires <= Date.now() / 1000;
    if (removed) { if (index >= 0) cookies.splice(index, 1); continue; }
    const cookie = { name, value, domain, path, expires, httpOnly: !!attr.httponly, secure: !!attr.secure };
    if (index >= 0) cookies[index] = { ...cookies[index], ...cookie }; else cookies.push(cookie);
  }
  return true;
}

// ===== Запросы к backoffice: не больше PARALLEL одновременно, с паузами =====
function createLimiter(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const { task, resolve, reject } = queue.shift();
    task().then(resolve, reject).finally(() => setTimeout(() => { active--; next(); }, PAUSE_MS));
  };
  return task => new Promise((resolve, reject) => { queue.push({ task, resolve, reject }); next(); });
}

function createClient(run) {
  const cookies = loadCookies();
  const userAgent = meta('bo_user_agent') || 'facultative-booking';
  const limit = createLimiter(PARALLEL);
  let cookiesChanged = false;
  async function get(path, kind) {
    return limit(async () => {
      if (run.cancelled) throw new Error('Выгрузка остановлена');
      run.requests++;
      if (fixture) return fixture.respond(path, kind);
      const url = BO_ORIGIN + path;
      for (let attempt = 1; ; attempt++) {
        let response;
        try {
          response = await fetch(url, {
            redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: { cookie: cookieHeader(cookies, url), 'user-agent': userAgent, accept: kind === 'json' ? 'application/json' : 'text/html' },
          });
        } catch (error) {
          if (attempt < 3) { await new Promise(r => setTimeout(r, 2000 * attempt)); continue; }
          throw new Error(`Backoffice не отвечает (${error.name === 'TimeoutError' ? 'таймаут' : 'сеть'})`);
        }
        if (applySetCookies(cookies, response.headers.getSetCookie?.(), url)) cookiesChanged = true;
        const location = response.headers.get('location') || '';
        if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400 && /\/auth|login/i.test(location))) {
          await response.body?.cancel();
          throw new BoAuthError();
        }
        if (response.status >= 500 && attempt < 3) { await response.body?.cancel(); await new Promise(r => setTimeout(r, 3000 * attempt)); continue; }
        if (!response.ok) { await response.body?.cancel(); throw new Error(`Backoffice ответил ${response.status} на ${path.split('?')[0]}`); }
        const text = await response.text();
        if (kind === 'json') {
          try { return JSON.parse(text); } catch { throw new BoAuthError(); } // вместо JSON пришла страница входа
        }
        if (/\/auth\//.test(response.url)) throw new BoAuthError();
        return text;
      }
    });
  }
  return {
    html: path => get(path, 'html'),
    json: path => get(path, 'json'),
    saveCookies() { if (cookiesChanged && !fixture) setMeta('bo_cookies', JSON.stringify(cookies)); },
  };
}

// Проверка сохранённой сессии одним лёгким запросом (используется после входа).
export async function checkSession(cookies, userAgent) {
  if (fixture) return { ok: true, account: 'Тестовый куратор' };
  const url = BO_ORIGIN + '/api/v1/user/profile/index';
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { cookie: cookieHeader(cookies, url), 'user-agent': userAgent || 'facultative-booking', accept: 'application/json' } });
  if (!response.ok) { await response.body?.cancel(); return { ok: false }; }
  try {
    const body = await response.json();
    const user = body?.data || {};
    return { ok: true, account: user.name || user.fullName || user.username || '' };
  } catch { return { ok: false }; }
}

// ===== Выгрузка =====
async function pagesOf(client, base, parse) {
  const first = parse(await client.html(base));
  const rows = [...first.rows];
  for (let page = 2; page <= Math.min(first.maxPage, 50); page++) rows.push(...parse(await client.html(`${base}&page=${page}`)).rows);
  return rows;
}

async function groupLessons(client, groupId) {
  const items = [];
  // Страницы этого API нумеруются с нуля: page=0 — первая (в ответе currentPage=1), page=1 — вторая.
  for (let page = 0; page < 10; page++) {
    const body = await client.json(`/api/v2/group/lesson/index?groupId=${groupId}&perPage=100&page=${page}`);
    items.push(...(body?.data?.items || []));
    if (page + 1 >= (body?.data?._meta?.pageCount || 1)) break;
  }
  return normalizeLessons(items);
}

function setProgress(run, fields) {
  Object.assign(run, fields);
  db.prepare('UPDATE bo_sync_runs SET done = ?, total = ?, stage = ?, requests = ? WHERE id = ?').run(run.done, run.total, run.stage, run.requests, run.id);
}

async function syncGroup(client, run, group, insert) {
  const info = (await client.json(`/api/v1/group/${group.id}?expand=venue,teacher,branch`))?.data;
  if (!info || info.type?.value !== 'regular' || Number(info.status?.value) !== 10) return 0;
  if (info.course?.contentType && !['course', 'intensive'].includes(info.course.contentType)) return 0;
  const lessons = await groupLessons(client, group.id);
  const passed = lessons.filter(l => l.passed);
  if (!passed.length) return 0;
  // Группы только из списка групп (без учеников в фильтре «курс идёт») берём, если впереди ещё есть занятия.
  if (!group.fromStudentList && passed.length === lessons.length) return 0;
  // В общих онлайн-группах учатся дети других франчайзи: берём только учеников наших офисов
  // (hasBranchAccess — так же отбирает список учеников backoffice).
  const students = ((await client.json(`/api/v2/group/student/index?groupId=${group.id}&expand=activeGroups,branch`))?.data?.items || [])
    .filter(s => s.hasBranchAccess !== false && (s.activeGroups || []).some(g => Number(g.id) === group.id));
  if (!students.length) return 0;
  const attendance = new Map();
  for (let i = 0; i < students.length; i += 30) {
    const chunk = students.slice(i, i + 30);
    const body = await client.json(`/api/v1/stats/default/attendance?group=${group.id}&${chunk.map(s => `students[]=${s.id}`).join('&')}`);
    for (const row of body?.data || []) attendance.set(Number(row.student_id), row.attendance || []);
  }
  const stats = new Map();
  await Promise.all(passed.map(async lesson => {
    try {
      stats.set(lesson.id, parseLessonStats(await client.html(`/group/default/stats?groupLessonId=${lesson.id}`)));
    } catch (error) {
      // Сессия истекла или выгрузку остановили — прерываем всё; иначе урок помечается «нет данных по задачам».
      if (error instanceof BoAuthError || run.cancelled) throw error;
      stats.set(lesson.id, null);
      run.statsFailed++;
    }
  }));
  const teacher = info.teacher?.name || info.teachers?.[0]?.name || group.teacher || '';
  for (const s of students) {
    // Серия пропусков считается по посещаемости (колонки absence_streak у технического аккаунта в списке /student нет).
    const summary = summarizeStudent({ studentId: s.id, lessons, attendance: attendance.get(Number(s.id)), stats });
    // Офис ученика — его собственный (в общей группе могут быть дети разных наших офисов).
    const branch = BRANCHES.find(b => b.id === Number(s.branch?.id)) || group.branch;
    insert.run(run.id, branch.id, branch.city, group.id, String(info.title || group.title || ''), String(info.venue?.title || ''),
      info.isOnline ? 1 : 0, teacher, String(info.course?.name || ''), Number(s.id), String(s.fullName || [s.lastName, s.firstName].filter(Boolean).join(' ')),
      Number.isFinite(Number(s.age)) ? Number(s.age) : null, String(s.parentName || ''), String(s.phone || ''), passed.length, lessons.length,
      JSON.stringify(summary));
  }
  return students.length;
}

async function runSync(run) {
  const client = createClient(run);
  try {
    setProgress(run, { stage: 'Списки учеников и групп' });
    const groups = new Map();
    for (const branch of BRANCHES) {
      const listed = await pagesOf(client, `/student?${STUDENT_FILTER}&StudentSearch[branchId]=${branch.id}`, parseStudentList);
      for (const row of listed) {
        if (!groups.has(row.groupId)) groups.set(row.groupId, { id: row.groupId, branch, fromStudentList: true });
      }
      for (const row of await pagesOf(client, `/group?GroupSearch[branch]=${branch.id}&${GROUP_FILTER}`, parseGroupList)) {
        if (!groups.has(row.id)) groups.set(row.id, { id: row.id, branch, title: row.title, teacher: row.teacher, fromStudentList: false });
      }
    }
    setProgress(run, { stage: 'Группы', total: groups.size, done: 0 });
    const insert = db.prepare(`INSERT OR REPLACE INTO bo_students (run_id, branch_id, city, group_id, group_title, venue, is_online, teacher_bo, course,
      student_id, student_name, age, parent_name, phone, lessons_passed, lessons_total, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let students = 0, groupsWithStudents = 0;
    for (const group of groups.values()) {
      const count = await syncGroup(client, run, group, insert);
      students += count;
      if (count) groupsWithStudents++;
      setProgress(run, { done: run.done + 1 });
    }
    client.saveCookies();
    db.prepare("UPDATE bo_sync_runs SET status = 'ok', finished_at = ?, students = ?, groups = ?, stage = 'Готово', requests = ?, message = ? WHERE id = ?")
      .run(new Date().toISOString(), students, groupsWithStudents, run.requests,
        run.statsFailed ? `Не загрузились таблицы задач уроков: ${run.statsFailed}` : '', run.id);
    if (run.statsFailed) console.log(`Backoffice: выгрузка #${run.id} — не загрузились таблицы задач уроков: ${run.statsFailed}`);
    setMeta('bo_auth_state', 'ok');
    pruneRuns();
    console.log(`Backoffice: выгрузка #${run.id} готова — групп ${groupsWithStudents}, учеников ${students}, запросов ${run.requests}`);
  } catch (error) {
    run.cancelled = true; // остальные запросы из очереди в backoffice не отправляем
    client.saveCookies();
    db.prepare('DELETE FROM bo_students WHERE run_id = ?').run(run.id);
    const auth = error instanceof BoAuthError;
    if (auth) setMeta('bo_auth_state', 'expired');
    db.prepare('UPDATE bo_sync_runs SET status = ?, finished_at = ?, message = ? WHERE id = ?')
      .run(auth ? 'auth' : 'error', new Date().toISOString(), String(error.message).slice(0, 300), run.id);
    console.error(`Backoffice: выгрузка #${run.id} не удалась: ${error.message}`);
  } finally {
    current = null;
    stateListener();
  }
}

function pruneRuns() {
  const keep = db.prepare("SELECT id FROM bo_sync_runs WHERE status = 'ok' ORDER BY id DESC LIMIT ?").all(KEEP_RUNS).map(r => r.id);
  if (keep.length) db.prepare(`DELETE FROM bo_students WHERE run_id NOT IN (${keep.map(() => '?').join(',')})`).run(...keep);
  db.prepare("DELETE FROM bo_sync_runs WHERE id NOT IN (SELECT id FROM bo_sync_runs ORDER BY id DESC LIMIT 50)").run();
}

export function hasSession() { return !!fixture || loadCookies().length > 0; }

export function startSync(trigger) {
  if (current) return { started: false, reason: 'running', runId: current.id };
  if (!hasSession()) return { started: false, reason: 'no_session' };
  const id = Number(db.prepare("INSERT INTO bo_sync_runs (trigger, started_at, status, stage) VALUES (?, ?, 'running', 'Подготовка')")
    .run(trigger, new Date().toISOString()).lastInsertRowid);
  current = { id, done: 0, total: 0, stage: 'Подготовка', requests: 0, statsFailed: 0, cancelled: false };
  const run = current;
  runSync(run).catch(error => {
    console.error('Backoffice: сбой выгрузки:', error.message);
    if (current === run) current = null;
  });
  return { started: true, runId: id };
}

export function lastOkRun() {
  return db.prepare("SELECT * FROM bo_sync_runs WHERE status = 'ok' ORDER BY id DESC LIMIT 1").get();
}

export function syncStatus() {
  const last = db.prepare('SELECT * FROM bo_sync_runs ORDER BY id DESC LIMIT 1').get();
  const ok = lastOkRun();
  const authState = fixture ? 'ok' : (meta('bo_auth_state') || 'none');
  return {
    fixture: !!fixture,
    connected: hasSession() && authState === 'ok',
    authState: hasSession() ? authState : 'none',
    account: fixture ? 'Тестовый куратор' : meta('bo_account') || '',
    connectedAt: meta('bo_connected_at'),
    lastOk: ok ? { id: ok.id, finishedAt: ok.finished_at, students: ok.students, groups: ok.groups, warning: ok.message || '' } : null,
    running: current ? { id: current.id, done: current.done, total: current.total, stage: current.stage, requests: current.requests } : null,
    lastError: last && ['error', 'auth'].includes(last.status) ? { at: last.finished_at, message: last.message, status: last.status } : null,
    threshold: getThreshold(),
  };
}

// Ежедневная выгрузка в 06:00 по Москве.
export function scheduleDailySync() {
  const tick = () => { try { dailyTick(); } catch (error) { console.error('Backoffice: ошибка планировщика:', error.message); } };
  const dailyTick = () => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(p => [p.type, p.value]));
    const today = `${parts.year}-${parts.month}-${parts.day}`;
    if (Number(parts.hour) === 6 && Number(parts.minute) < 30 && meta('bo_last_daily') !== today) {
      setMeta('bo_last_daily', today);
      const result = startSync('daily');
      if (!result.started) console.log(`Backoffice: ежедневная выгрузка пропущена (${result.reason})`);
    }
  };
  setInterval(tick, 60_000).unref();
}
