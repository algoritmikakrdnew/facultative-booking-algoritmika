// API раздела «Отработки»: подключение backoffice, выгрузка, список учеников и запись на отработку.
import { BO_ORIGIN, BRANCHES, forgetSession, getThreshold, lastOkRun, setThreshold, startSync, syncStatus } from './attendance.mjs';
import { loginState, nextFrame, sendInput, startLogin, stopLogin } from './bo-login.mjs';
import { MAKEUP_STATUS, makeupStatus } from './bo-parse.mjs';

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
    if (found) return { name: found.name, source: 'teacher' };
    // «Тимохин Д» / «Д Тимохин» — фамилия и первая буква имени, если такой педагог в справочнике один.
    const [surname, initial] = w[1].length === 1 ? [w[0], w[1]] : w[0].length === 1 ? [w[1], w[0]] : [];
    if (surname) {
      const hits = dict.filter(t => t.w[0] === surname && t.w[1]?.[0] === initial);
      if (hits.length === 1) return { name: hits[0].name, source: 'teacher' };
    }
    return { name: '', source: 'unmatched' };
  }
  const tw = words(groupTitle);
  for (let i = tw.length - 2; i >= 0; i--) {
    if (tw[i + 1].length > 1) continue;
    const hits = dict.filter(t => t.w[0] === tw[i] && t.w[1]?.[0] === tw[i + 1]);
    if (hits.length === 1) return { name: hits[0].name, source: 'title' };
  }
  return { name: '', source: 'none' };
}

// Общая онлайн-группа из Общего бэкофиса (в ней учатся дети разных франчайзи, ведёт педагог партнёра):
// онлайн и в названии есть «общ» («11 ps1 общ сб 9-00 МСК»).
export const isSharedGroup = (title, isOnline) => !!isOnline && /(^|[^а-я])общ/.test(lower(title));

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
const fullDate = date => date ? `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}` : '';
// Убираем управляющие символы из текста, который вводит человек.
const cleanInput = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// Пропущенный урок со статусом отработки. Старые снимки (до проверки отработки) не знают задач — «нет данных».
export function withMakeupStatus(m, threshold) {
  const marked = m.marked ?? !!m.workedOff;
  return { ...m, marked, status: makeupStatus({ ...m, marked }, threshold) };
}

// Что отработать: последние пропущенные уроки, отработка которых не подтверждена задачами, затем уроки с малым % задач.
export function makeupTopic(s, threshold = 50) {
  const missed = (s.missed || []).map(m => m.status ? m : withMakeupStatus(m, threshold)).filter(m => m.status !== 'confirmed').slice(-3);
  if (missed.length) return 'Пропущен урок: ' + missed.map(m => `«${m.title}» (${shortDate(m.date)})`).join(', ');
  if (s.lowRecent.length) return 'Мало решено задач: ' + s.lowRecent.map(l => `«${l.title}» — ${Math.round(l.percent)}%`).join(', ');
  return '';
}

// Телефон для таблицы: +7 (XXX) XXX-XX-XX; нераспознанный номер — как есть.
export function formatPhone(value) {
  const p = normalizePhone(value);
  return p ? `+7 (${p.slice(2, 5)}) ${p.slice(5, 8)}-${p.slice(8, 10)}-${p.slice(10, 12)}` : String(value || '').trim();
}

// Ячейка CSV: всегда в кавычках, кавычки удваиваются. Значения, которые таблица приняла бы за формулу (= + - @),
// начинаются с апострофа — Google Таблицы при импорте покажут их как текст (так телефон +7 … остаётся текстом).
export function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

const STATS_NOTE = { failed: 'таблица задач урока не загрузилась', absent: 'ученика нет в таблице задач урока', empty: 'у урока нет задач (бонусные не считаются)' };
export const CSV_COLUMNS = ['Ученик', 'Ссылка на ученика', 'Группа', 'Ссылка на группу', 'Последнее посещение', 'Пропущенное занятие',
  'Отработка отмечена', 'Выполнено заданий', 'Всего заданий', 'Выполнено %', 'Статус отработки', 'Родитель', 'Телефон', 'Комментарий'];

