import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INTRO, REMINDER_OFFSETS, STATIONS } from './config.mjs';
import { connectChannel, forwardIncomingMessage, sendManagerMessageToChannel } from './amo.mjs';
import { initAttendance, scheduleDailySync } from './attendance.mjs';
import { handleAttendanceApi, venueCity } from './attendance-api.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(process.env.DATABASE_FILE || join(here, 'bot.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS subscribers (
    id TEXT PRIMARY KEY, platform TEXT NOT NULL, external_user_id TEXT NOT NULL,
    chat_id TEXT NOT NULL, child_name TEXT, contact_name TEXT, station_code TEXT,
    state TEXT NOT NULL DEFAULT 'awaiting_child_name', created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, UNIQUE(platform, external_user_id)
  );
  CREATE TABLE IF NOT EXISTS facultatives (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, station_code TEXT NOT NULL,
    starts_at TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reminder_deliveries (
    facultative_id TEXT NOT NULL, subscriber_id TEXT NOT NULL, offset_minutes INTEGER NOT NULL,
    sent_at TEXT NOT NULL, PRIMARY KEY(facultative_id, subscriber_id, offset_minutes)
  );
  CREATE TABLE IF NOT EXISTS booking_reminder_deliveries (
    booking_id TEXT NOT NULL, offset_minutes INTEGER NOT NULL,
    sent_at TEXT NOT NULL, PRIMARY KEY(booking_id, offset_minutes)
  );
  CREATE TABLE IF NOT EXISTS staff_subscriptions (
    platform TEXT NOT NULL, external_user_id TEXT NOT NULL, chat_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('curator','teacher')), teacher_name TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(platform, external_user_id)
  );
  CREATE INDEX IF NOT EXISTS staff_subscriptions_role ON staff_subscriptions(role, teacher_name);
  CREATE TABLE IF NOT EXISTS staff_invites (
    token_hash TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('curator','teacher')),
    teacher_name TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
  );
  CREATE TABLE IF NOT EXISTS staff_actions (
    token_hash TEXT PRIMARY KEY, action TEXT NOT NULL, role TEXT NOT NULL,
    teacher_name TEXT, session_key TEXT, week_start TEXT, platform TEXT NOT NULL,
    external_user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE TABLE IF NOT EXISTS staff_notifications (
    id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
    teacher_name TEXT, platform TEXT NOT NULL, external_user_id TEXT NOT NULL,
    text TEXT NOT NULL, button_payload TEXT, timezone TEXT NOT NULL DEFAULT 'Europe/Moscow', due_at TEXT NOT NULL,
    created_at TEXT NOT NULL, sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS staff_notifications_due ON staff_notifications(sent_at, due_at);
  CREATE TABLE IF NOT EXISTS staff_lesson_confirmations (
    session_key TEXT PRIMARY KEY, teacher_name TEXT NOT NULL, location_index INTEGER NOT NULL,
    date TEXT NOT NULL, time TEXT NOT NULL, elective TEXT NOT NULL DEFAULT '',
    first_notified_at TEXT, confirmed_at TEXT, last_reminded_at TEXT, escalated_at TEXT,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS teacher_weekly_prompts (
    teacher_name TEXT NOT NULL, week_start TEXT NOT NULL, requested_at TEXT NOT NULL,
    responded_at TEXT, response TEXT, last_reminded_at TEXT, escalated_at TEXT,
    source TEXT NOT NULL DEFAULT 'automatic',
    PRIMARY KEY(teacher_name, week_start)
  );
  CREATE TABLE IF NOT EXISTS booking_requests (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
    location_index INTEGER NOT NULL, age_group TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
    booking_json TEXT NOT NULL, platform TEXT, external_user_id TEXT, chat_id TEXT,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, confirmed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS intensive_bookings (
    id TEXT PRIMARY KEY, city TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS schedule_slots (
    location_index INTEGER NOT NULL, age_group TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
    elective TEXT NOT NULL DEFAULT '', teacher TEXT NOT NULL DEFAULT '', capacity INTEGER NOT NULL DEFAULT 10,
    PRIMARY KEY (location_index, age_group, date, time)
  );
  CREATE TABLE IF NOT EXISTS teachers (name TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS amo_channels (
    platform TEXT PRIMARY KEY, channel_id TEXT NOT NULL, account_id TEXT NOT NULL,
    scope_id TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS inbox_messages (
    id TEXT PRIMARY KEY, platform TEXT NOT NULL, external_user_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('incoming','outgoing')), text TEXT NOT NULL,
    source_message_id TEXT, created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS inbox_message_source
    ON inbox_messages(platform, external_user_id, direction, source_message_id);
  CREATE INDEX IF NOT EXISTS inbox_message_thread
    ON inbox_messages(platform, external_user_id, created_at);
  CREATE TABLE IF NOT EXISTS inbox_threads (
    platform TEXT NOT NULL, external_user_id TEXT NOT NULL, read_at TEXT NOT NULL,
    PRIMARY KEY(platform, external_user_id)
  );
`);
function addColumn(table, definition) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }
}
addColumn('schedule_slots', 'capacity INTEGER NOT NULL DEFAULT 10');
addColumn('teachers', "phone TEXT NOT NULL DEFAULT ''");
addColumn('teachers', "telegram TEXT NOT NULL DEFAULT ''");
addColumn('teachers', "note TEXT NOT NULL DEFAULT ''");
addColumn('schedule_slots', 'duration INTEGER NOT NULL DEFAULT 60');
addColumn('teacher_weekly_prompts', "source TEXT NOT NULL DEFAULT 'automatic'");
for (const definition of [
  'child_age INTEGER', 'phone TEXT', 'consent INTEGER NOT NULL DEFAULT 0',
  "utm_source TEXT NOT NULL DEFAULT ''", "utm_medium TEXT NOT NULL DEFAULT ''",
  "utm_campaign TEXT NOT NULL DEFAULT ''", "utm_content TEXT NOT NULL DEFAULT ''", "utm_term TEXT NOT NULL DEFAULT ''",
]) addColumn('intensive_bookings', definition);

// Предложения педагогов: одна строка = педагог + площадка + дата + 30-минутная ячейка.
// status: open — предложено и не распределено; confirmed — вошло в подтверждённое занятие;
// withdrawn — снято автоматически (педагога подтвердили на другой площадке в это время или он не успеет доехать).
db.exec(`CREATE TABLE IF NOT EXISTS proposals (
  teacher TEXT NOT NULL, loc INTEGER NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', updated_at TEXT NOT NULL,
  PRIMARY KEY (teacher, loc, date, time)
)`);

// Справочник площадок. id совпадает с location_index в расписании и записях, поэтому его нельзя менять.
db.exec(`CREATE TABLE IF NOT EXISTS venues (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '',
  capacity INTEGER NOT NULL DEFAULT 10, map_2gis TEXT NOT NULL DEFAULT '', map_yandex TEXT NOT NULL DEFAULT '',
  map_google TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0
)`);
const DEFAULT_VENUES = [
  ['ККБ', 'ул. Байбакова 2/1, Краснодар'],
  ['Энка', 'ул. Покрышкина 25/а, корпус 2, Краснодар'],
  ['ЧМР', 'ул. Кубанская 55, офис 13, Краснодар'],
  ['ЮМР', 'проспект Чекистов, 26/4, Краснодар'],
  ['Санкт-Петербург', 'проспект Славы, 52к1'],
  ['Нефтеюганск', 'мкр. 12, д. 63, каб. 311'],
  ['Онлайн', ''],
];
if (!db.prepare('SELECT COUNT(*) AS count FROM venues').get().count) {
  const seedVenue = db.prepare('INSERT INTO venues (id, name, address, sort) VALUES (?, ?, ?, ?)');
  DEFAULT_VENUES.forEach(([name, address], index) => seedVenue.run(index, name, address, index));
}
const DEFAULT_TEACHERS = ['Тимохин Дмитрий', 'Бобров Александр', 'Цой Андрей', 'Кануков Мурадин', 'Никитенко Вадим', 'Сарян Тигран',
  'Щербинин Лев', 'Фомина Диана', 'Вершинин Егор', 'Блохина Виктория', 'Никулин Евгений', 'Скоробогатая Сабина', 'Снегур Дмитрий'];
// Раньше стандартный список был зашит в страницу. Переносим его в базу один раз,
// чтобы удалённый куратором преподаватель не возвращался после перезапуска сервера.
db.exec('CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
if (!db.prepare("SELECT 1 FROM app_meta WHERE key = 'default_teachers_seeded'").get()) {
  const seedTeacher = db.prepare('INSERT OR IGNORE INTO teachers (name) VALUES (?)');
  DEFAULT_TEACHERS.forEach(name => seedTeacher.run(name));
  db.prepare("INSERT INTO app_meta (key, value) VALUES ('default_teachers_seeded', ?)").run(new Date().toISOString());
}

function venueById(id) {
  return Number.isInteger(id) ? db.prepare('SELECT * FROM venues WHERE id = ?').get(id) : undefined;
}

function cleanText(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

function cleanUrl(value) {
  const text = cleanText(value, 500);
  if (!text) return '';
  try {
    const url = new URL(text);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

function venueJson(row) {
  return { id: row.id, name: row.name, address: row.address, capacity: row.capacity,
    map2gis: row.map_2gis, mapYandex: row.map_yandex, mapGoogle: row.map_google, active: !!row.active, sort: row.sort, city: venueCity(row) };
}

function readVenueBody(body) {
  const name = cleanText(body.name, 80);
  const address = cleanText(body.address, 200);
  const capacity = Number(body.capacity);
  const maps = { map_2gis: cleanUrl(body.map2gis), map_yandex: cleanUrl(body.mapYandex), map_google: cleanUrl(body.mapGoogle) };
  if (name.length < 2) return { error: 'Укажите название площадки.' };
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) return { error: 'Вместимость — целое число от 1 до 100.' };
  if (Object.values(maps).includes(null)) return { error: 'Ссылки на карты должны начинаться с http:// или https://.' };
  return { name, address, capacity, active: body.active === false ? 0 : 1, ...maps };
}

// ===== Предложения педагогов и правила расписания =====
const CELL_MINUTES = 30;
const TRAVEL_MINUTES = 60; // минимальный перерыв между занятиями педагога на разных площадках — время на дорогу
const DAY_START = 8 * 60, DAY_END = 22 * 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CELL_RE = /^(?:[01]\d|2[0-3]):[03]0$/;
const toMin = time => { const [h, m] = time.split(':').map(Number); return h * 60 + m; };
const fromMin = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const isOnlineVenue = loc => /онлайн/i.test(venueById(loc)?.name || '');
const travelBetween = (locA, locB) => (locA === locB || isOnlineVenue(locA) || isOnlineVenue(locB)) ? 0 : TRAVEL_MINUTES;

// Занятия педагога в этот день (несколько возрастных групп в одно время на одной площадке — одно занятие).
function teacherSessions(teacher, date) {
  return db.prepare(`SELECT location_index AS loc, time, MAX(duration) AS duration FROM schedule_slots
    WHERE teacher = ? AND date = ? GROUP BY location_index, time`).all(teacher, date)
    .map(row => ({ loc: row.loc, start: toMin(row.time), end: toMin(row.time) + row.duration }));
}

// Можно ли поставить педагога на площадку loc в интервал [start, end)? Возвращает причину отказа или null.
function teacherConflict(teacher, loc, date, start, end, sessions = teacherSessions(teacher, date)) {
  for (const s of sessions) {
    if (s.loc === loc && s.start === start) continue; // то же занятие (другая возрастная группа)
    const gap = travelBetween(loc, s.loc);
    if (start < s.end + gap && end > s.start - gap) {
      const place = venueById(s.loc)?.name || 'другой площадке';
      return gap
        ? `${teacher} занят(а) на площадке «${place}» ${fromMin(s.start)}–${fromMin(s.end)}, нужен час на дорогу`
        : `${teacher} уже ведёт занятие ${fromMin(s.start)}–${fromMin(s.end)} («${place}»)`;
    }
  }
  return null;
}

// Педагоги, которые предлагали это же время на этой площадке и могут подхватить занятие (резерв).
function reserveTeachers(loc, date, start, end, assigned) {
  const cells = [];
  for (let m = start; m < end; m += CELL_MINUTES) cells.push(fromMin(m));
  const rows = db.prepare(`SELECT teacher, COUNT(*) AS cells FROM proposals
    WHERE loc = ? AND date = ? AND status = 'open' AND teacher <> ? AND time IN (${cells.map(() => '?').join(',')})
    GROUP BY teacher`).all(loc, date, assigned || '', ...cells);
  return rows.filter(row => row.cells === cells.length).map(row => row.teacher);
}

function weekRange(query) {
  const from = query.get('from'), to = query.get('to');
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '') || from > to) return null;
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 42) return null;
  return { from, to };
}

// SQLite COLLATE NOCASE не понимает кириллицу, поэтому дубли ищем без учёта регистра в коде.
function teacherNameTaken(name, exceptName = null) {
  const wanted = name.toLocaleLowerCase('ru');
  return db.prepare('SELECT name FROM teachers').all()
    .some(row => row.name !== exceptName && row.name.toLocaleLowerCase('ru') === wanted);
}

function teacherJson(row) {
  return { name: row.name, phone: row.phone, telegram: row.telegram, note: row.note };
}

function readTeacherBody(body) {
  const name = cleanText(body.name, 80);
  const phone = cleanText(body.phone, 30);
  const telegram = cleanText(body.telegram, 64);
  const note = cleanText(body.note, 300);
  if (name.length < 3) return { error: 'Укажите имя и фамилию преподавателя.' };
  if (phone && !/^[+\d\s()-]{6,30}$/.test(phone)) return { error: 'Проверьте номер телефона.' };
  if (telegram && !/^@?[\w.]{3,64}$|^https:\/\/t\.me\/[\w.]{3,64}$/.test(telegram)) return { error: 'Telegram укажите как @username или ссылку https://t.me/…' };
  return { name, phone, telegram, note };
}

const PORT = Number(process.env.PORT || 8080);
const siteByCode = new Map(STATIONS.map((site, index) => [site.code, { ...site, index: index + 1 }]));
const intensiveCityByPrefix = [['krasnodar-', 'Краснодар'], ['nefteyugansk-', 'Нефтеюганск'], ['spb-', 'Санкт Петербург']];
const intensiveCities = [...new Set(STATIONS.map(site => intensiveCityByPrefix.find(([prefix]) => site.code.startsWith(prefix))?.[1]).filter(Boolean))];
const adminKey = process.env.ADMIN_API_KEY;
const curatorPassword = process.env.CURATOR_PASSWORD;
const teacherPassword = process.env.TEACHER_PASSWORD;

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function secretMatches(actual, expected) {
  if (!expected || !actual) return false;
  const a = Buffer.from(String(actual));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

function accessRole(req) {
  const password = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (secretMatches(password, curatorPassword)) return 'curator';
  if (secretMatches(password, teacherPassword)) return 'teacher';
  return null;
}

function needsRole(req, res, roles) {
  const role = accessRole(req);
  if (!role || !roles.includes(role)) {
    json(res, 403, { error: 'forbidden' });
    return null;
  }
  return role;
}

async function sendMessage(platform, chatId, text, externalUserId, buttons) {
  if (platform === 'telegram') {
    if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error('Telegram bot token is not configured');
    const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}) }),
    });
    let result = {};
    try { result = await response.json(); } catch {}
    if (!response.ok || !result.ok) throw new Error(`Telegram send failed (${response.status})`);
    return;
  }
  if (!process.env.MAX_BOT_TOKEN) throw new Error('MAX bot token is not configured');
  const url = new URL('https://platform-api2.max.ru/messages');
  if (externalUserId) url.searchParams.set('user_id', externalUserId);
  else url.searchParams.set('chat_id', chatId);
  const response = await fetch(url, {
    method: 'POST', headers: { Authorization: process.env.MAX_BOT_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({
      text,
      ...(buttons?.length ? { attachments: [{ type: 'inline_keyboard', payload: { buttons: buttons.map(row => row.map(button => ({ type: 'callback', text: button.text, payload: button.callback_data }))) } }] } : {}),
    }),
  });
  if (!response.ok) throw new Error(`MAX send failed (${response.status})`);
}

function getSubscriber(platform, externalUserId) {
  return db.prepare('SELECT * FROM subscribers WHERE platform = ? AND external_user_id = ?').get(platform, String(externalUserId));
}

function saveSubscriber({ platform, externalUserId, chatId, state, childName, contactName, stationCode }) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO subscribers (id, platform, external_user_id, chat_id, state, child_name, contact_name, station_code, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, external_user_id) DO UPDATE SET chat_id=excluded.chat_id, state=excluded.state,
      child_name=COALESCE(excluded.child_name, subscribers.child_name),
      contact_name=COALESCE(excluded.contact_name, subscribers.contact_name),
      station_code=COALESCE(excluded.station_code, subscribers.station_code), updated_at=excluded.updated_at`)
    .run(randomUUID(), platform, String(externalUserId), String(chatId), state, childName || null, contactName || null, stationCode || null, now, now);
}

function bookingTokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function createOneTimeToken() {
  return randomBytes(18).toString('base64url');
}

function teacherAvailabilityUrl(teacherName, weekStart) {
  if (!process.env.SITE_DOMAIN) return '';
  const url = new URL(`https://${process.env.SITE_DOMAIN}/`);
  url.searchParams.set('weekly', weekStart);
  url.searchParams.set('teacher', teacherName);
  return url.toString();
}

function botStartLink(platform, payload) {
  const fallback = platform === 'telegram' ? 'https://t.me/algoritmikanew_bot' : 'https://max.ru/id143534518900_bot';
  const link = new URL(process.env[platform === 'telegram' ? 'TELEGRAM_BOT_LINK' : 'MAX_BOT_LINK'] || fallback);
  link.searchParams.set('start', payload);
  return link.toString();
}

function staffAction({ action, role, teacherName, sessionKey, weekStart, platform, externalUserId }) {
  const token = createOneTimeToken();
  const now = new Date();
  db.prepare(`INSERT INTO staff_actions
    (token_hash, action, role, teacher_name, session_key, week_start, platform, external_user_id, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(bookingTokenHash(token), action, role, teacherName || null, sessionKey || null, weekStart || null,
      platform, String(externalUserId), now.toISOString(), new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString());
  return token;
}

function datePlusDays(date, days) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function mondayOf(date) {
  const value = new Date(`${date}T12:00:00Z`);
  const day = (value.getUTCDay() + 6) % 7;
  value.setUTCDate(value.getUTCDate() - day);
  return value.toISOString().slice(0, 10);
}

function localClock(instant, timezone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(instant).map(part => [part.type, part.value]));
  return { ...parts, date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

function withinStaffHours(instant, timezone) {
  const { hour } = localClock(instant, timezone);
  return hour >= 8 && hour < 23;
}

function lessonSessionKey(slot) {
  return createHash('sha256').update([slot.loc, slot.date, slot.time, slot.teacher, slot.elective || ''].join('|')).digest('hex');
}

function rememberLessonSession(slot) {
  if (!slot.teacher) return null;
  const sessionKey = lessonSessionKey(slot);
  db.prepare(`INSERT OR IGNORE INTO staff_lesson_confirmations
    (session_key, teacher_name, location_index, date, time, elective, active)
    VALUES(?,?,?,?,?,?,1) ON CONFLICT(session_key) DO UPDATE SET
    active=1, confirmed_at=CASE WHEN staff_lesson_confirmations.active=0 THEN NULL ELSE staff_lesson_confirmations.confirmed_at END,
    first_notified_at=CASE WHEN staff_lesson_confirmations.active=0 THEN NULL ELSE staff_lesson_confirmations.first_notified_at END,
    last_reminded_at=CASE WHEN staff_lesson_confirmations.active=0 THEN NULL ELSE staff_lesson_confirmations.last_reminded_at END,
    escalated_at=CASE WHEN staff_lesson_confirmations.active=0 THEN NULL ELSE staff_lesson_confirmations.escalated_at END`)
    .run(sessionKey, slot.teacher, Number(slot.loc), slot.date, slot.time, slot.elective || '');
  return sessionKey;
}

function notifyScheduledTeacher(slot) {
  // Подтверждение и напоминания нужны только после записи ребёнка на слот.
  const sessionKey = rememberLessonSession(slot);
  if (!sessionKey) return;
  const occupied = db.prepare("SELECT COUNT(*) AS count FROM booking_requests WHERE location_index=? AND date=? AND time=? AND status='confirmed'")
    .get(Number(slot.loc), slot.date, slot.time).count;
  if (!occupied) return;
  const site = STATIONS[Number(slot.loc)];
  queueStaffNotification({ dedupeKey: `approved-booked-slot:${sessionKey}`, role: 'teacher', teacherName: slot.teacher,
    timezone: site?.timezone || 'Europe/Moscow',
    text: `В расписание добавлен ваш факультатив, на который уже записан ребёнок: ${site?.name || 'площадка'}, ${slot.date} в ${slot.time}.` });
}

function notifyBookedParties(bookingId, booking) {
  const site = STATIONS[Number(booking.loc)];
  const timezone = site?.timezone || 'Europe/Moscow';
  const when = `${booking.date} в ${booking.time}, площадка «${site?.name || 'не указана'}»`;
  queueStaffNotification({ dedupeKey: `new-booking:${bookingId}`, role: 'curator', timezone,
    text: `Новая запись на факультатив\n${when}\nВозраст: ${booking.age === 'under' ? 'до 12 лет' : '12+'}\nРодитель: ${booking.parent}\nРебёнок: ${booking.child}\nТелефон: ${booking.phone}` });
  if (booking.teacher) {
    const sessionKey = rememberLessonSession({ loc: booking.loc, date: booking.date, time: booking.time,
      teacher: booking.teacher, elective: booking.elective || '' });
    const occupied = db.prepare("SELECT COUNT(*) AS count FROM booking_requests WHERE location_index=? AND date=? AND time=? AND status='confirmed'")
      .get(Number(booking.loc), booking.date, booking.time).count;
    if (sessionKey && occupied === 1) db.prepare(`UPDATE staff_lesson_confirmations SET
      confirmed_at=NULL, first_notified_at=NULL, last_reminded_at=NULL, escalated_at=NULL
      WHERE session_key=?`).run(sessionKey);
    queueStaffNotification({ dedupeKey: `teacher-booking:${bookingId}`, role: 'teacher', teacherName: booking.teacher, timezone,
      text: `На ваш слот записался ребёнок: ${when}.` });
  }
}

function queueStaffNotification({ dedupeKey, role, teacherName, text, timezone, actionButtons }) {
  const recipients = db.prepare(`SELECT platform, external_user_id FROM staff_subscriptions
    WHERE role=? AND (teacher_name IS ? OR ? IS NULL)`).all(role, teacherName || null, teacherName || null);
  let queued = 0;
  for (const recipient of recipients) {
    const recipientKey = `${dedupeKey}:${recipient.platform}:${recipient.external_user_id}`;
    if (db.prepare('SELECT 1 FROM staff_notifications WHERE dedupe_key=?').get(recipientKey)) continue;
    const buttons = (actionButtons || []).map(button => ({
      text: button.text,
      callback_data: staffAction({ ...button, role, teacherName, platform: recipient.platform, externalUserId: recipient.external_user_id }),
    }));
    db.prepare(`INSERT OR IGNORE INTO staff_notifications
      (id, dedupe_key, role, teacher_name, platform, external_user_id, text, button_payload, timezone, due_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), recipientKey, role, teacherName || null,
        recipient.platform, recipient.external_user_id, text, buttons.length ? JSON.stringify([buttons]) : null,
        timezone || 'Europe/Moscow', new Date().toISOString(), new Date().toISOString());
    queued++;
  }
  return queued;
}

async function deliverDueStaffNotifications(now = new Date()) {
  const due = db.prepare(`SELECT * FROM staff_notifications WHERE sent_at IS NULL AND due_at<=? ORDER BY due_at LIMIT 200`).all(now.toISOString());
  for (const item of due) {
    if (!withinStaffHours(now, item.timezone)) continue;
    const staff = db.prepare('SELECT chat_id FROM staff_subscriptions WHERE platform=? AND external_user_id=? AND role=? AND (teacher_name IS ? OR ? IS NULL)')
      .get(item.platform, item.external_user_id, item.role, item.teacher_name, item.teacher_name);
    if (!staff) {
      db.prepare('UPDATE staff_notifications SET sent_at=? WHERE id=?').run(now.toISOString(), item.id);
      continue;
    }
    try {
      await sendMessage(item.platform, staff.chat_id, item.text, item.external_user_id, item.button_payload ? JSON.parse(item.button_payload) : undefined);
      db.prepare('UPDATE staff_notifications SET sent_at=? WHERE id=? AND sent_at IS NULL').run(now.toISOString(), item.id);
    } catch (error) {
      console.error(`Staff notification delivery failed (${item.id}):`, error.message);
      db.prepare('UPDATE staff_notifications SET due_at=? WHERE id=?').run(new Date(now.getTime() + 5 * 60_000).toISOString(), item.id);
    }
  }
}

function validateBooking(body) {
  if (!venueById(Number(body.loc))) return 'Выберите площадку.';
  if (!['under', 'over'].includes(body.age)) return 'Выберите возрастную группу.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || Number.isNaN(Date.parse(`${body.date}T12:00:00Z`))) return 'Укажите дату занятия.';
  if (!/^(?:[01]\d|2[0-3]):[03]0$/.test(body.time || '')) return 'Укажите время занятия.';
  if (typeof body.parent !== 'string' || body.parent.trim().length < 3 || body.parent.trim().length > 100) return 'Укажите ФИО родителя.';
  if (typeof body.child !== 'string' || body.child.trim().length < 3 || body.child.trim().length > 100) return 'Укажите ФИО ребёнка.';
  if (!/^\+7[3489]\d{9}$/.test(body.phone || '')) return 'Проверьте российский номер телефона.';
  return null;
}

function phoneAlreadyBooked(body, now) {
  const rows = db.prepare(`SELECT booking_json FROM booking_requests
    WHERE location_index=? AND date=? AND time=?
      AND (status='confirmed' OR (status='pending' AND expires_at>?))`)
    .all(Number(body.loc), body.date, body.time, now);
  return rows.some(row => JSON.parse(row.booking_json).phone === body.phone);
}

// Подтверждённая запись от куратора (вручную или на отработку). Проверяет общую вместимость площадки в это время.
// extra — дополнительные поля записи, например makeup: { studentId, groupId, topic } для отработки.
function insertCuratorBooking({ loc, age, date, time, parent, child, phone, extra = {} }) {
  const createdAt = new Date().toISOString();
  const slot = db.prepare('SELECT elective, teacher FROM schedule_slots WHERE location_index=? AND age_group=? AND date=? AND time=?').get(loc, age, date, time);
  const occupied = db.prepare(`SELECT COUNT(*) AS count FROM booking_requests
    WHERE location_index=? AND date=? AND time=? AND (status='confirmed' OR (status='pending' AND expires_at>?))`).get(loc, date, time, createdAt).count;
  const capacity = db.prepare('SELECT COALESCE(MAX(capacity),10) AS capacity FROM schedule_slots WHERE location_index=? AND date=? AND time=?').get(loc, date, time).capacity;
  if (occupied >= capacity) return { error: 'На выбранное время свободных мест больше нет.' };
  const id = randomUUID(), tokenHash = bookingTokenHash(`curator_${randomBytes(18).toString('base64url')}`);
  const booking = { loc, age, date, time, elective: slot?.elective || '', teacher: slot?.teacher || '', parent, child, phone, ...extra };
  db.prepare(`INSERT INTO booking_requests
    (id, token_hash, status, location_index, age_group, date, time, booking_json, created_at, expires_at, confirmed_at)
    VALUES (?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, tokenHash, loc, age, date, time, JSON.stringify(booking), createdAt, createdAt, createdAt);
  return { booking: { ...booking, id, createdAt } };
}

function stationPrompt() {
  return `Выберите площадку, отправив её номер:\n${STATIONS.map((site, i) => `${i + 1}. ${site.name}`).join('\n')}`;
}

function localDateTimeToUtc(date, time, timezone) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map(p => [p.type, p.value]));
    const represented = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    guess += target - represented;
  }
  return new Date(guess);
}

function dateInTimezone(instant, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(instant);
  const value = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function previousDate(date) {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

async function deliverDueBookingReminders() {
  const now = new Date();
  const rows = db.prepare(`SELECT b.id, b.location_index, b.date, b.time, b.booking_json,
      b.platform, b.external_user_id, b.chat_id, s.chat_id AS subscriber_chat_id
    FROM booking_requests b
    JOIN subscribers s ON s.platform = b.platform AND s.external_user_id = b.external_user_id
    WHERE b.status = 'confirmed' AND s.state = 'registered'
      AND b.platform IN ('telegram', 'max') AND b.external_user_id IS NOT NULL`).all();
  const existsDelivery = db.prepare('SELECT 1 FROM booking_reminder_deliveries WHERE booking_id=? AND offset_minutes=?');
  const remember = db.prepare('INSERT OR IGNORE INTO booking_reminder_deliveries (booking_id, offset_minutes, sent_at) VALUES (?, ?, ?)');
  for (const booking of rows) {
    const station = STATIONS[booking.location_index];
    if (!station) continue;
    const start = localDateTimeToUtc(booking.date, booking.time, station.timezone);
    if (Number.isNaN(start.getTime()) || start <= now) continue;
    for (const offset of REMINDER_OFFSETS) {
      const due = new Date(start.getTime() - offset * 60 * 1000);
      // The job runs every minute; a short grace period avoids missing a send on restart.
      if (now < due || now >= new Date(due.getTime() + 10 * 60 * 1000)) continue;
      if (existsDelivery.get(booking.id, offset)) continue;
      const details = JSON.parse(booking.booking_json);
      const child = details.child || 'ребёнка';
      const lead = offset === 24 * 60 ? 'через 24 часа' : 'через 2 часа';
      const [year, month, day] = booking.date.split('-');
      const dateLabel = `${day}.${month}.${year}`;
      const text = `Напоминание: ${lead} факультатив для ${child} — ${dateLabel} в ${booking.time}, площадка «${station.name}».`;
      try {
        await sendMessage(booking.platform, booking.subscriber_chat_id || booking.chat_id, text, booking.external_user_id);
        remember.run(booking.id, offset, now.toISOString());
      } catch (error) {
        console.error(`Booking reminder delivery failed for ${booking.id}:`, error.message);
      }
    }
  }
}

function nextStaffHour(instant, timezone) {
  const local = localClock(instant, timezone);
  if (local.hour >= 23) return localDateTimeToUtc(datePlusDays(local.date, 1), '08:00', timezone);
  if (local.hour < 8) return localDateTimeToUtc(local.date, '08:00', timezone);
  return instant;
}

function dueForStaff(now, due, start, timezone) {
  const allowed = nextStaffHour(due, timezone);
  return now >= allowed && now < new Date(allowed.getTime() + 15 * 60_000) && allowed < start && now < start;
}

function hasStaffNotice(baseKey) {
  return Boolean(db.prepare(`SELECT 1 FROM staff_notifications WHERE dedupe_key LIKE ? LIMIT 1`).get(`${baseKey}:%`));
}

async function deliverTeacherLessonReminders(now = new Date()) {
  const sessions = db.prepare(`SELECT s.* FROM staff_lesson_confirmations s WHERE s.active=1 AND EXISTS (
      SELECT 1 FROM booking_requests b WHERE b.location_index=s.location_index AND b.date=s.date AND b.time=s.time AND b.status='confirmed'
    ) ORDER BY s.date,s.time`).all();
  for (const session of sessions) {
    const site = STATIONS[session.location_index];
    if (!site) continue;
    const start = localDateTimeToUtc(session.date, session.time, site.timezone);
    if (Number.isNaN(start.getTime()) || start <= now) continue;
    const previousEvening = localDateTimeToUtc(previousDate(session.date), '21:00', site.timezone);
    const morning = localDateTimeToUtc(session.date, '08:00', site.timezone);
    const oneHour = new Date(start.getTime() - 60 * 60_000);
    const label = `${session.elective || 'факультатив'} — ${session.date} в ${session.time}, ${site.name}`;
    const createAck = () => [{ action: 'lesson_ack', sessionKey: session.session_key, text: 'Принял, буду' }];

    if (!session.confirmed_at) {
      for (const [phase, due, text] of [
        ['tomorrow', previousEvening, `Завтра у тебя занятие: ${label}. Не забудь! Подтверди, что придёшь.`],
        ['today', morning, `Доброе утро! Сегодня у тебя занятие: ${label}. Подтверди, что придёшь.`],
      ]) {
        const key = `lesson-reminder:${session.session_key}:${phase}`;
        if (!hasStaffNotice(key) && dueForStaff(now, due, start, site.timezone)) {
          const queued = queueStaffNotification({ dedupeKey: key, role: 'teacher', teacherName: session.teacher_name,
            timezone: site.timezone, text, actionButtons: createAck() });
          if (queued) db.prepare(`UPDATE staff_lesson_confirmations SET first_notified_at=COALESCE(first_notified_at,?), last_reminded_at=? WHERE session_key=?`)
            .run(now.toISOString(), now.toISOString(), session.session_key);
        }
      }
    }

    const hourKey = `lesson-reminder:${session.session_key}:one-hour`;
    if (!hasStaffNotice(hourKey) && dueForStaff(now, oneHour, start, site.timezone)) {
      const text = `До занятия один час: ${label}.${session.confirmed_at ? '' : ' Подтверди, что придёшь.'}`;
      const queued = queueStaffNotification({ dedupeKey: hourKey, role: 'teacher', teacherName: session.teacher_name,
        timezone: site.timezone, text, actionButtons: session.confirmed_at ? [] : createAck() });
      if (queued && !session.confirmed_at) db.prepare('UPDATE staff_lesson_confirmations SET last_reminded_at=? WHERE session_key=?')
        .run(now.toISOString(), session.session_key);
    }

    if (!session.confirmed_at && session.last_reminded_at) {
      const repeatDue = nextStaffHour(new Date(new Date(session.last_reminded_at).getTime() + 60 * 60_000), site.timezone);
      const repeatKey = `lesson-reminder:${session.session_key}:repeat:${repeatDue.toISOString().slice(0,16)}`;
      if (!hasStaffNotice(repeatKey) && now >= repeatDue && repeatDue < start && now < start) {
        const queued = queueStaffNotification({ dedupeKey: repeatKey, role: 'teacher', teacherName: session.teacher_name,
          timezone: site.timezone, text: `Напоминание: нужно подтвердить, что ты придёшь на занятие ${label}.`, actionButtons: createAck() });
        if (queued) db.prepare('UPDATE staff_lesson_confirmations SET last_reminded_at=? WHERE session_key=?')
          .run(now.toISOString(), session.session_key);
      }
    }

    if (!session.confirmed_at && !session.escalated_at) {
      const alertDue = nextStaffHour(new Date(start.getTime() - 4 * 60 * 60_000), site.timezone);
      if (now >= alertDue && alertDue < start && now < start) {
        const queued = queueStaffNotification({ dedupeKey: `lesson-unconfirmed:${session.session_key}`, role: 'curator',
          timezone: site.timezone,
          text: `Преподаватель ${session.teacher_name} не подтвердил присутствие на занятии ${label}.` });
        if (queued) db.prepare('UPDATE staff_lesson_confirmations SET escalated_at=? WHERE session_key=?')
          .run(now.toISOString(), session.session_key);
      }
    }
  }
}

function upcomingMonday(date) {
  return datePlusDays(mondayOf(date), 7);
}

function weeklySlotsPreview(teacherName, weekStart) {
  const sourceStart = datePlusDays(weekStart, -7), sourceEnd = datePlusDays(sourceStart, 6);
  const rows = db.prepare(`SELECT loc,date,time FROM proposals
    WHERE teacher=? AND date BETWEEN ? AND ? AND status IN ('open','confirmed')
    UNION SELECT location_index AS loc,date,time FROM schedule_slots
    WHERE teacher=? AND date BETWEEN ? AND ?
    ORDER BY date,time,loc`).all(teacherName, sourceStart, sourceEnd, teacherName, sourceStart, sourceEnd);
  if (!rows.length) return 'На предыдущей неделе слотов в расписании не нашёл.';
  const days = ['воскресенье','понедельник','вторник','среду','четверг','пятницу','субботу'];
  const labels = rows.map(row => {
    const day = new Date(`${row.date}T12:00:00Z`).getUTCDay();
    const place = STATIONS[row.loc]?.name.split(' — ')[0] || 'площадка';
    return `${days[day]} в ${row.time} · ${place}`;
  });
  return `На предыдущей неделе были слоты: ${labels.join('; ')}. Повторить на следующей?`;
}

function hasTeacherWeekSubmission(teacherName, weekStart) {
  return Boolean(db.prepare(`SELECT 1 FROM proposals WHERE teacher=? AND date BETWEEN ? AND ? AND status IN ('open','confirmed') LIMIT 1`)
    .get(teacherName, weekStart, datePlusDays(weekStart, 6)));
}

async function deliverWeeklyTeacherPrompts(now = new Date()) {
  const local = localClock(now, 'Europe/Moscow');
  if (local.weekday === 'Wed' && local.hour >= 10 || local.weekday === 'Thu' && local.hour < 12) {
    const weekStart = upcomingMonday(local.date);
    const names = db.prepare(`SELECT name AS teacher FROM teachers UNION SELECT DISTINCT teacher FROM schedule_slots WHERE teacher<>''
      UNION SELECT DISTINCT teacher_name AS teacher FROM staff_subscriptions WHERE role='teacher' AND teacher_name IS NOT NULL`).all().map(row => row.teacher);
    const dueAt = new Date().toISOString();
    for (const teacherName of names) {
      if (db.prepare("SELECT 1 FROM teacher_weekly_prompts WHERE teacher_name=? AND week_start=? AND source='manual'")
        .get(teacherName, weekStart)) continue;
      db.prepare(`INSERT OR IGNORE INTO teacher_weekly_prompts(teacher_name,week_start,requested_at,source)
        VALUES(?,?,?,'automatic')`).run(teacherName, weekStart, dueAt);
      const text = `${weeklySlotsPreview(teacherName, weekStart)}\nЕсли всё верно, нажми «Повторить слоты». Иначе выбери «Отметить новые».`;
      queueStaffNotification({ dedupeKey: `weekly-prompt:${teacherName}:${weekStart}`, role: 'teacher', teacherName,
        timezone: 'Europe/Moscow', text, actionButtons: [
          { action: 'week_repeat', weekStart, text: 'Повторить слоты' },
          { action: 'week_edit', weekStart, text: 'Отметить новые' },
        ] });
    }
  }

  const prompts = db.prepare(`SELECT * FROM teacher_weekly_prompts WHERE source='automatic' AND (response IS NULL OR response='edit')`).all();
  for (const prompt of prompts) {
    if (hasTeacherWeekSubmission(prompt.teacher_name, prompt.week_start)) continue;
    const weekMonday = new Date(`${prompt.week_start}T12:00:00Z`);
    weekMonday.setUTCDate(weekMonday.getUTCDate() - 7);
    const wednesday = datePlusDays(mondayOf(weekMonday.toISOString().slice(0,10)), 2);
    const thursday = datePlusDays(wednesday, 1);
    const checkpoints = [
      [`${wednesday}T18:00`, `weekly-reminder:${prompt.teacher_name}:${prompt.week_start}:wed-evening`],
      [`${thursday}T09:00`, `weekly-reminder:${prompt.teacher_name}:${prompt.week_start}:thu-morning`],
      [`${thursday}T11:00`, `weekly-reminder:${prompt.teacher_name}:${prompt.week_start}:thu-last`],
    ];
    for (const [localDue, key] of checkpoints) {
      const due = localDateTimeToUtc(localDue.slice(0,10), localDue.slice(11)+':00', 'Europe/Moscow');
      if (now < due || now >= new Date(due.getTime()+15*60_000) || hasStaffNotice(key)) continue;
      queueStaffNotification({ dedupeKey: key, role: 'teacher', teacherName: prompt.teacher_name, timezone: 'Europe/Moscow',
        text: hasTeacherWeekSubmission(prompt.teacher_name, prompt.week_start)
          ? `Не забудь проверить отправленные слоты на неделю с ${prompt.week_start}.`
          : `Пожалуйста, внеси слоты на неделю с ${prompt.week_start}. Их можно повторить или отметить новые в кабинете.` ,
        actionButtons: [
          { action: 'week_repeat', weekStart: prompt.week_start, text: 'Повторить слоты' },
          { action: 'week_edit', weekStart: prompt.week_start, text: 'Отметить новые' },
        ] });
    }

    const deadlineDate = datePlusDays(prompt.week_start, -4), deadline = localDateTimeToUtc(deadlineDate, '12:00', 'Europe/Moscow');
    if (now >= deadline && !prompt.escalated_at && !hasTeacherWeekSubmission(prompt.teacher_name, prompt.week_start)) {
      const queued = queueStaffNotification({ dedupeKey: `weekly-missing:${prompt.teacher_name}:${prompt.week_start}`,
        role: 'curator', timezone: 'Europe/Moscow',
        text: `Преподаватель ${prompt.teacher_name} не внёс слоты на неделю с ${prompt.week_start} до четверга, 12:00.` });
      if (queued) db.prepare('UPDATE teacher_weekly_prompts SET escalated_at=? WHERE teacher_name=? AND week_start=?')
        .run(now.toISOString(), prompt.teacher_name, prompt.week_start);
    }
  }
}

async function handleIncoming({ platform, externalUserId, chatId, text, startPayload, displayName, sourceMessageId }) {
  if (!externalUserId || !chatId || !text) return;
  const incoming = text.trim();
  const now = new Date().toISOString();
  if (startPayload?.startsWith('staff_')) {
    const tokenHash = bookingTokenHash(startPayload.slice('staff_'.length));
    const invite = db.prepare(`SELECT * FROM staff_invites WHERE token_hash=? AND used_at IS NULL AND expires_at>?`).get(tokenHash, now);
    if (!invite) {
      await sendMessage(platform, chatId, 'Приглашение сотрудника недействительно или уже использовано. Попросите куратора создать новую ссылку.');
      return;
    }
    db.prepare('UPDATE staff_invites SET used_at=? WHERE token_hash=? AND used_at IS NULL').run(now, tokenHash);
    db.prepare(`INSERT INTO staff_subscriptions(platform,external_user_id,chat_id,role,teacher_name,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(platform,external_user_id) DO UPDATE SET
      chat_id=excluded.chat_id,role=excluded.role,teacher_name=excluded.teacher_name,updated_at=excluded.updated_at`)
      .run(platform,String(externalUserId),String(chatId),invite.role,invite.teacher_name,now,now);
    await sendMessage(platform,chatId,invite.role==='curator'
      ? 'Аккаунт куратора подключён отдельно от подписок родителей. Сюда придут уведомления о новых записях и неподтверждённых занятиях.'
      : `Аккаунт преподавателя ${invite.teacher_name} подключён отдельно от подписок родителей. Сюда придут уведомления о расписании и занятиях.`);
    return;
  }
  db.prepare(`INSERT OR IGNORE INTO inbox_messages
    (id, platform, external_user_id, direction, text, source_message_id, created_at)
    VALUES (?, ?, ?, 'incoming', ?, ?, ?)`)
    .run(randomUUID(), platform, String(externalUserId), incoming, sourceMessageId ? String(sourceMessageId) : null, now);
  if (!startPayload) {
    try {
      await forwardIncomingMessage({ platform, externalUserId, displayName: displayName || 'Клиент', text: incoming, sourceMessageId }, db);
    } catch (error) {
      console.error('amoCRM incoming message sync failed:', error.message);
    }
  }
  if (startPayload?.startsWith('book_')) {
    const now = new Date().toISOString();
    const tokenHash = bookingTokenHash(startPayload);
    const request = db.prepare(`SELECT * FROM booking_requests WHERE token_hash = ? AND status IN ('pending','confirmed') AND expires_at > ?`)
      .get(tokenHash, now);
    if (!request) {
      await sendMessage(platform, chatId, 'Ссылка для подтверждения записи недействительна или устарела. Вернитесь на сайт и создайте новую запись.');
      return;
    }
    if (request.external_user_id && (request.platform !== platform || request.external_user_id !== String(externalUserId))) {
      await sendMessage(platform, chatId, 'Эта запись уже привязана к другому аккаунту бота. Если это ошибка, напишите куратору.');
      return;
    }
    const updated = db.prepare(`UPDATE booking_requests SET status = 'confirmed', platform = ?, external_user_id = ?, chat_id = ?, confirmed_at = COALESCE(confirmed_at, ?)
      WHERE id = ? AND status IN ('pending','confirmed') AND expires_at > ? AND (external_user_id IS NULL OR (platform=? AND external_user_id=?))`)
      .run(platform, String(externalUserId), String(chatId), now, request.id, now, platform, String(externalUserId));
    if (!updated.changes) {
      await sendMessage(platform, chatId, 'Эта запись уже подтверждена или время подтверждения истекло.');
      return;
    }
    const booking = JSON.parse(request.booking_json);
    const station = STATIONS[booking.loc];
    saveSubscriber({ platform, externalUserId, chatId, state: 'registered', childName: booking.child, stationCode: station?.code });
    await sendMessage(platform, chatId, `Спасибо! Запись ребёнка ${booking.child} на ${booking.date} в ${booking.time} подтверждена. Будем на связи.`);
    return;
  }
  if (incoming === '/start' || incoming.toLowerCase() === 'начать') {
    saveSubscriber({ platform, externalUserId, chatId, state: 'awaiting_child_name' });
    await sendMessage(platform, chatId, INTRO);
    return;
  }

  const subscriber = getSubscriber(platform, externalUserId);
  if (!subscriber) {
    saveSubscriber({ platform, externalUserId, chatId, state: 'awaiting_child_name' });
    await sendMessage(platform, chatId, INTRO);
    return;
  }

  if (subscriber.state === 'awaiting_child_name') {
    if (incoming.split(/\s+/).filter(Boolean).length < 2) {
      await sendMessage(platform, chatId, 'Пожалуйста, укажите ФИО ребёнка полностью.');
      return;
    }
    saveSubscriber({ platform, externalUserId, chatId, state: 'awaiting_station', childName: incoming });
    await sendMessage(platform, chatId, stationPrompt());
    return;
  }

  if (subscriber.state === 'awaiting_station') {
    const selected = STATIONS[Number(incoming) - 1] || STATIONS.find(site => site.code === incoming || site.name.toLowerCase() === incoming.toLowerCase());
    if (!selected) {
      await sendMessage(platform, chatId, `Не нашёл такую площадку. Отправьте номер от 1 до ${STATIONS.length}.\n${stationPrompt()}`);
      return;
    }
    saveSubscriber({ platform, externalUserId, chatId, state: 'registered', stationCode: selected.code });
    await sendMessage(platform, chatId, `Спасибо! Записал площадку: ${selected.name}. Буду присылать напоминания о факультативах и новости Алгоритмики.`);
    return;
  }

  if (incoming === '/help') await sendMessage(platform, chatId, 'Я присылаю напоминания о факультативах и новости Алгоритмики. Чтобы изменить данные, отправьте /start.');
}

async function answerBotCallback(platform, callbackId) {
  if (!callbackId) return;
  try {
    const url = platform === 'telegram'
      ? `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`
      : `https://platform-api2.max.ru/answers?callback_id=${encodeURIComponent(callbackId)}`;
    const body = platform === 'telegram' ? { callback_query_id: callbackId } : {};
    await fetch(url, { method: 'POST', headers: platform === 'telegram'
      ? { 'content-type': 'application/json' }
      : { Authorization: process.env.MAX_BOT_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch (error) {
    console.error(`${platform} callback acknowledgement failed:`, error.message);
  }
}

async function handleStaffCallback({ platform, externalUserId, chatId, callbackId, callbackData }) {
  await answerBotCallback(platform, callbackId);
  if (!externalUserId || !callbackData) return;
  const now = new Date().toISOString();
  const tokenHash = bookingTokenHash(callbackData);
  const action = db.prepare(`SELECT * FROM staff_actions WHERE token_hash=? AND platform=? AND external_user_id=? AND used_at IS NULL AND expires_at>?`)
    .get(tokenHash, platform, String(externalUserId), now);
  if (!action) {
    if (chatId) await sendMessage(platform, chatId, 'Эта кнопка устарела. Откройте последнее сообщение от бота и нажмите кнопку там.');
    return;
  }
  const staff = db.prepare('SELECT role, teacher_name FROM staff_subscriptions WHERE platform=? AND external_user_id=?')
    .get(platform, String(externalUserId));
  if (!staff || staff.role !== action.role || (action.teacher_name && staff.teacher_name !== action.teacher_name)) return;
  db.prepare('UPDATE staff_actions SET used_at=? WHERE token_hash=? AND used_at IS NULL').run(now, tokenHash);

  if (action.action === 'lesson_ack' && action.session_key && action.role === 'teacher') {
    const result = db.prepare('UPDATE staff_lesson_confirmations SET confirmed_at=COALESCE(confirmed_at, ?) WHERE session_key=? AND teacher_name=?')
      .run(now, action.session_key, staff.teacher_name);
    await sendMessage(platform, chatId, result.changes ? 'Спасибо, отметку о присутствии принял.' : 'Не нашёл занятие для подтверждения. Напишите куратору, если это занятие актуально.');
    return;
  }

  if (action.action === 'week_repeat' && action.week_start && action.role === 'teacher') {
    const sourceStart = datePlusDays(action.week_start, -7), sourceEnd = datePlusDays(sourceStart, 6);
    const rows = db.prepare(`SELECT loc,date,time FROM proposals
      WHERE teacher=? AND date BETWEEN ? AND ? AND status IN ('open','confirmed')
      UNION SELECT location_index AS loc,date,time FROM schedule_slots
      WHERE teacher=? AND date BETWEEN ? AND ?
      ORDER BY date,time,loc`).all(staff.teacher_name, sourceStart, sourceEnd, staff.teacher_name, sourceStart, sourceEnd);
    const addProposal = db.prepare(`INSERT INTO proposals (teacher,loc,date,time,status,updated_at)
      VALUES (?,?,?,?,'open',?) ON CONFLICT(teacher,loc,date,time) DO NOTHING`);
    let copied = 0;
    for (const row of rows) {
      const nextDate = datePlusDays(row.date, 7);
      const result = addProposal.run(staff.teacher_name, row.loc, nextDate, row.time, now);
      copied += result.changes;
    }
    const alreadySubmitted = hasTeacherWeekSubmission(staff.teacher_name, action.week_start);
    const response = rows.length ? 'repeat' : 'edit';
    db.prepare(`INSERT INTO teacher_weekly_prompts(teacher_name, week_start, requested_at, responded_at, response)
      VALUES(?,?,?,?,?) ON CONFLICT(teacher_name, week_start) DO UPDATE SET responded_at=excluded.responded_at, response=excluded.response`)
      .run(staff.teacher_name, action.week_start, now, now, response);
    const editUrl = rows.length ? '' : teacherAvailabilityUrl(staff.teacher_name, action.week_start);
    await sendMessage(platform, chatId, rows.length
      ? alreadySubmitted && !copied
        ? `На неделю с ${action.week_start} расписание уже отправлено или скопировано ранее.`
        : `Слоты на неделю с ${action.week_start} скопированы и отправлены куратору на подтверждение (${copied} новых позиций).`
      : `В расписании за предыдущую неделю слотов не нашёл. ${editUrl ? `Отметь новые здесь: ${editUrl}` : 'Попроси куратора открыть форму внесения слотов.'}`);
    return;
  }

  if (action.action === 'week_edit' && action.week_start && action.role === 'teacher') {
    db.prepare(`INSERT INTO teacher_weekly_prompts(teacher_name, week_start, requested_at, responded_at, response)
      VALUES(?,?,?,?,'edit') ON CONFLICT(teacher_name, week_start) DO UPDATE SET responded_at=excluded.responded_at, response='edit'`)
      .run(staff.teacher_name, action.week_start, now, now);
    const url = teacherAvailabilityUrl(staff.teacher_name, action.week_start);
    await sendMessage(platform, chatId, url
      ? `Отметь доступное время на неделю с ${action.week_start}: ${url}`
      : 'Ссылка на кабинет ещё не настроена. Попроси куратора выдать приглашение для внесения слотов.');
  }
}

function parseTelegram(update) {
  if (update.callback_query) {
    const callback = update.callback_query;
    return { callback: true, platform: 'telegram', externalUserId: callback.from?.id,
      chatId: callback.message?.chat?.id, callbackId: callback.id, callbackData: callback.data };
  }
  const message = update.message || update.edited_message;
  if (!message) return null;
  const text = message.text || '';
  const startPayload = text.match(/^\/start(?:@\w+)?\s+([^\s]+)/i)?.[1];
  return {
    platform: 'telegram', externalUserId: message.from?.id, chatId: message.chat?.id, text, startPayload,
    displayName: [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' '),
    sourceMessageId: message.message_id || update.update_id,
  };
}

async function telegramApi(method, payload, timeoutMs = 15_000) {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error('Telegram bot token is not configured');
  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
  });
  let result = {};
  try { result = await response.json(); } catch {}
  if (!response.ok || !result.ok) throw new Error(`Telegram ${method} failed (${response.status})`);
  return result.result;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startTelegramPolling() {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.error('Telegram polling is enabled, but TELEGRAM_BOT_TOKEN is not configured');
    return;
  }

  let offset = Number(db.prepare("SELECT value FROM app_meta WHERE key='telegram_update_offset'").get()?.value) || undefined;
  try {
    await telegramApi('deleteWebhook', { drop_pending_updates: false });
    console.log('Telegram polling enabled; webhook removed without dropping pending updates');
  } catch (error) {
    console.error('Telegram webhook removal failed:', error.message);
  }

  while (true) {
    try {
      const updates = await telegramApi('getUpdates', {
        ...(offset ? { offset } : {}), timeout: 25,
        allowed_updates: ['message', 'edited_message', 'callback_query'],
      }, 35_000);
      for (const update of updates || []) {
        const incoming = parseTelegram(update);
        if (incoming?.callback) await handleStaffCallback(incoming);
        else if (incoming) await handleIncoming(incoming);
        offset = Number(update.update_id) + 1;
        db.prepare(`INSERT INTO app_meta(key,value) VALUES('telegram_update_offset',?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(offset));
      }
    } catch (error) {
      console.error('Telegram polling failed:', error.message);
      await delay(5_000);
    }
  }
}

function parseMax(update) {
  if (update.update_type === 'message_callback') {
    return { callback: true, platform: 'max', externalUserId: update.callback?.user?.user_id,
      chatId: update.message?.recipient?.chat_id, callbackId: update.callback?.callback_id, callbackData: update.callback?.payload };
  }
  if (update.update_type === 'bot_started') {
    return {
      platform: 'max', externalUserId: update.user?.user_id,
      chatId: update.chat_id, text: '/start', startPayload: update.payload,
      displayName: update.user?.name || [update.user?.first_name, update.user?.last_name].filter(Boolean).join(' '),
      sourceMessageId: update.timestamp,
    };
  }
  const message = update.message || update;
  const body = message.body || {};
  return {
    platform: 'max', externalUserId: message.sender?.user_id ?? message.sender?.userId,
    chatId: message.recipient?.chat_id ?? message.recipient?.chatId,
    text: body.text ?? message.text,
    displayName: message.sender?.name || [message.sender?.first_name, message.sender?.last_name].filter(Boolean).join(' '),
    sourceMessageId: body.mid || message.message_id || update.timestamp,
  };
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(join(here, '..', 'index.html')));
    }

    if (req.method === 'GET' && path === '/intensive-form.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(join(here, '..', 'intensive-form.html')));
    }

    if (req.method === 'GET' && path === '/ai-class') {
      res.writeHead(301, { location: '/ai-class/' , 'x-robots-tag': 'noindex, nofollow' });
      return res.end();
    }

    if (req.method === 'GET' && (path === '/ai-class/' || path === '/ai-class/index.html' || path === '/ai-class/style.css')) {
      const file = path.endsWith('.css') ? 'style.css' : 'index.html';
      const contentType = file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8';
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-cache', 'x-robots-tag': 'noindex, nofollow' });
      return res.end(readFileSync(join(here, '..', 'ai-class', 'site', file)));
    }

    if (req.method === 'GET' && (path === '/ai-class/curator' || path === '/ai-class/curator.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-robots-tag': 'noindex, nofollow' });
      return res.end(readFileSync(join(here, '..', 'ai-class', 'site', 'curator.html')));
    }

    if (path.startsWith('/ai-class/api/')) {
      const upstreamPath = path.slice('/ai-class'.length);
      const upstreamUrl = `http://127.0.0.1:8081${upstreamPath}${new URL(req.url, 'http://localhost').search}`;
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readRawBody(req);
      const upstream = await fetch(upstreamUrl, {
        method: req.method,
        headers: {
          ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
          ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
          ...(req.headers['x-forwarded-for'] ? { 'x-real-ip': req.headers['x-forwarded-for'].split(',')[0].trim() } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(15_000),
      });
      const headers = { 'cache-control': 'no-store' };
      for (const name of ['content-type', 'content-disposition']) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      res.writeHead(upstream.status, headers);
      return res.end(Buffer.from(await upstream.arrayBuffer()));
    }

    if (req.method === 'GET' && path === '/ai-intensive-junior.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(join(here, '..', 'ai-intensive-junior.html')));
    }

    if (req.method === 'GET' && path === '/ai-intensive.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(join(here, '..', 'ai-intensive.html')));
    }

    if (req.method === 'GET' && path === '/intensive-admin.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(join(here, '..', 'intensive-admin.html')));
    }

    if (req.method === 'GET' && path === '/api/intensive-cities') return json(res, 200, intensiveCities);

    if (req.method === 'POST' && path === '/api/intensive-bookings') {
      const body = await readBody(req);
      const city = String(body.city || '').trim();
      const name = String(body.name || '').trim().replace(/\s+/g, ' ');
      if (!intensiveCities.includes(city) || name.length < 2 || name.length > 120) {
        return json(res, 400, { error: 'Укажите город и имя (от 2 до 120 символов).' });
      }
      const id = randomUUID(), createdAt = new Date().toISOString();
      db.prepare('INSERT INTO intensive_bookings(id, city, name, created_at) VALUES(?,?,?,?)')
        .run(id, city, name, createdAt);
      return json(res, 201, { id, city, name, createdAt });
    }

    if (req.method === 'POST' && path === '/api/ai-intensive-leads') {
      const body = await readBody(req);
      const firstName = String(body.firstName || '').trim().replace(/\s+/g, ' ');
      const lastName = String(body.lastName || '').trim().replace(/\s+/g, ' ');
      const age = Number(body.age);
      const program = body.program || 'senior';
      const validAge = program === 'junior' ? age >= 8 && age <= 11 : program === 'senior' && age >= 12 && age <= 17;
      const digits = String(body.phone || '').replace(/\D/g, '');
      const phone = digits.length === 11 && /^[78]/.test(digits) ? '+7' + digits.slice(1) : '';
      if (firstName.length < 2 || firstName.length > 120 || lastName.length < 2 || lastName.length > 120
        || !Number.isInteger(age) || !validAge || !phone || body.consent !== true) {
        return json(res, 400, { error: 'Проверьте имя, фамилию, возраст, телефон и согласие.' });
      }
      const cleanUtm = value => String(value || '').trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 160);
      const id = randomUUID(), createdAt = new Date().toISOString();
      db.prepare('INSERT INTO intensive_bookings (id, city, name, created_at, child_age, phone, consent, utm_source, utm_medium, utm_campaign, utm_content, utm_term) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, program === 'junior' ? 'Создаю с ИИ · 8–11' : 'ИИ-интенсив', firstName + ' ' + lastName, createdAt, age, phone, 1,
          cleanUtm(body.utmSource), cleanUtm(body.utmMedium), cleanUtm(body.utmCampaign),
          cleanUtm(body.utmContent), cleanUtm(body.utmTerm));
      return json(res, 201, { ok: true, id });
    }

    if (req.method === 'GET' && path === '/api/intensive-bookings') {
      if (!needsRole(req, res, ['curator'])) return;
      return json(res, 200, db.prepare(`SELECT id, city, name, created_at AS createdAt, child_age AS childAge, phone,
        utm_source AS utmSource, utm_medium AS utmMedium, utm_campaign AS utmCampaign,
        utm_content AS utmContent, utm_term AS utmTerm FROM intensive_bookings ORDER BY created_at DESC`).all());
    }

    // Презентация и инструкция «Радар»: только файлы из папки guide (страница и картинки), без выхода за её пределы.
    if (req.method === 'GET' && (path === '/guide' || path === '/guide/' || /^\/guide\/(index\.html|img\/[a-z0-9-]+\.(png|jpg|webp))$/.test(path))) {
      if (path === '/guide') { res.writeHead(301, { location: '/guide/' }); return res.end(); }
      const file = path === '/guide/' ? 'index.html' : path.slice('/guide/'.length);
      const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.png') ? 'image/png' : file.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
      try {
        const body = readFileSync(join(here, '..', 'guide', file));
        res.writeHead(200, { 'content-type': type, 'cache-control': file.endsWith('.html') ? 'no-cache' : 'public, max-age=86400' });
        return res.end(body);
      } catch { return json(res, 404, { error: 'Not found' }); }
    }

    if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true, reminderOffsetsMinutes: REMINDER_OFFSETS, stations: STATIONS.length });

    if (req.method === 'POST' && path === '/api/auth') {
      const body = await readBody(req);
      const role = body.role === 'curator' ? 'curator' : body.role === 'teacher' ? 'teacher' : null;
      const expected = role === 'curator' ? curatorPassword : role === 'teacher' ? teacherPassword : null;
      return role && secretMatches(body.password, expected)
        ? json(res, 200, { ok: true, role })
        : json(res, 401, { error: 'invalid_credentials' });
    }

    if (req.method === 'POST' && path === '/api/staff/invites') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req), role = body.role === 'curator' ? 'curator' : body.role === 'teacher' ? 'teacher' : '';
      const teacherName = role === 'teacher' ? cleanText(body.teacherName, 80) : null;
      if (!role || (role === 'teacher' && !db.prepare('SELECT 1 FROM teachers WHERE name=?').get(teacherName))) {
        return json(res, 400, { error: 'Выберите сотрудника из справочника.' });
      }
      const token = createOneTimeToken(), createdAt = new Date(), expiresAt = new Date(createdAt.getTime()+48*60*60_000);
      db.prepare('INSERT INTO staff_invites(token_hash,role,teacher_name,created_at,expires_at) VALUES(?,?,?,?,?)')
        .run(bookingTokenHash(token), role, teacherName, createdAt.toISOString(), expiresAt.toISOString());
      return json(res, 201, { role, teacherName, expiresAt: expiresAt.toISOString(),
        links: { telegram: botStartLink('telegram', `staff_${token}`), max: botStartLink('max', `staff_${token}`) } });
    }

    if (req.method === 'GET' && path === '/api/staff/subscriptions') {
      if (!needsRole(req, res, ['curator'])) return;
      return json(res, 200, db.prepare(`SELECT role,teacher_name AS teacherName,platform,created_at AS createdAt
        FROM staff_subscriptions ORDER BY role,teacher_name,platform`).all());
    }

    if (req.method === 'GET' && path === '/api/inbox') {
      if (!needsRole(req, res, ['curator'])) return;
      const rows = db.prepare(`SELECT s.platform, s.external_user_id AS externalUserId,
        s.chat_id AS chatId, s.child_name AS childName, s.station_code AS stationCode,
        m.text AS lastMessage, m.direction AS lastDirection, m.created_at AS lastAt,
        (SELECT COUNT(*) FROM inbox_messages unread
          WHERE unread.platform=s.platform AND unread.external_user_id=s.external_user_id
          AND unread.direction='incoming' AND unread.created_at>COALESCE(t.read_at,'')) AS unread
        FROM subscribers s
        JOIN inbox_messages m ON m.id=(SELECT latest.id FROM inbox_messages latest
          WHERE latest.platform=s.platform AND latest.external_user_id=s.external_user_id
          ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1)
        LEFT JOIN inbox_threads t ON t.platform=s.platform AND t.external_user_id=s.external_user_id
        ORDER BY m.created_at DESC LIMIT 300`).all();
      return json(res, 200, rows);
    }

    const inboxThread = path.match(/^\/api\/inbox\/(telegram|max)\/([^/]+)(?:\/messages)?$/);
    if (inboxThread && req.method === 'GET') {
      if (!needsRole(req, res, ['curator'])) return;
      const platform = inboxThread[1], externalUserId = decodeURIComponent(inboxThread[2]);
      const subscriber = getSubscriber(platform, externalUserId);
      if (!subscriber) return json(res, 404, { error: 'subscriber_not_found' });
      const readAt = new Date().toISOString();
      db.prepare(`INSERT INTO inbox_threads(platform, external_user_id, read_at) VALUES(?,?,?)
        ON CONFLICT(platform, external_user_id) DO UPDATE SET read_at=excluded.read_at`)
        .run(platform, externalUserId, readAt);
      const messages = db.prepare(`SELECT id, direction, text, created_at AS createdAt
        FROM inbox_messages WHERE platform=? AND external_user_id=?
        ORDER BY created_at ASC, rowid ASC LIMIT 1000`).all(platform, externalUserId);
      return json(res, 200, { subscriber: { platform, externalUserId, childName: subscriber.child_name, stationCode: subscriber.station_code }, messages });
    }

    const inboxReply = path.match(/^\/api\/inbox\/(telegram|max)\/([^/]+)\/messages$/);
    if (inboxReply && req.method === 'POST') {
      if (!needsRole(req, res, ['curator'])) return;
      const platform = inboxReply[1], externalUserId = decodeURIComponent(inboxReply[2]);
      const subscriber = getSubscriber(platform, externalUserId);
      if (!subscriber) return json(res, 404, { error: 'subscriber_not_found' });
      const body = await readBody(req);
      const messageText = typeof body.text === 'string' ? body.text.trim() : '';
      if (!messageText || messageText.length > 4000) return json(res, 400, { error: 'invalid_message' });
      try {
        await sendMessage(platform, subscriber.chat_id, messageText, externalUserId);
      } catch (error) {
        console.error(`${platform} curator reply failed:`, error.message);
        return json(res, 502, { error: 'message_delivery_failed' });
      }
      const createdAt = new Date().toISOString();
      const id = randomUUID();
      db.prepare(`INSERT INTO inbox_messages(id, platform, external_user_id, direction, text, created_at)
        VALUES (?, ?, ?, 'outgoing', ?, ?)`).run(id, platform, externalUserId, messageText, createdAt);
      return json(res, 201, { id, createdAt });
    }

    if (req.method === 'GET' && path === '/api/schedule') {
      const rows = db.prepare('SELECT location_index AS loc, age_group AS age, date, time, elective, teacher, capacity, duration FROM schedule_slots ORDER BY date, time, location_index, age_group').all();
      const today = new Date().toISOString().slice(0, 10);
      return json(res, 200, rows.map(row => ({ ...row,
        reserve: row.teacher && row.date >= today ? reserveTeachers(row.loc, row.date, toMin(row.time), toMin(row.time) + row.duration, row.teacher) : [] })));
    }

    if (req.method === 'GET' && path === '/api/teacher-group-schedule') {
      const role = needsRole(req, res, ['curator', 'teacher']);
      if (!role) return;
      try {
        const data = JSON.parse(readFileSync(join(here, 'teacher-groups.json'), 'utf8'));
        const sourceGroups = Array.isArray(data) ? data : data.groups;
        const groups = Array.isArray(sourceGroups) ? sourceGroups.map(group => ({ teacher: String(group.teacher || ''), weekday: Number(group.weekday), time: String(group.time || ''), loc: Number(group.loc ?? group.locationIndex) })).filter(group => group.teacher && Number.isInteger(group.weekday) && group.weekday >= 0 && group.weekday <= 6 && /^\d{2}:\d{2}$/.test(group.time) && Number.isInteger(group.loc)) : [];
        const requestedTeacher = new URL(req.url, 'http://localhost').searchParams.get('teacher');
        const visibleGroups = role === 'teacher' ? groups.filter(group => group.teacher === requestedTeacher) : groups;
        return json(res, 200, { configured: groups.length > 0, groups: visibleGroups, validFrom: data.validFrom || '', validTo: data.validTo || '' });
      } catch {
        return json(res, 200, { configured: false, groups: [] });
      }
    }

    if (req.method === 'POST' && path === '/api/schedule') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      if (!Array.isArray(body.slots) || body.slots.length > 500) return json(res, 400, { error: 'invalid_slots' });
      const saveSlot = db.prepare('INSERT INTO schedule_slots (location_index, age_group, date, time, elective, teacher, capacity) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(location_index, age_group, date, time) DO UPDATE SET elective=excluded.elective, teacher=excluded.teacher');
      for (const slot of body.slots) {
        const loc = Number(slot.loc);
        if (!venueById(loc) ||
            !['under', 'over'].includes(slot.age) ||
            !/^\d{4}-\d{2}-\d{2}$/.test(slot.date || '') ||
            !/^(?:[01]\d|2[0-3]):[03]0$/.test(slot.time || '')) {
          return json(res, 400, { error: 'invalid_slot' });
        }
        const inheritedCapacity = db.prepare('SELECT MAX(capacity) AS capacity FROM schedule_slots WHERE location_index=? AND date=? AND time=?').get(loc, slot.date, slot.time).capacity || venueById(loc).capacity;
        saveSlot.run(loc, slot.age, slot.date, slot.time,
          normalized.elective.slice(0, 100), normalized.teacher.slice(0, 100), inheritedCapacity);
        if (previous?.teacher && (previous.teacher !== normalized.teacher || previous.elective !== normalized.elective)) {
          const oldKey = lessonSessionKey({ loc, date: slot.date, time: slot.time, teacher: previous.teacher, elective: previous.elective });
          const remains = db.prepare(`SELECT 1 FROM schedule_slots WHERE location_index=? AND date=? AND time=? AND teacher=? AND elective=? LIMIT 1`)
            .get(loc, slot.date, slot.time, previous.teacher, previous.elective);
          if (!remains) db.prepare('UPDATE staff_lesson_confirmations SET active=0 WHERE session_key=?').run(oldKey);
        }
        if (!previous || previous.teacher !== normalized.teacher || previous.elective !== normalized.elective) notifyScheduledTeacher(normalized);
      }
      return json(res, 200, { saved: body.slots.length });
    }

    if (req.method === 'PATCH' && path === '/api/schedule/capacity') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      const loc = Number(body.loc), capacity = Number(body.capacity);
      if (!Number.isInteger(loc) || !/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || !/^(?:[01]\d|2[0-3]):[03]0$/.test(body.time || '') || !Number.isInteger(capacity) || capacity < 1 || capacity > 100) return json(res, 400, { error: 'invalid_capacity' });
      const exists = db.prepare('SELECT COUNT(*) AS count FROM schedule_slots WHERE location_index=? AND date=? AND time=?').get(loc, body.date, body.time).count;
      if (!exists) return json(res, 404, { error: 'session_not_found' });
      const occupied = db.prepare("SELECT COUNT(*) AS count FROM booking_requests WHERE location_index=? AND date=? AND time=? AND (status='confirmed' OR (status='pending' AND expires_at>?))").get(loc, body.date, body.time, new Date().toISOString()).count;
      if (capacity < occupied) return json(res, 409, { error: 'capacity_below_bookings', occupied });
      db.prepare('UPDATE schedule_slots SET capacity=? WHERE location_index=? AND date=? AND time=?').run(capacity, loc, body.date, body.time);
      return json(res, 200, { saved: true, capacity, occupied });
    }

    if (req.method === 'DELETE' && path === '/api/schedule/slot') {
      if (!needsRole(req, res, ['curator'])) return;
      const query = new URL(req.url, 'http://localhost').searchParams;
      const loc = Number(query.get('loc'));
      const age = query.get('age');
      const date = query.get('date');
      const time = query.get('time');
      if (!venueById(loc) || !['under', 'over'].includes(age) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^(?:[01]\d|2[0-3]):[03]0$/.test(time || '')) {
        return json(res, 400, { error: 'invalid_schedule_slot' });
      }
      const removed = db.prepare('SELECT teacher, duration, elective FROM schedule_slots WHERE location_index=? AND age_group=? AND date=? AND time=?').get(loc, age, date, time);
      const result = db.prepare('DELETE FROM schedule_slots WHERE location_index=? AND age_group=? AND date=? AND time=?').run(loc, age, date, time);
      if (removed?.teacher && !db.prepare('SELECT 1 FROM schedule_slots WHERE location_index=? AND date=? AND time=? AND teacher=?').get(loc, date, time, removed.teacher)) {
        const key = lessonSessionKey({ loc, date, time, teacher: removed.teacher, elective: removed.elective || '' });
        db.prepare('UPDATE staff_lesson_confirmations SET active=0 WHERE session_key=?').run(key);
      }
      // Если занятие педагога удалено целиком (все группы), его ячейки снова становятся предложенными.
      if (removed?.teacher && !db.prepare('SELECT 1 FROM schedule_slots WHERE location_index=? AND date=? AND time=? AND teacher=?').get(loc, date, time, removed.teacher)) {
        db.prepare(`UPDATE proposals SET status='open', updated_at=? WHERE teacher=? AND loc=? AND date=? AND status='confirmed' AND time>=? AND time<?`)
          .run(new Date().toISOString(), removed.teacher, loc, date, time, fromMin(toMin(time) + removed.duration));
      }
      return json(res, 200, { deleted: result.changes > 0 });
    }

    // Публично отдаются только имена преподавателей; телефоны и Telegram видит только куратор.
    if (req.method === 'GET' && path === '/api/teachers') {
      return json(res, 200, db.prepare('SELECT name FROM teachers ORDER BY name COLLATE NOCASE').all().map(row => row.name));
    }

    if (req.method === 'GET' && path === '/api/teachers/details') {
      if (!needsRole(req, res, ['curator'])) return;
      return json(res, 200, db.prepare('SELECT * FROM teachers ORDER BY name COLLATE NOCASE').all().map(teacherJson));
    }

    if (req.method === 'POST' && path === '/api/teachers') {
      if (!needsRole(req, res, ['curator'])) return;
      const data = readTeacherBody(await readBody(req));
      if (data.error) return json(res, 400, { error: data.error });
      if (teacherNameTaken(data.name)) return json(res, 409, { error: 'Такой преподаватель уже есть в списке.' });
      db.prepare('INSERT INTO teachers (name, phone, telegram, note) VALUES (?, ?, ?, ?)').run(data.name, data.phone, data.telegram, data.note);
      return json(res, 201, data);
    }

    if (req.method === 'POST' && path === '/api/staff/weekly-prompts') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      const weekStart = upcomingMonday(localClock(new Date(), 'Europe/Moscow').date);
      const names = db.prepare(`SELECT name AS teacher FROM teachers UNION SELECT DISTINCT teacher FROM schedule_slots WHERE teacher<>''
        UNION SELECT DISTINCT teacher_name AS teacher FROM staff_subscriptions WHERE role='teacher' AND teacher_name IS NOT NULL`)
        .all().map(row => row.teacher);
      const teacherName = typeof body.teacherName === 'string' ? body.teacherName.trim() : '';
      if (teacherName && !names.includes(teacherName)) return json(res, 400, { error: 'teacher_not_found' });
      const selected = teacherName ? [teacherName] : names;
      if (!selected.length) return json(res, 400, { error: 'no_teachers' });
      const now = new Date().toISOString();
      const savePrompt = db.prepare(`INSERT INTO teacher_weekly_prompts
        (teacher_name,week_start,requested_at,responded_at,response,last_reminded_at,escalated_at,source)
        VALUES(?,?,?,NULL,NULL,NULL,NULL,'manual') ON CONFLICT(teacher_name,week_start) DO UPDATE SET
        requested_at=excluded.requested_at,responded_at=NULL,response=NULL,last_reminded_at=NULL,escalated_at=NULL,source='manual'`);
      let queued = 0;
      for (const name of selected) {
        savePrompt.run(name, weekStart, now);
        const text = `${weeklySlotsPreview(name, weekStart)}\nКуратор просит внести слоты на неделю с ${weekStart}. Если всё верно, нажми «Повторить слоты». Иначе выбери «Отметить новые».`;
        queued += queueStaffNotification({ dedupeKey: `weekly-prompt:manual:${randomUUID()}:${name}:${weekStart}`,
          role: 'teacher', teacherName: name, timezone: 'Europe/Moscow', text, actionButtons: [
            { action: 'week_repeat', weekStart, text: 'Повторить слоты' },
            { action: 'week_edit', weekStart, text: 'Отметить новые' },
          ] });
      }
      return json(res, 200, { weekStart, requested: selected.length, queued });
    }

    if (req.method === 'PUT' && path === '/api/teachers') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      const original = cleanText(body.originalName, 80);
      const data = readTeacherBody(body);
      if (data.error) return json(res, 400, { error: data.error });
      if (!db.prepare('SELECT 1 FROM teachers WHERE name = ?').get(original)) return json(res, 404, { error: 'Преподаватель не найден.' });
      if (teacherNameTaken(data.name, original)) {
        return json(res, 409, { error: 'Преподаватель с таким именем уже есть.' });
      }
      db.exec('BEGIN');
      try {
        db.prepare('UPDATE teachers SET name=?, phone=?, telegram=?, note=? WHERE name=?').run(data.name, data.phone, data.telegram, data.note, original);
        // При переименовании переносим имя и в уже назначенное расписание.
        if (data.name !== original) db.prepare('UPDATE schedule_slots SET teacher=? WHERE teacher=?').run(data.name, original);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return json(res, 200, data);
    }

    if (req.method === 'DELETE' && path === '/api/teachers') {
      if (!needsRole(req, res, ['curator'])) return;
      const name = new URL(req.url, 'http://localhost').searchParams.get('name') || '';
      const today = new Date().toISOString().slice(0, 10);
      const planned = db.prepare('SELECT COUNT(*) AS count FROM schedule_slots WHERE teacher = ? AND date >= ?').get(name, today).count;
      if (planned) return json(res, 409, { error: `У преподавателя есть занятия в расписании (${planned}). Сначала замените его в этих слотах.` });
      const result = db.prepare('DELETE FROM teachers WHERE name = ?').run(name);
      if (!result.changes) return json(res, 404, { error: 'Преподаватель не найден.' });
      return json(res, 200, { deleted: true });
    }

    // Предложения и занятия за период — для кабинета педагога и вкладки куратора.
    if (req.method === 'GET' && path === '/api/proposals') {
      if (!needsRole(req, res, ['curator', 'teacher'])) return;
      const range = weekRange(new URL(req.url, 'http://localhost').searchParams);
      if (!range) return json(res, 400, { error: 'Укажите период (from, to).' });
      const proposals = db.prepare(`SELECT teacher, loc, date, time, status FROM proposals
        WHERE date BETWEEN ? AND ? AND status <> 'withdrawn' ORDER BY date, time`).all(range.from, range.to);
      const sessions = db.prepare(`SELECT location_index AS loc, date, time, teacher, MAX(duration) AS duration,
          GROUP_CONCAT(age_group) AS ages FROM schedule_slots WHERE date BETWEEN ? AND ?
        GROUP BY location_index, date, time, teacher ORDER BY date, time`).all(range.from, range.to)
        .map(s => ({ ...s, ages: String(s.ages || '').split(',').filter(Boolean),
          reserve: s.teacher ? reserveTeachers(s.loc, s.date, toMin(s.time), toMin(s.time) + s.duration, s.teacher) : [] }));
      return json(res, 200, { proposals, sessions, travelMinutes: TRAVEL_MINUTES });
    }

    // Педагог сохраняет своё свободное время на неделю для выбранных площадок (заменяет прежнее предложение за этот период).
    if (req.method === 'PUT' && path === '/api/proposals') {
      if (!needsRole(req, res, ['curator', 'teacher'])) return;
      const body = await readBody(req);
      const teacher = cleanText(body.teacher, 80);
      if (!db.prepare('SELECT 1 FROM teachers WHERE name = ?').get(teacher)) return json(res, 400, { error: 'Выберите себя в списке преподавателей.' });
      if (!DATE_RE.test(body.from || '') || !DATE_RE.test(body.to || '') || body.from > body.to) return json(res, 400, { error: 'Неверный период.' });
      const venueIds = [...new Set((Array.isArray(body.venues) ? body.venues : []).map(Number))];
      if (!venueIds.length || venueIds.some(id => !venueById(id)?.active)) return json(res, 400, { error: 'Выберите хотя бы одну площадку.' });
      const cells = Array.isArray(body.cells) ? body.cells : [];
      if (cells.length > 7 * 28) return json(res, 400, { error: 'Слишком много ячеек.' });
      for (const cell of cells) {
        if (!DATE_RE.test(cell.date || '') || cell.date < body.from || cell.date > body.to || !CELL_RE.test(cell.time || '')
          || toMin(cell.time) < DAY_START || toMin(cell.time) >= DAY_END) return json(res, 400, { error: 'Неверная ячейка расписания.' });
      }
      const now = new Date().toISOString();
      let saved = 0;
      const skipped = [];
      db.exec('BEGIN');
      try {
        db.prepare(`DELETE FROM proposals WHERE teacher = ? AND date BETWEEN ? AND ? AND loc IN (${venueIds.map(() => '?').join(',')}) AND status IN ('open', 'withdrawn')`)
          .run(teacher, body.from, body.to, ...venueIds);
        const insert = db.prepare(`INSERT INTO proposals (teacher, loc, date, time, status, updated_at) VALUES (?, ?, ?, ?, 'open', ?)
          ON CONFLICT(teacher, loc, date, time) DO NOTHING`);
        const sessionCache = new Map();
        for (const cell of cells) {
          if (!sessionCache.has(cell.date)) sessionCache.set(cell.date, teacherSessions(teacher, cell.date));
          const start = toMin(cell.time);
          for (const loc of venueIds) {
            const reason = teacherConflict(teacher, loc, cell.date, start, start + CELL_MINUTES, sessionCache.get(cell.date));
            if (reason) { skipped.push({ loc, date: cell.date, time: cell.time, reason }); continue; }
            saved += insert.run(teacher, loc, cell.date, cell.time, now).changes;
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      db.prepare(`INSERT INTO teacher_weekly_prompts(teacher_name,week_start,requested_at,responded_at,response)
        VALUES(?,?,?,?, 'submitted') ON CONFLICT(teacher_name,week_start) DO UPDATE SET responded_at=excluded.responded_at,response='submitted'`)
        .run(teacher, body.from, now, now);
      return json(res, 200, { saved, skipped: skipped.length, skippedDetails: skipped.slice(0, 20) });
    }

    // Куратор подтверждает выделенные ячейки: из подряд идущих ячеек нарезаются занятия выбранной длительности.
    if (req.method === 'POST' && path === '/api/proposals/confirm') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      const ages = [...new Set(Array.isArray(body.ages) ? body.ages : [])].filter(a => ['under', 'over'].includes(a));
      const duration = Number(body.duration);
      if (!ages.length) return json(res, 400, { error: 'Выберите возрастную группу.' });
      if (![60, 90, 120].includes(duration)) return json(res, 400, { error: 'Длительность — 60, 90 или 120 минут.' });
      const items = Array.isArray(body.items) ? body.items.slice(0, 2000) : [];
      const groups = new Map();
      for (const item of items) {
        const teacher = cleanText(item.teacher, 80), loc = Number(item.loc);
        if (!DATE_RE.test(item.date || '') || !CELL_RE.test(item.time || '') || !venueById(loc)) continue;
        const open = db.prepare(`SELECT 1 FROM proposals WHERE teacher=? AND loc=? AND date=? AND time=? AND status='open'`).get(teacher, loc, item.date, item.time);
        if (!open) continue;
        const k = `${teacher}|${loc}|${item.date}`;
        if (!groups.has(k)) groups.set(k, { teacher, loc, date: item.date, minutes: new Set() });
        groups.get(k).minutes.add(toMin(item.time));
      }
      const created = [], skipped = [];
      const now = new Date().toISOString();
      db.exec('BEGIN');
      try {
        const insertSlot = db.prepare(`INSERT INTO schedule_slots (location_index, age_group, date, time, elective, teacher, capacity, duration)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const g of groups.values()) {
          const sorted = [...g.minutes].sort((a, b) => a - b);
          const windows = [];
          for (const m of sorted) {
            const last = windows.at(-1);
            if (last && last.end === m) last.end = m + CELL_MINUTES; else windows.push({ start: m, end: m + CELL_MINUTES });
          }
          for (const w of windows) {
            if (w.end - w.start < duration) { skipped.push({ ...g, minutes: undefined, time: fromMin(w.start), reason: `окно ${fromMin(w.start)}–${fromMin(w.end)} короче занятия (${duration} мин)` }); continue; }
            for (let start = w.start; start + duration <= w.end; start += duration) {
              const time = fromMin(start), end = start + duration;
              const reason = teacherConflict(g.teacher, g.loc, g.date, start, end);
              if (reason) { skipped.push({ teacher: g.teacher, loc: g.loc, date: g.date, time, reason }); continue; }
              const taken = db.prepare(`SELECT teacher FROM schedule_slots WHERE location_index=? AND date=? AND time=? AND teacher<>'' AND teacher<>? LIMIT 1`).get(g.loc, g.date, time, g.teacher);
              if (taken) { skipped.push({ teacher: g.teacher, loc: g.loc, date: g.date, time, reason: `в это время на площадке уже занятие (${taken.teacher})` }); continue; }
              const capacity = db.prepare('SELECT MAX(capacity) AS c FROM schedule_slots WHERE location_index=? AND date=? AND time=?').get(g.loc, g.date, time).c || venueById(g.loc).capacity;
              let addedAges = 0;
              for (const age of ages) {
                if (db.prepare('SELECT 1 FROM schedule_slots WHERE location_index=? AND age_group=? AND date=? AND time=?').get(g.loc, age, g.date, time)) continue;
                insertSlot.run(g.loc, age, g.date, time, cleanText(body.elective, 100), g.teacher, capacity, duration);
                addedAges++;
              }
              if (!addedAges) { skipped.push({ teacher: g.teacher, loc: g.loc, date: g.date, time, reason: 'такие группы в это время уже есть' }); continue; }
              // Ячейки занятия — подтверждены; предложения этого педагога на других площадках в это время и в пределах часа на дорогу — сняты.
              db.prepare(`UPDATE proposals SET status='confirmed', updated_at=? WHERE teacher=? AND loc=? AND date=? AND time>=? AND time<?`)
                .run(now, g.teacher, g.loc, g.date, time, fromMin(end));
              for (const other of db.prepare(`SELECT DISTINCT loc FROM proposals WHERE teacher=? AND date=? AND loc<>? AND status='open'`).all(g.teacher, g.date, g.loc)) {
                const gap = travelBetween(g.loc, other.loc);
                db.prepare(`UPDATE proposals SET status='withdrawn', updated_at=? WHERE teacher=? AND loc=? AND date=? AND status='open' AND time>=? AND time<?`)
                  .run(now, g.teacher, other.loc, g.date, fromMin(Math.max(0, start - gap)), fromMin(Math.min(24 * 60 - 1, end + gap)));
              }
              created.push({ teacher: g.teacher, loc: g.loc, date: g.date, time, duration, ages,
                reserve: reserveTeachers(g.loc, g.date, start, end, g.teacher) });
            }
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      for (const session of created) {
        notifyScheduledTeacher({ loc: session.loc, date: session.date, time: session.time,
          elective: cleanText(body.elective, 100), teacher: session.teacher });
      }
      return json(res, 200, { created, skipped });
    }

    if (req.method === 'GET' && path === '/api/venues') {
      return json(res, 200, db.prepare('SELECT * FROM venues ORDER BY sort, id').all().map(venueJson));
    }

    if (req.method === 'POST' && path === '/api/venues') {
      if (!needsRole(req, res, ['curator'])) return;
      const data = readVenueBody(await readBody(req));
      if (data.error) return json(res, 400, { error: data.error });
      const next = db.prepare('SELECT COALESCE(MAX(id), -1) + 1 AS id, COALESCE(MAX(sort), -1) + 1 AS sort FROM venues').get();
      db.prepare(`INSERT INTO venues (id, name, address, capacity, map_2gis, map_yandex, map_google, active, sort)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(next.id, data.name, data.address, data.capacity, data.map_2gis, data.map_yandex, data.map_google, data.active, next.sort);
      return json(res, 201, venueJson(venueById(next.id)));
    }

    const venuePath = path.match(/^\/api\/venues\/(\d+)$/);
    // Удалить площадку можно, только если по ней нет расписания и записей — иначе в истории пропадёт её название.
    if (req.method === 'DELETE' && venuePath) {
      if (!needsRole(req, res, ['curator'])) return;
      const id = Number(venuePath[1]);
      const venue = venueById(id);
      if (!venue) return json(res, 404, { error: 'Площадка не найдена.' });
      const slots = db.prepare('SELECT COUNT(*) AS c FROM schedule_slots WHERE location_index = ?').get(id).c;
      const bookingsCount = db.prepare('SELECT COUNT(*) AS c FROM booking_requests WHERE location_index = ?').get(id).c;
      if (slots || bookingsCount) {
        return json(res, 409, { error: `По площадке «${venue.name}» есть занятия (${slots}) или записи (${bookingsCount}). Удалить нельзя — снимите «Показывать», чтобы скрыть её от родителей.` });
      }
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM proposals WHERE loc = ?').run(id);
        db.prepare('DELETE FROM venues WHERE id = ?').run(id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return json(res, 200, { deleted: true });
    }
    if (req.method === 'PUT' && venuePath) {
      if (!needsRole(req, res, ['curator'])) return;
      const id = Number(venuePath[1]);
      if (!venueById(id)) return json(res, 404, { error: 'Площадка не найдена.' });
      const data = readVenueBody(await readBody(req));
      if (data.error) return json(res, 400, { error: data.error });
      db.prepare(`UPDATE venues SET name=?, address=?, capacity=?, map_2gis=?, map_yandex=?, map_google=?, active=? WHERE id=?`)
        .run(data.name, data.address, data.capacity, data.map_2gis, data.map_yandex, data.map_google, data.active, id);
      return json(res, 200, venueJson(venueById(id)));
    }

    if (req.method === 'GET' && path === '/api/availability') {
      const rows = db.prepare("SELECT s.location_index AS loc, s.date, s.time, s.capacity, COUNT(b.id) AS count FROM (SELECT location_index, date, time, MAX(capacity) AS capacity FROM schedule_slots GROUP BY location_index, date, time) s LEFT JOIN booking_requests b ON b.location_index=s.location_index AND b.date=s.date AND b.time=s.time AND (b.status='confirmed' OR (b.status='pending' AND b.expires_at > ?)) GROUP BY s.location_index, s.date, s.time, s.capacity").all(new Date().toISOString());
      return json(res, 200, rows);
    }

    if (req.method === 'GET' && path === '/api/bookings') {
      const role = needsRole(req, res, ['curator', 'teacher']);
      if (!role) return;
      const rows = db.prepare("SELECT b.id, b.booking_json, b.created_at, s.elective AS scheduled_elective, s.teacher AS scheduled_teacher FROM booking_requests b LEFT JOIN schedule_slots s ON s.location_index=b.location_index AND s.age_group=b.age_group AND s.date=b.date AND s.time=b.time WHERE b.status='confirmed' ORDER BY b.date, b.time").all();
      const list = rows.map(row => { const booking=JSON.parse(row.booking_json); return { ...booking, elective:booking.elective||row.scheduled_elective||'', teacher:booking.teacher||row.scheduled_teacher||'', id:row.id, createdAt:row.created_at }; });
      if (role === 'curator') return json(res, 200, list);
      // Преподавателю — только имя ребёнка и «что отработать», без телефона и имени родителя.
      return json(res, 200, list.map(b => ({ loc: b.loc, age: b.age, date: b.date, time: b.time, elective: b.elective, teacher: b.teacher,
        child: b.child, makeup: b.makeup ? { topic: b.makeup.topic || '', groupTitle: b.makeup.groupTitle || '' } : undefined })));
    }

    if (req.method === 'POST' && path === '/api/bookings') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      const validationError = validateBooking(body);
      if (validationError) return json(res, 400, { error: validationError });
      const createdAt = new Date().toISOString();
      db.prepare("UPDATE booking_requests SET status='expired' WHERE status='pending' AND expires_at<=?").run(createdAt);
      if (phoneAlreadyBooked(body, createdAt)) return json(res, 409, { error: 'Этот номер телефона уже записан на выбранное время.' });
      const result = insertCuratorBooking({ loc: Number(body.loc), age: body.age, date: body.date, time: body.time,
        parent: body.parent.trim(), child: body.child.trim(), phone: body.phone });
      if (result.error) return json(res, 409, { error: result.error });
      notifyBookedParties(result.booking.id, result.booking);
      return json(res, 201, result.booking);
    }

    if (path.startsWith('/api/bo/') || path.startsWith('/api/attendance/')) {
      return await handleAttendanceApi(req, res, path, { db, json, readBody, needsRole, insertCuratorBooking });
    }

    if (req.method === 'DELETE' && /^\/api\/bookings\/[0-9a-f-]+$/i.test(path)) {
      if (!needsRole(req, res, ['curator'])) return;
      const id = path.split('/').at(-1);
      const result = db.prepare("DELETE FROM booking_requests WHERE id=? AND status='confirmed'").run(id);
      if (!result.changes) return json(res, 404, { error: 'booking_not_found' });
      return json(res, 200, { deleted: true });
    }

    if (req.method === 'POST' && path === '/api/booking-requests') {
      const body = await readBody(req);
      const validationError = validateBooking(body);
      if (validationError) return json(res, 400, { error: validationError });
      const slot = db.prepare('SELECT elective, teacher FROM schedule_slots WHERE location_index = ? AND age_group = ? AND date = ? AND time = ?')
        .get(Number(body.loc), body.age, body.date, body.time);
      if (!slot) return json(res, 409, { error: 'Это время уже недоступно. Обновите страницу и выберите свободный слот.' });
      const now = new Date();
      const createdAt = now.toISOString();
      db.prepare("UPDATE booking_requests SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?").run(createdAt);
      if (phoneAlreadyBooked(body, createdAt)) {
        return json(res, 409, { error: 'Этот номер телефона уже записан на выбранное время.' });
      }
      const occupied = db.prepare(`SELECT COUNT(*) AS count FROM booking_requests
        WHERE location_index = ? AND date = ? AND time = ?
          AND (status = 'confirmed' OR (status = 'pending' AND expires_at > ?))`)
        .get(Number(body.loc), body.date, body.time, createdAt).count;
      const capacity = db.prepare('SELECT COALESCE(MAX(capacity),10) AS capacity FROM schedule_slots WHERE location_index=? AND date=? AND time=?').get(Number(body.loc), body.date, body.time).capacity;
      if (occupied >= capacity) return json(res, 409, { error: 'На выбранное время свободных мест больше нет.' });

      const id = randomUUID();
      const payload = `book_${randomBytes(18).toString('base64url')}`;
      const tokenHash = bookingTokenHash(payload);
      const station = STATIONS[Number(body.loc)];
      const expiresAt = localDateTimeToUtc(body.date, body.time, station?.timezone || 'Europe/Moscow').toISOString();
      const booking = {
        loc: Number(body.loc), age: body.age, date: body.date, time: body.time,
        elective: slot.elective, teacher: slot.teacher,
        parent: body.parent.trim(), child: body.child.trim(), phone: body.phone,
      };
      db.prepare(`INSERT INTO booking_requests
        (id, token_hash, status, location_index, age_group, date, time, booking_json, created_at, expires_at, confirmed_at)
        VALUES (?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, tokenHash, booking.loc, booking.age, booking.date, booking.time, JSON.stringify(booking), createdAt, expiresAt, createdAt);
      notifyBookedParties(id, booking);
      return json(res, 201, {
        requestId: id,
        links: {
          telegram: botStartLink('telegram', payload),
          max: botStartLink('max', payload),
        },
      });
    }

    const bookingStatus = path.match(/^\/api\/booking-requests\/([0-9a-f-]+)$/i);
    if (req.method === 'GET' && bookingStatus) {
      const request = db.prepare('SELECT id, status, expires_at FROM booking_requests WHERE id = ?').get(bookingStatus[1]);
      if (!request) return json(res, 404, { error: 'booking_not_found' });
      let status = request.status;
      if (status === 'pending' && request.expires_at <= new Date().toISOString()) {
        db.prepare("UPDATE booking_requests SET status = 'expired' WHERE id = ? AND status = 'pending'").run(request.id);
        status = 'expired';
      }
      return json(res, 200, { requestId: request.id, status });
    }

    if (req.method === 'POST' && path === '/api/facultatives') {
      if (!adminKey || !secretMatches(req.headers.authorization?.replace(/^Bearer\s+/i, ''), adminKey)) {
        return json(res, 403, { error: 'forbidden' });
      }
      const body = await readBody(req);
      const station = siteByCode.get(body.stationCode);
      const startsAt = new Date(body.startsAt);
      if (!station || !body.title?.trim() || Number.isNaN(startsAt.getTime())) {
        return json(res, 400, { error: 'title, stationCode and valid startsAt are required' });
      }
      const id = randomUUID();
      db.prepare('INSERT INTO facultatives (id, title, station_code, starts_at, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, body.title.trim(), station.code, startsAt.toISOString(), new Date().toISOString());
      return json(res, 201, { id, title: body.title.trim(), stationCode: station.code, startsAt: startsAt.toISOString() });
    }

    if (req.method === 'GET' && path === '/api/facultatives') {
      if (!adminKey || !secretMatches(req.headers.authorization?.replace(/^Bearer\s+/i, ''), adminKey)) {
        return json(res, 403, { error: 'forbidden' });
      }
      return json(res, 200, db.prepare('SELECT * FROM facultatives ORDER BY starts_at').all());
    }

    if (req.method === 'POST' && path === '/api/amo/connect') {
      if (!adminKey || !secretMatches(req.headers.authorization?.replace(/^Bearer\s+/i, ''), adminKey)) {
        return json(res, 403, { error: 'forbidden' });
      }
      const body = await readBody(req);
      if (!['telegram', 'max'].includes(body.platform)) return json(res, 400, { error: 'platform must be telegram or max' });
      const result = await connectChannel(body.platform, body.accountId, db);
      return json(res, 200, { platform: body.platform, connected: true, scopeId: result.scope_id });
    }

    if (req.method === 'POST' && path === '/webhooks/telegram') {
      if (process.env.TELEGRAM_WEBHOOK_SECRET && !secretMatches(req.headers['x-telegram-bot-api-secret-token'], process.env.TELEGRAM_WEBHOOK_SECRET)) {
        return json(res, 403, { error: 'forbidden' });
      }
      const update = await readBody(req);
      const incoming = parseTelegram(update);
      if (incoming?.callback) await handleStaffCallback(incoming);
      else if (incoming) await handleIncoming(incoming);
      return json(res, 200, { ok: true });
    }

    const maxWebhookPath = process.env.MAX_WEBHOOK_PATH_TOKEN ? `/webhooks/max/${process.env.MAX_WEBHOOK_PATH_TOKEN}` : null;
    if (req.method === 'POST' && maxWebhookPath && path === maxWebhookPath) {
      if (!secretMatches(req.headers['x-max-bot-api-secret'], process.env.MAX_WEBHOOK_PATH_TOKEN)) {
        return json(res, 403, { error: 'forbidden' });
      }
      const update = await readBody(req);
      const incoming = parseMax(update);
      if (incoming?.callback) await handleStaffCallback(incoming);
      else if (incoming) await handleIncoming(incoming);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && path.startsWith('/webhooks/amocrm/')) {
      const scopeId = decodeURIComponent(path.slice('/webhooks/amocrm/'.length));
      const rawBody = await readRawBody(req);
      const result = await sendManagerMessageToChannel({
        scopeId, rawBody, signature: req.headers['x-signature'], db, sendMessage,
      });
      return json(res, result.status, { accepted: result.accepted, delivered: result.delivered ?? false });
    }

    return json(res, 404, { error: 'not_found' });
  } catch (error) {
    console.error('Request failed:', error.message);
    if (res.headersSent) return res.end();
    return json(res, 500, { error: 'internal_error' });
  }
});

// Страховка: необработанная ошибка в фоновой задаче не должна останавливать весь сайт.
process.on('unhandledRejection', error => console.error('Unhandled rejection:', String(error?.message || error).split('\n')[0]));
await initAttendance(db);
for (const slot of db.prepare(`SELECT location_index AS loc,date,time,elective,teacher FROM schedule_slots WHERE teacher<>''`).all()) {
  rememberLessonSession(slot);
}
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Bot service listening on ${PORT}; booking reminders ${REMINDER_OFFSETS.join(',')} minutes before start`);
  if (process.env.TELEGRAM_TRANSPORT === 'polling') void startTelegramPolling();
});
let reminderCycleRunning = false;
setInterval(async () => {
  if (reminderCycleRunning) return;
  reminderCycleRunning = true;
  try {
    await deliverDueBookingReminders();
    await deliverDueStaffNotifications();
    await deliverTeacherLessonReminders();
    await deliverWeeklyTeacherPrompts();
  } catch (error) {
    console.error('Reminder job failed:', error.message);
  } finally {
    reminderCycleRunning = false;
  }
}, 60_000).unref();
scheduleDailySync();

export { db, getSubscriber, siteByCode, REMINDER_OFFSETS };

