import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INTRO, REMINDER_TIME, REMINDER_OFFSETS, STATIONS } from './config.mjs';
import { connectChannel, forwardIncomingMessage, sendManagerMessageToChannel } from './amo.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(process.env.DATABASE_FILE || join(here, 'bot.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS subscribers (
    id TEXT PRIMARY KEY, platform TEXT NOT NULL, external_user_id TEXT NOT NULL,
    chat_id TEXT NOT NULL, child_name TEXT, station_code TEXT,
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
  CREATE TABLE IF NOT EXISTS booking_requests (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
    location_index INTEGER NOT NULL, age_group TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
    booking_json TEXT NOT NULL, platform TEXT, external_user_id TEXT, chat_id TEXT,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, confirmed_at TEXT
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
`);
try { db.exec('ALTER TABLE schedule_slots ADD COLUMN capacity INTEGER NOT NULL DEFAULT 10'); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }

const PORT = Number(process.env.PORT || 8080);
const siteByCode = new Map(STATIONS.map((site, index) => [site.code, { ...site, index: index + 1 }]));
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

async function sendMessage(platform, chatId, text) {
  if (platform === 'telegram') {
    if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error('Telegram bot token is not configured');
    const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!response.ok) throw new Error(`Telegram send failed (${response.status})`);
    return;
  }
  if (!process.env.MAX_BOT_TOKEN) throw new Error('MAX bot token is not configured');
  const url = new URL('https://platform-api2.max.ru/messages');
  url.searchParams.set('chat_id', chatId);
  const response = await fetch(url, {
    method: 'POST', headers: { Authorization: process.env.MAX_BOT_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error(`MAX send failed (${response.status})`);
}

function getSubscriber(platform, externalUserId) {
  return db.prepare('SELECT * FROM subscribers WHERE platform = ? AND external_user_id = ?').get(platform, String(externalUserId));
}

function saveSubscriber({ platform, externalUserId, chatId, state, childName, stationCode }) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO subscribers (id, platform, external_user_id, chat_id, state, child_name, station_code, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, external_user_id) DO UPDATE SET chat_id=excluded.chat_id, state=excluded.state,
      child_name=COALESCE(excluded.child_name, subscribers.child_name),
      station_code=COALESCE(excluded.station_code, subscribers.station_code), updated_at=excluded.updated_at`)
    .run(randomUUID(), platform, String(externalUserId), String(chatId), state, childName || null, stationCode || null, now, now);
}

function bookingTokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function validateBooking(body) {
  const location = Number(body.loc);
  if (!Number.isInteger(location) || location < 0 || location >= STATIONS.length + 1) return 'Выберите площадку.';
  if (!['under', 'over'].includes(body.age)) return 'Выберите возрастную группу.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || Number.isNaN(Date.parse(`${body.date}T12:00:00Z`))) return 'Укажите дату занятия.';
  if (!/^(?:[01]\d|2[0-3]):00$/.test(body.time || '')) return 'Укажите время занятия.';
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

async function deliverDueReminders() {
  const now = new Date();
  const rows = db.prepare(`SELECT f.*, s.id AS subscriber_id, s.platform, s.chat_id, s.child_name,
      s.station_code AS subscriber_station
    FROM facultatives f JOIN subscribers s ON s.station_code = f.station_code AND s.state = 'registered'
    WHERE f.starts_at > ?`).all(new Date(now.getTime() - 36 * 60 * 60 * 1000).toISOString());
  const remember = db.prepare(`INSERT OR IGNORE INTO reminder_deliveries
    (facultative_id, subscriber_id, offset_minutes, sent_at) VALUES (?, ?, ?, ?)`);
  for (const event of rows) {
    const station = siteByCode.get(event.station_code);
    if (!station) continue;
    const start = new Date(event.starts_at);
    const localStartDate = dateInTimezone(start, station.timezone);
    for (const offset of REMINDER_OFFSETS) {
      const reminderDate = offset === 0 ? localStartDate : previousDate(localStartDate);
      const due = localDateTimeToUtc(reminderDate, REMINDER_TIME, station.timezone);
      if (now < due || now >= new Date(due.getTime() + 60 * 60 * 1000)) continue;
      const exists = db.prepare(`SELECT 1 FROM reminder_deliveries WHERE facultative_id=? AND subscriber_id=? AND offset_minutes=?`)
        .get(event.id, event.subscriber_id, offset);
      if (exists) continue;
      const when = offset ? 'завтра' : 'сегодня';
      const text = `Напоминаем: ${when} факультатив «${event.title}» на площадке «${station.name}».`;
      try {
        await sendMessage(event.platform, event.chat_id, text);
        remember.run(event.id, event.subscriber_id, offset, now.toISOString());
      } catch (error) {
        console.error(`Reminder delivery failed for ${event.id}:`, error.message);
      }
    }
  }
}

async function handleIncoming({ platform, externalUserId, chatId, text, startPayload, displayName, sourceMessageId }) {
  if (!externalUserId || !chatId || !text) return;
  const incoming = text.trim();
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
    const request = db.prepare(`SELECT * FROM booking_requests WHERE token_hash = ? AND status = 'pending' AND expires_at > ?`)
      .get(tokenHash, now);
    if (!request) {
      await sendMessage(platform, chatId, 'Ссылка для подтверждения записи недействительна или устарела. Вернитесь на сайт и создайте новую запись.');
      return;
    }
    const updated = db.prepare(`UPDATE booking_requests SET status = 'confirmed', platform = ?, external_user_id = ?, chat_id = ?, confirmed_at = ?
      WHERE id = ? AND status = 'pending' AND expires_at > ?`).run(platform, String(externalUserId), String(chatId), now, request.id, now);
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

function parseTelegram(update) {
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

function parseMax(update) {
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
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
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

    if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true, reminderTime: REMINDER_TIME, stations: STATIONS.length });

    if (req.method === 'POST' && path === '/api/auth') {
      const body = await readBody(req);
      const role = body.role === 'curator' ? 'curator' : body.role === 'teacher' ? 'teacher' : null;
      const expected = role === 'curator' ? curatorPassword : role === 'teacher' ? teacherPassword : null;
      return role && secretMatches(body.password, expected)
        ? json(res, 200, { ok: true, role })
        : json(res, 401, { error: 'invalid_credentials' });
    }

    if (req.method === 'GET' && path === '/api/schedule') {
      const rows = db.prepare('SELECT location_index AS loc, age_group AS age, date, time, elective, teacher, capacity FROM schedule_slots ORDER BY date, time, location_index, age_group').all();
      return json(res, 200, rows);
    }

    if (req.method === 'POST' && path === '/api/schedule') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      if (!Array.isArray(body.slots) || body.slots.length > 500) return json(res, 400, { error: 'invalid_slots' });
      const saveSlot = db.prepare('INSERT INTO schedule_slots (location_index, age_group, date, time, elective, teacher, capacity) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(location_index, age_group, date, time) DO UPDATE SET elective=excluded.elective, teacher=excluded.teacher');
      for (const slot of body.slots) {
        const loc = Number(slot.loc);
        if (!Number.isInteger(loc) || loc < 0 || loc >= STATIONS.length + 1 ||
            !['under', 'over'].includes(slot.age) ||
            !/^\d{4}-\d{2}-\d{2}$/.test(slot.date || '') ||
            !/^(?:[01]\d|2[0-3]):00$/.test(slot.time || '')) {
          return json(res, 400, { error: 'invalid_slot' });
        }
        const inheritedCapacity = db.prepare('SELECT MAX(capacity) AS capacity FROM schedule_slots WHERE location_index=? AND date=? AND time=?').get(loc, slot.date, slot.time).capacity || 10;
        saveSlot.run(loc, slot.age, slot.date, slot.time,
          String(slot.elective || '').slice(0, 100), String(slot.teacher || '').slice(0, 100), inheritedCapacity);
      }
      return json(res, 200, { saved: body.slots.length });
    }

    if (req.method === 'PATCH' && path === '/api/schedule/capacity') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      const loc = Number(body.loc), capacity = Number(body.capacity);
      if (!Number.isInteger(loc) || !/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || !/^(?:[01]\d|2[0-3]):00$/.test(body.time || '') || !Number.isInteger(capacity) || capacity < 1 || capacity > 100) return json(res, 400, { error: 'invalid_capacity' });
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
      if (!Number.isInteger(loc) || loc < 0 || loc >= STATIONS.length + 1 || !['under', 'over'].includes(age) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^(?:[01]\d|2[0-3]):00$/.test(time || '')) {
        return json(res, 400, { error: 'invalid_schedule_slot' });
      }
      const result = db.prepare('DELETE FROM schedule_slots WHERE location_index=? AND age_group=? AND date=? AND time=?').run(loc, age, date, time);
      return json(res, 200, { deleted: result.changes > 0 });
    }

    if (req.method === 'GET' && path === '/api/teachers') {
      return json(res, 200, db.prepare('SELECT name FROM teachers ORDER BY name COLLATE NOCASE').all().map(row => row.name));
    }

    if (req.method === 'POST' && path === '/api/teachers') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      if (name.length < 3 || name.length > 80) return json(res, 400, { error: 'invalid_teacher_name' });
      db.prepare('INSERT OR IGNORE INTO teachers (name) VALUES (?)').run(name);
      return json(res, 201, { name });
    }

    if (req.method === 'GET' && path === '/api/availability') {
      const rows = db.prepare("SELECT s.location_index AS loc, s.date, s.time, s.capacity, COUNT(b.id) AS count FROM (SELECT location_index, date, time, MAX(capacity) AS capacity FROM schedule_slots GROUP BY location_index, date, time) s LEFT JOIN booking_requests b ON b.location_index=s.location_index AND b.date=s.date AND b.time=s.time AND (b.status='confirmed' OR (b.status='pending' AND b.expires_at > ?)) GROUP BY s.location_index, s.date, s.time, s.capacity").all(new Date().toISOString());
      return json(res, 200, rows);
    }

    if (req.method === 'GET' && path === '/api/bookings') {
      if (!needsRole(req, res, ['curator', 'teacher'])) return;
      const rows = db.prepare("SELECT b.id, b.booking_json, b.created_at, s.elective AS scheduled_elective, s.teacher AS scheduled_teacher FROM booking_requests b LEFT JOIN schedule_slots s ON s.location_index=b.location_index AND s.age_group=b.age_group AND s.date=b.date AND s.time=b.time WHERE b.status='confirmed' ORDER BY b.date, b.time").all();
      return json(res, 200, rows.map(row => { const booking=JSON.parse(row.booking_json); return { ...booking, elective:booking.elective||row.scheduled_elective||'', teacher:booking.teacher||row.scheduled_teacher||'', id:row.id, createdAt:row.created_at }; }));
    }

    if (req.method === 'POST' && path === '/api/bookings') {
      if (!needsRole(req, res, ['curator'])) return;
      const body = await readBody(req);
      const validationError = validateBooking(body);
      if (validationError) return json(res, 400, { error: validationError });
      const slot = db.prepare('SELECT elective, teacher FROM schedule_slots WHERE location_index=? AND age_group=? AND date=? AND time=?')
        .get(Number(body.loc), body.age, body.date, body.time);
      const createdAt = new Date().toISOString();
      db.prepare("UPDATE booking_requests SET status='expired' WHERE status='pending' AND expires_at<=?").run(createdAt);
      if (phoneAlreadyBooked(body, createdAt)) return json(res, 409, { error: 'Этот номер телефона уже записан на выбранное время.' });
      const occupied = db.prepare(`SELECT COUNT(*) AS count FROM booking_requests
        WHERE location_index=? AND date=? AND time=?
          AND (status='confirmed' OR (status='pending' AND expires_at>?))`)
        .get(Number(body.loc), body.date, body.time, createdAt).count;
      const capacity = db.prepare('SELECT COALESCE(MAX(capacity),10) AS capacity FROM schedule_slots WHERE location_index=? AND date=? AND time=?')
        .get(Number(body.loc), body.date, body.time).capacity;
      if (occupied >= capacity) return json(res, 409, { error: 'На выбранное время свободных мест больше нет.' });
      const id = randomUUID(), tokenHash = bookingTokenHash(`curator_${randomBytes(18).toString('base64url')}`);
      const booking = { loc:Number(body.loc), age:body.age, date:body.date, time:body.time, elective:slot?.elective||'', teacher:slot?.teacher||'',
        parent:body.parent.trim(), child:body.child.trim(), phone:body.phone };
      db.prepare(`INSERT INTO booking_requests
        (id, token_hash, status, location_index, age_group, date, time, booking_json, created_at, expires_at, confirmed_at)
        VALUES (?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, tokenHash, booking.loc, booking.age, booking.date, booking.time, JSON.stringify(booking), createdAt, createdAt, createdAt);
      return json(res, 201, { ...booking, id, createdAt });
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
      const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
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
      const booking = {
        loc: Number(body.loc), age: body.age, date: body.date, time: body.time,
        elective: slot.elective, teacher: slot.teacher,
        parent: body.parent.trim(), child: body.child.trim(), phone: body.phone,
      };
      db.prepare(`INSERT INTO booking_requests
        (id, token_hash, status, location_index, age_group, date, time, booking_json, created_at, expires_at, confirmed_at)
        VALUES (?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, tokenHash, booking.loc, booking.age, booking.date, booking.time, JSON.stringify(booking), createdAt, expiresAt, createdAt);
      return json(res, 201, {
        requestId: id,
        links: {
          telegram: process.env.BOTHELP_TELEGRAM_LINK || `https://t.me/${telegramBot}?start=c1795815949069-ds`,
          max: process.env.BOTHELP_MAX_LINK || `https://max.ru/${maxBot}?start=c1795816151286-ds`,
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
      if (incoming) await handleIncoming(incoming);
      return json(res, 200, { ok: true });
    }

    const maxWebhookPath = process.env.MAX_WEBHOOK_PATH_TOKEN ? `/webhooks/max/${process.env.MAX_WEBHOOK_PATH_TOKEN}` : null;
    if (req.method === 'POST' && maxWebhookPath && path === maxWebhookPath) {
      if (!secretMatches(req.headers['x-max-bot-api-secret'], process.env.MAX_WEBHOOK_PATH_TOKEN)) {
        return json(res, 403, { error: 'forbidden' });
      }
      const update = await readBody(req);
      const incoming = parseMax(update);
      if (incoming) await handleIncoming(incoming);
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
    return json(res, 500, { error: 'internal_error' });
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`Bot service listening on ${PORT}; reminder time ${REMINDER_TIME}`));
setInterval(() => deliverDueReminders().catch(error => console.error('Reminder job failed:', error.message)), 60_000).unref();

export { db, getSubscriber, siteByCode, REMINDER_OFFSETS };