// CSV для Google Таблиц: строка на каждый пропущенный урок (новые сверху); ученик без пропусков — одна строка.
// UTF-8 с BOM, разделитель — запятая, перевод строки CRLF.
export function buildMakeupCsv(students, threshold = 50) {
  const lines = [CSV_COLUMNS];
  for (const s of students) {
    const base = [s.name, `${BO_ORIGIN}/student/update/${s.studentId}`, s.groupTitle, `${BO_ORIGIN}/group/view/${s.groupId}`,
      s.lastPresent ? `${fullDate(s.lastPresent.date)} ${s.lastPresent.title}` : 'нет посещений'];
    const extra = [
      ...(s.booked || []).map(b => `Записан на отработку ${shortDate(b.date)} ${b.time}`),
      ...(s.proposals || []).filter(p => p.status === 'open').map(p => `Предложил ${p.teacher}: ${p.topic}${p.comment ? ' — ' + p.comment : ''}`),
    ];
    const contact = [s.parent || '', formatPhone(s.phone)];
    const missed = (s.missed || []).map(m => m.status ? m : withMakeupStatus(m, threshold)).slice().reverse();
    if (!missed.length) {
      lines.push([...base, '', '', '', '', '', 'нет пропусков', ...contact, extra.join('; ')]);
      continue;
    }
    for (const m of missed) {
      const hasData = m.status !== 'nodata';
      const note = [hasData ? '' : STATS_NOTE[m.statsNote] || 'нет данных из прошлой выгрузки', ...extra].filter(Boolean).join('; ');
      lines.push([...base, `${fullDate(m.date)} ${m.title}`, m.marked ? 'Да' : 'Нет', hasData ? m.done : '', hasData ? m.total : '',
        hasData ? `${Math.round(m.done / m.total * 100)}%` : '', MAKEUP_STATUS[m.status], ...contact, note]);
    }
  }
  return '﻿' + lines.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// Посещаемость ученика, %: присутствовал / (присутствовал + пропустил) по пройденным урокам.
export function attendancePercent(s) {
  const visited = (s.lessons || []).filter(l => ['present', 'absent', 'confirmed-by-teacher'].includes(l.status));
  if (!visited.length) return null;
  return Math.round(visited.filter(l => l.status === 'present').length / visited.length * 1000) / 10;
}

// Балл качества: 60% — решённые задачи, 40% — посещаемость. Если посещаемости нет — только задачи.
const SCORE_TASKS = 0.6;
export const qualityScore = (percent, attendance) => percent === null || percent === undefined ? null
  : Math.round((attendance === null || attendance === undefined ? percent : percent * SCORE_TASKS + attendance * (1 - SCORE_TASKS)) * 10) / 10;
const round1 = x => Math.round(x * 10) / 10;

// Рейтинг педагогов: средний % решённых задач и средняя посещаемость их активных учеников (только ученики с данными),
// место — по баллу качества. Педагоги, у которых меньше 3 учеников с данными, — внизу с пометкой «мало данных».
export function teacherRating(students) {
  const byTeacher = new Map();
  for (const s of students) {
    if (!s.teacher) continue;
    const t = byTeacher.get(s.teacher) || { teacher: s.teacher, cities: new Set(), groups: new Set(), students: 0, withData: 0, sum: 0, lagging: 0, attSum: 0, attN: 0 };
    t.cities.add(s.city);
    t.groups.add(s.groupId);
    t.students++;
    if (s.lagging) t.lagging++;
    if (s.percent !== null && s.percent !== undefined) { t.withData++; t.sum += s.percent; }
    const att = attendancePercent(s);
    if (att !== null) { t.attN++; t.attSum += att; }
    byTeacher.set(s.teacher, t);
  }
  const rows = [...byTeacher.values()].map(t => {
    const avg = t.withData ? round1(t.sum / t.withData) : null, attendance = t.attN ? round1(t.attSum / t.attN) : null;
    return { teacher: t.teacher, cities: [...t.cities].filter(Boolean).sort(), groups: t.groups.size,
      students: t.students, withData: t.withData, lagging: t.lagging, avg, attendance, score: qualityScore(avg, attendance), fewData: t.withData < 3 };
  });
  return rows.sort((a, b) => Number(a.fewData) - Number(b.fewData) || (b.score ?? -1) - (a.score ?? -1) || a.teacher.localeCompare(b.teacher, 'ru'));
}

// Рейтинг учеников по успеваемости (только для куратора): балл = задачи 60% + посещаемость 40%.
// Ученики, у которых меньше 3 уроков с отметкой о присутствии, — внизу с пометкой «мало данных».
export function studentRating(students) {
  return students.filter(s => s.percent !== null && s.percent !== undefined).map(s => {
    const attendance = attendancePercent(s);
    return { key: s.key, name: s.name, city: s.city, groupTitle: s.groupTitle, course: s.course, teacher: s.teacher || s.teacherBo || '',
      age: s.age, percent: s.percent, done: s.done, total: s.total, attendance, score: qualityScore(s.percent, attendance),
      lessonsPassed: s.lessonsPassed, fewData: (s.attended ?? 0) < 3 };
  }).sort((a, b) => Number(a.fewData) - Number(b.fewData) || b.score - a.score || (b.attendance ?? -1) - (a.attendance ?? -1)
    || a.name.localeCompare(b.name, 'ru'));
}

// Ученик для кабинета преподавателя: только учебные данные — без телефона, имени родителя и служебных полей.
export function teacherStudent(s) {
  return {
    key: s.key, studentId: s.studentId, groupId: s.groupId, name: s.name, age: s.age, city: s.city, groupTitle: s.groupTitle,
    course: s.course, venue: s.venue, isOnline: s.isOnline, lessonsPassed: s.lessonsPassed, lessonsTotal: s.lessonsTotal,
    attended: s.attended, streak: s.streak, lastPresent: s.lastPresent, percent: s.percent, done: s.done, total: s.total,
    groupAvg: s.groupAvg, lagging: s.lagging, topic: s.topic,
    missed: s.missed.map(m => ({ id: m.id, title: m.title, date: m.date, marked: m.marked, done: m.done, total: m.total, percent: m.percent, status: m.status })),
    low: s.low.map(l => ({ id: l.id, title: l.title, date: l.date, percent: l.percent })),
    lowRecent: s.lowRecent.map(l => ({ id: l.id, title: l.title, date: l.date, percent: l.percent })),
    booked: s.booked.map(b => ({ loc: b.loc, date: b.date, time: b.time, teacher: b.teacher, topic: b.topic })),
    proposals: (s.proposals || []).map(p => ({ id: p.id, kind: p.kind, lessonId: p.lessonId, topic: p.topic, comment: p.comment,
      status: p.status, teacher: p.teacher, createdAt: p.createdAt })),
  };
}

const proposalJson = row => ({ id: row.id, key: `${row.group_id}:${row.student_id}`, studentId: row.student_id, groupId: row.group_id,
  name: row.student_name, groupTitle: row.group_title, city: row.city, teacher: row.teacher, kind: row.kind, lessonId: row.lesson_id,
  topic: row.topic, comment: row.comment, status: row.status, bookingId: row.booking_id, createdAt: row.created_at, updatedAt: row.updated_at });

function snapshot(db) {
  const run = lastOkRun();
  if (!run) return { run: null, students: [], unmatched: [], partner: [], proposals: [] };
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
  const partner = new Map();
  const students = rows.map(row => {
    const d = JSON.parse(row.data_json);
    const match = matchTeacher(row.teacher_bo, row.group_title, teachers);
    if (!match.name && isSharedGroup(row.group_title, row.is_online)) {
      match.source = 'partner';
      const label = row.teacher_bo || 'педагог не указан';
      const u = partner.get(label) || { teacherBo: row.teacher_bo, label, groups: new Set(), city: row.city };
      u.groups.add(row.group_title);
      partner.set(label, u);
    } else if (!match.name) {
      const label = row.teacher_bo || `не указан (группа «${row.group_title}»)`;
      const u = unmatched.get(label) || { teacherBo: row.teacher_bo, label, groups: new Set(), city: row.city };
      u.groups.add(row.group_title);
      unmatched.set(label, u);
    }
    const lessons = d.lessons || [];
    const low = lessons.filter(l => l.status === 'present' && l.percent !== null && l.percent < threshold);
    const missed = (d.missed || []).map(m => withMakeupStatus(m, threshold));
    const statusById = new Map(missed.map(m => [m.id, m]));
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
      streak: d.streak, streakMissed: (d.streakMissed || []).map(m => statusById.get(m.id) || withMakeupStatus(m, threshold)), missed,
      makeupPending: missed.filter(m => m.status !== 'confirmed').length, lastPresent: d.lastPresent,
      percent: d.percent, done: d.done, total: d.total, low, lowRecent, lessons,
      lagging: (d.percent !== null && d.percent < threshold) || lowRecent.length > 0,
      parent: row.parent_name, phone: row.phone, booked: booked.get(`${row.group_id}:${row.student_id}`) || [],
    };
  });
  // Предложения педагогов «на отработку»: открытые и решённые за последние 30 дней.
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const proposals = db.prepare(`SELECT * FROM makeup_proposals WHERE status = 'open' OR updated_at >= ? ORDER BY id`).all(since).map(proposalJson);
  const proposalsByKey = new Map();
  for (const p of proposals) {
    if (!proposalsByKey.has(p.key)) proposalsByKey.set(p.key, []);
    proposalsByKey.get(p.key).push(p);
  }
  for (const s of students) {
    const g = groupPercents.get(s.groupId) || [];
    s.groupAvg = g.length ? Math.round(g.reduce((a, b) => a + b, 0) / g.length * 10) / 10 : null;
    s.topic = makeupTopic(s, threshold);
    s.proposals = proposalsByKey.get(s.key) || [];
  }
  const list = m => [...m.values()].map(u => ({ ...u, groups: [...u.groups] }));
  return { run, students, proposals, unmatched: list(unmatched), partner: list(partner) };
}

