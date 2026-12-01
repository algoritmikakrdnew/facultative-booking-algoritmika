// API раздела «Отработки»: подключение backoffice, выгрузка, список учеников и запись на отработку.
import { BRANCHES, forgetSession, getThreshold, lastOkRun, setThreshold, startSync, syncStatus } from './attendance.mjs';
import { loginState, nextFrame, sendInput, startLogin, stopLogin } from './bo-login.mjs';

const lower = s => String(s || '').toLocaleLowerCase('ru').replace(/ё/g, 'е');
const words = s => lower(s).replace(/[^a-zа-я0-9\s-]/g, ' ').split(/\s+/).filter(Boolean);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CELL_RE = /^(?:[01]\d|2[0-3]):[03]0$/;

export function venueCity(venue) {
  const text = lower(`${venue.name} ${venue.address}`);
  if (/онлайн|online/.test(text)) return '';
  if (/краснодар/.test(text)) return 'Краснодар';
  if (/петербург|спб/.test(text)) return 'Санкт-Петербург';
  if (/нефтеюганск/.test(text)) return 'Нефтеюганск';
  return '';
}

// Площадка сайта для группы backoffice: «Краснодар, ККБ» → ККБ; «Проспект Славы» → площадка с адресом «проспект Славы…».
function matchVenue(boVenue, isOnline, venues) {
  if (isOnline || /^online$/i.test(boVenue.trim())) return venues.find(v => /онлайн|online/i.test(v.name))?.id ?? null;
  const title = lower(boVenue);
  for (const v of venues) {
    if (/онлайн|online/i.test(v.name)) continue;
    const tokens = [v.name, String(v.address).split(',')[0]].map(lower).map(t => t.trim()).filter(t => t.length >= 3);
    if (tokens.some(t => new RegExp(`(^|[^а-яa-z])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^а-яa-z])`).test(title))) return v.id;
  }
  return null;
}

// Сопоставление педагога backoffice со справочником: «фамилия имя» без учёта регистра и ё (порядок слов любой).
// Если у группы педагог не указан — пробуем по названию группы («… Вершинин Е»): фамилия + первая буква имени.
export function matchTeacher(boName, groupTitle, teachers) {
  const key = list => list.slice(0, 2).join(' ');
  const dict = teachers.map(name => ({ name, w: words(name) }));
  const w = words(boName);
  if (w.length >= 2) {
    const found = dict.find(t => key(t.w) === key(w) || key(t.w) === key([w[1], w[0]]));
    return found ? { name: found.name, source: 'teacher' } : { name: '', source: 'unmatched' };
  }
  const tw = words(groupTitle);
  for (let i = tw.length - 2; i >= 0; i--) {
    if (tw[i + 1].length > 1) continue;
    const hits = dict.filter(t => t.w[0] === tw[i] && t.w[1]?.[0] === tw[i + 1]);
    if (hits.length === 1) return { name: hits[0].name, source: 'title' };
  }
  return { name: '', source: 'none' };
}

export function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 11 && /^[78]/.test(digits)) digits = digits.slice(1);
  return digits.length === 10 ? '+7' + digits : '';
}

// Сегодняшняя дата по Москве (YYYY-MM-DD).
export const moscowDate = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