// Тема предложения педагога: из пропущенного урока или урока с низким % (берётся из выгрузки, не из запроса).
function proposalTopic(s, kind, lessonId, threshold) {
  if (kind === 'missed') {
    const m = s.missed.find(x => x.id === lessonId);
    return m ? `Пропущен урок: «${m.title}» (${shortDate(m.date)})${m.status === 'nodata' ? '' : `, решено ${m.done} из ${m.total}`}` : null;
  }
  if (kind === 'low') {
    const l = s.lessons.find(x => x.id === lessonId && x.status === 'present' && x.percent !== null && x.percent < threshold);
    return l ? `Мало решено задач: «${l.title}» — ${Math.round(l.percent)}%` : null;
  }
  return kind === 'other' ? 'Другое' : null;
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
    const { run, students, unmatched, partner, proposals } = snapshot(db);
    const keys = new Set(students.map(s => s.key));
    return json(res, 200, { run: run && { id: run.id, finishedAt: run.finished_at }, threshold: getThreshold(),
      branches: BRANCHES, students, unmatched, partner, makeupStatuses: MAKEUP_STATUS,
      proposals: proposals.filter(p => p.status === 'open').map(p => ({ ...p, inSnapshot: keys.has(p.key) })) });
  }

  // CSV для Google Таблиц по списку, который куратор видит на вкладке (ключи «группа:ученик»).
  if (req.method === 'POST' && path === '/api/attendance/export') {
    if (!needsRole(req, res, ['curator'])) return;
    const body = await readObject(readBody, req);
    if (!body || !Array.isArray(body.keys) || body.keys.length > 20000 || !body.keys.every(k => typeof k === 'string' && /^\d{1,12}:\d{1,12}$/.test(k))) {
      return json(res, 400, { error: 'Неверный запрос' });
    }
    const { students } = snapshot(db);
    const byKey = new Map(students.map(s => [s.key, s]));
    const list = [...new Set(body.keys)].map(k => byKey.get(k)).filter(Boolean);
    const csv = buildMakeupCsv(list, getThreshold());
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store',
      'content-disposition': `attachment; filename="otrabotki-${moscowDate()}.csv"` });
    return res.end(csv);
  }

  // Рейтинг педагогов — видят куратор и преподаватели (только агрегаты, без учеников).
  if (req.method === 'GET' && path === '/api/attendance/rating') {
    if (!needsRole(req, res, ['curator', 'teacher'])) return;
    const { run, students } = snapshot(db);
    return json(res, 200, { run: run && { finishedAt: run.finished_at }, threshold: getThreshold(), rating: teacherRating(students) });
  }

  // Вкладка «Рейтинги» — только куратор: ученики (с именами) и педагоги.
  if (req.method === 'GET' && path === '/api/attendance/ratings') {
    if (!needsRole(req, res, ['curator'])) return;
    const { run, students } = snapshot(db);
    return json(res, 200, { run: run && { finishedAt: run.finished_at }, threshold: getThreshold(),
      teachers: teacherRating(students), students: studentRating(students), branches: BRANCHES });
  }

  // Кабинет преподавателя «Мои ученики»: ученики его групп из последней выгрузки, без телефонов и родителей.
  if (req.method === 'GET' && path === '/api/attendance/teacher') {
    if (!needsRole(req, res, ['curator', 'teacher'])) return;
    const name = cleanInput(query.get('name'), 80);
    if (!name || !db.prepare('SELECT 1 FROM teachers WHERE name = ?').get(name)) return json(res, 404, { error: 'Выберите себя в списке преподавателей.' });
    const { run, students } = snapshot(db);
    return json(res, 200, { run: run && { finishedAt: run.finished_at }, threshold: getThreshold(), teacher: name,
      makeupStatuses: MAKEUP_STATUS, students: students.filter(s => s.teacher === name).map(teacherStudent) });
  }

  // Преподаватель предлагает ученика на отработку: пропущенный урок, тема с низким % или другое (с комментарием).
  if (req.method === 'POST' && path === '/api/attendance/proposals') {
    if (!needsRole(req, res, ['curator', 'teacher'])) return;
    const body = await readObject(readBody, req);
    if (!body) return json(res, 400, { error: 'Неверный запрос' });
    const teacher = cleanInput(body.teacher, 80);
    const kind = ['missed', 'low', 'other'].includes(body.kind) ? body.kind : null;
    const lessonId = kind === 'other' ? null : Number(body.lessonId);
    const comment = cleanInput(body.comment, 300);
    if (!teacher || !db.prepare('SELECT 1 FROM teachers WHERE name = ?').get(teacher)) return json(res, 400, { error: 'Выберите себя в списке преподавателей.' });
    if (!kind || (kind !== 'other' && !Number.isSafeInteger(lessonId))) return json(res, 400, { error: 'Выберите пропущенный урок или тему.' });
    if (kind === 'other' && !comment) return json(res, 400, { error: 'Напишите в комментарии, что отработать.' });
    const threshold = getThreshold();
    const { students } = snapshot(db);
    const s = students.find(x => x.studentId === Number(body.studentId) && x.groupId === Number(body.groupId));
    if (!s || s.teacher !== teacher) return json(res, 404, { error: 'Ученик не найден в ваших группах (по последней выгрузке).' });
    const topic = proposalTopic(s, kind, lessonId, threshold);
    if (!topic) return json(res, 400, { error: 'Этого урока нет среди пропусков или уроков с низким %. Обновите страницу.' });
    const duplicate = db.prepare(`SELECT 1 FROM makeup_proposals WHERE status = 'open' AND student_id = ? AND group_id = ? AND kind = ? AND lesson_id IS ?`)
      .get(s.studentId, s.groupId, kind, lessonId);
    if (duplicate && kind !== 'other') return json(res, 409, { error: 'Этот урок уже предложен — ждёт решения куратора.' });
    if (db.prepare(`SELECT COUNT(*) AS n FROM makeup_proposals WHERE status = 'open' AND teacher = ?`).get(teacher).n >= 300) {
      return json(res, 429, { error: 'Слишком много открытых предложений. Подождите, пока куратор их разберёт.' });
    }
    const now = new Date().toISOString();
    const id = Number(db.prepare(`INSERT INTO makeup_proposals (student_id, group_id, student_name, group_title, city, teacher, kind, lesson_id, topic, comment, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`).run(s.studentId, s.groupId, s.name, s.groupTitle, s.city, teacher, kind, lessonId, topic, comment, now, now).lastInsertRowid);
    return json(res, 201, { id, topic, status: 'open' });
  }

  // Куратор отклоняет предложение; преподаватель может отозвать своё открытое предложение.
  if (req.method === 'POST' && (path === '/api/attendance/proposals/reject' || path === '/api/attendance/proposals/withdraw')) {
    const reject = path.endsWith('/reject');
    if (!needsRole(req, res, reject ? ['curator'] : ['curator', 'teacher'])) return;
    const body = await readObject(readBody, req);
    const id = Number(body?.id);
    if (!body || !Number.isSafeInteger(id)) return json(res, 400, { error: 'Неверный запрос' });
    const row = db.prepare('SELECT * FROM makeup_proposals WHERE id = ?').get(id);
    if (!row || row.status !== 'open') return json(res, 404, { error: 'Предложение не найдено или уже разобрано.' });
    if (!reject && row.teacher !== cleanInput(body.teacher, 80)) return json(res, 403, { error: 'Отозвать можно только своё предложение.' });
    db.prepare('UPDATE makeup_proposals SET status = ?, updated_at = ? WHERE id = ?').run(reject ? 'rejected' : 'withdrawn', new Date().toISOString(), id);
    return json(res, 200, { id, status: reject ? 'rejected' : 'withdrawn' });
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
      if (!result.error) {
        // Открытые предложения педагогов по этому ученику выполнены — он записан на отработку.
        db.prepare(`UPDATE makeup_proposals SET status = 'done', booking_id = ?, updated_at = ? WHERE status = 'open' AND student_id = ? AND group_id = ?`)
          .run(result.booking.id, new Date().toISOString(), s.studentId, s.groupId);
      }
      results.push(result.error ? { studentId: s.studentId, name: s.name, error: result.error } : { studentId: s.studentId, name: s.name, id: result.booking.id });
    }
    const saved = results.filter(r => r.id).length;
    return json(res, saved ? 201 : 409, { saved, results, error: saved ? undefined : results[0]?.error });
  }

  return json(res, 404, { error: 'not_found' });
}