// Тело запроса как объект; null, массив, число или битый JSON — null (обработчик ответит 400).
async function readObject(readBody, req) {
  try {
    const body = await readBody(req);
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch { return null; }
}

const shortDate = date => date ? `${date.slice(8, 10)}.${date.slice(5, 7)}` : '';

// Что отработать: сначала последние пропущенные уроки (без отметки «отработано»), затем уроки с малым % задач.
export function makeupTopic(s) {
  const missed = s.streakMissed.filter(m => !m.workedOff);
  if (missed.length) return 'Пропущен урок: ' + missed.map(m => `«${m.title}» (${shortDate(m.date)})`).join(', ');
  if (s.lowRecent.length) return 'Мало решено задач: ' + s.lowRecent.map(l => `«${l.title}» — ${Math.round(l.percent)}%`).join(', ');
  return '';
}

function snapshot(db) {
  const run = lastOkRun();
  if (!run) return { run: null, students: [], unmatched: [] };
  const threshold = getThreshold();
  const teachers = db.prepare('SELECT name FROM teachers').all().map(r => r.name);
  const venues = db.prepare('SELECT * FROM venues').all();
  const today = moscowDate();
  // Будущие записи на отработку — чтобы не записать ребёнка дважды.
  const booked = new Map();
  for (const row of db.prepare(`SELECT id, booking_json FROM booking_requests WHERE status = 'confirmed' AND date >= ? AND booking_json LIKE '%"makeup"%'`).all(today)) {
    const b = JSON.parse(row.booking_json);
    if (!b.makeup?.studentId) continue;
    const k = `${b.makeup.groupId}:${b.makeup.studentId}`;
    if (!booked.has(k)) booked.set(k, []);
    booked.get(k).push({ id: row.id, loc: b.loc, age: b.age, date: b.date, time: b.time, teacher: b.teacher, topic: b.makeup.topic });
  }
  const rows = db.prepare('SELECT * FROM bo_students WHERE run_id = ? ORDER BY city, group_title, student_name').all(run.id);
  const groupPercents = new Map();
  const unmatched = new Map();
  const students = rows.map(row => {
    const d = JSON.parse(row.data_json);
    const match = matchTeacher(row.teacher_bo, row.group_title, teachers);
    if (!match.name) {
      const label = row.teacher_bo || `не указан (группа «${row.group_title}»)`;
      const u = unmatched.get(label) || { teacherBo: row.teacher_bo, label, groups: new Set(), city: row.city };
      u.groups.add(row.group_title);
      unmatched.set(label, u);
    }
    const lessons = d.lessons || [];
    const low = lessons.filter(l => l.status === 'present' && l.percent !== null && l.percent < threshold);
    const lastFour = new Set(lessons.slice(-4).map(l => l.n));
    const lowRecent = low.filter(l => lastFour.has(l.n));
    if (d.percent !== null) {
      const g = groupPercents.get(row.group_id) || [];
      g.push(d.percent);
      groupPercents.set(row.group_id, g);
    }
    return {
      key: `${row.group_id}:${row.student_id}`, studentId: row.student_id, groupId: row.group_id, name: row.student_name, age: row.age,
      ageGroup: row.age === null ? '' : row.age < 12 ? 'under' : 'over',
      city: row.city, branchId: row.branch_id, groupTitle: row.group_title, venue: row.venue, isOnline: !!row.is_online,
      venueLoc: matchVenue(row.venue, !!row.is_online, venues), teacherBo: row.teacher_bo, teacher: match.name, teacherSource: match.source,
      course: row.course, lessonsPassed: row.lessons_passed, lessonsTotal: row.lessons_total, attended: d.attended,
      streak: d.streak, streakMissed: d.streakMissed || [], missed: d.missed || [], lastPresent: d.lastPresent,
      percent: d.percent, done: d.done, total: d.total, low, lowRecent, lessons,
      lagging: (d.percent !== null && d.percent < threshold) || lowRecent.length > 0,
      parent: row.parent_name, phone: row.phone, booked: booked.get(`${row.group_id}:${row.student_id}`) || [],
    };
  });
  for (const s of students) {
    const g = groupPercents.get(s.groupId) || [];
    s.groupAvg = g.length ? Math.round(g.reduce((a, b) => a + b, 0) / g.length * 10) / 10 : null;
    s.topic = makeupTopic(s);
  }
  return { run, students, unmatched: [...unmatched.values()].map(u => ({ ...u, groups: [...u.groups] })) };
}

export async function handleAttendanceApi(req, res, path, { db, json, readBody, needsRole, insertCuratorBooking }) {
  const query = new URL(req.url, 'http://localhost').searchParams;

  // ----- Подключение backoffice (только куратор) -----
  if (req.method === 'GET' && path === '/api/attendance/status') {
    const role = needsRole(req, res, ['curator', 'teacher']);
    if (!role) return;
    const status = syncStatus();
    // Преподавателю — только дата последних данных, без аккаунта backoffice и текстов ошибок.
    if (role !== 'curator') return json(res, 200, { lastOk: status.lastOk && { finishedAt: status.lastOk.finishedAt }, running: !!status.running });
    return json(res, 200, { ...status, login: loginState() });
  }
  if (path.startsWith('/api/bo/')) {
    if (!needsRole(req, res, ['curator'])) return;
    if (req.method === 'POST' && path === '/api/bo/login/start') {
      try { return json(res, 200, await startLogin()); } catch (error) { return json(res, 503, { error: error.message }); }
    }
    if (req.method === 'POST' && path === '/api/bo/login/stop') { await stopLogin(); return json(res, 200, { stopped: true }); }
    if (req.method === 'GET' && path === '/api/bo/login/frame') {
      const frame = await nextFrame(Number(query.get('after')) || 0);
      const state = loginState();
      if (!frame) return json(res, 200, { state });
      return json(res, 200, { state, seq: frame.seq, image: `data:image/jpeg;base64,${frame.data}` });
    }
    if (req.method === 'POST' && path === '/api/bo/login/input') {
      // Тело запроса может содержать пароль — не логируем ни его, ни ошибки с ним.
      const body = await readObject(readBody, req);
      if (!body) return json(res, 400, { error: 'Неверный запрос' });
      try { await sendInput(body); return json(res, 200, { ok: true }); } catch (error) { return json(res, 409, { error: error.message }); }
    }
    if (req.method === 'POST' && path === '/api/bo/logout') { forgetSession(); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: 'not_found' });
  }

  if (req.method === 'POST' && path === '/api/attendance/sync') {
    if (!needsRole(req, res, ['curator'])) return;
    const result = startSync('manual');
    if (!result.started) return json(res, 409, { error: result.reason === 'running' ? 'Выгрузка уже идёт.' : 'Сначала подключите backoffice.' });
    return json(res, 202, result);
  }

  if (req.method === 'PUT' && path === '/api/attendance/settings') {
    if (!needsRole(req, res, ['curator'])) return;
    const body = await readObject(readBody, req);
    if (!body) return json(res, 400, { error: 'Неверный запрос' });
    const threshold = Number(body.threshold);
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100) return json(res, 400, { error: 'Порог — целое число от 1 до 100.' });
    setThreshold(threshold);
    return json(res, 200, { threshold });
  }

  if (req.method === 'GET' && path === '/api/attendance/students') {
    if (!needsRole(req, res, ['curator'])) return;
    const { run, students, unmatched } = snapshot(db);
    return json(res, 200, { run: run && { id: run.id, finishedAt: run.finished_at }, threshold: getThreshold(),
      branches: BRANCHES, students, unmatched });
  }

  // Запись выбранных учеников на свободный слот факультатива с пометкой «что отработать».
  if (req.method === 'POST' && path === '/api/attendance/book') {
    if (!needsRole(req, res, ['curator'])) return;
    const body = await readObject(readBody, req);
    if (!body) return json(res, 400, { error: 'Неверный запрос' });
    const loc = Number(body.loc);
    if (!['under', 'over'].includes(body.age) || !DATE_RE.test(body.date || '') || !CELL_RE.test(body.time || '')) return json(res, 400, { error: 'Выберите слот.' });
    if (!db.prepare('SELECT 1 FROM schedule_slots WHERE location_index=? AND age_group=? AND date=? AND time=?').get(loc, body.age, body.date, body.time)) {
      return json(res, 404, { error: 'Такого слота нет в расписании. Обновите страницу.' });
    }
    const items = Array.isArray(body.items) ? body.items.filter(i => i && typeof i === 'object').slice(0, 30) : [];
    if (!items.length) return json(res, 400, { error: 'Отметьте учеников.' });
    const { students } = snapshot(db);
    const results = [];
    for (const item of items) {
      const s = students.find(x => x.studentId === Number(item.studentId) && x.groupId === Number(item.groupId));
      if (!s) { results.push({ studentId: item.studentId, error: 'Ученик не найден в последней выгрузке.' }); continue; }
      const already = db.prepare(`SELECT booking_json FROM booking_requests WHERE status='confirmed' AND location_index=? AND date=? AND time=?`).all(loc, body.date, body.time)
        .some(r => JSON.parse(r.booking_json).makeup?.studentId === s.studentId);
      if (already) { results.push({ studentId: s.studentId, name: s.name, error: 'Уже записан на это время.' }); continue; }
      const topic = String(item.topic ?? s.topic ?? '').trim().slice(0, 300);
      const result = insertCuratorBooking({ loc, age: body.age, date: body.date, time: body.time,
        parent: s.parent || 'Родитель не указан', child: s.name, phone: normalizePhone(s.phone) || s.phone || '',
        extra: { makeup: { studentId: s.studentId, groupId: s.groupId, groupTitle: s.groupTitle, topic } } });
      results.push(result.error ? { studentId: s.studentId, name: s.name, error: result.error } : { studentId: s.studentId, name: s.name, id: result.booking.id });
    }
    const saved = results.filter(r => r.id).length;
    return json(res, saved ? 201 : 409, { saved, results, error: saved ? undefined : results[0]?.error });
  }

  return json(res, 404, { error: 'not_found' });
}
