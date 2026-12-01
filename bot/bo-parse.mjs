// Разбор ответов backoffice Алгоритмики. Только чистые функции без зависимостей от Node:
// тот же код можно прогнать в браузере на реальных страницах, чтобы проверить разбор.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–' };

export function decodeHtml(text) {
  return String(text ?? '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

export function htmlText(html) {
  return decodeHtml(String(html ?? '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Таблица Yii2 GridView: строки tr[data-key], ячейки td[data-col-seq]. Возвращает сырой HTML ячеек.
export function parseGrid(html) {
  const rows = [];
  for (const tr of String(html).matchAll(/<tr\b[^>]*\bdata-key="([^"]+)"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = {};
    for (const td of tr[2].matchAll(/<td\b[^>]*\bdata-col-seq="([^"]+)"[^>]*>([\s\S]*?)<\/td>/g)) cells[td[1]] = td[2];
    rows.push({ key: tr[1], cells });
  }
  const pagination = String(html).match(/<ul class="pagination">([\s\S]*?)<\/ul>/)?.[1] || '';
  const pages = [...pagination.matchAll(/[?&;]page=(\d+)/g)].map(m => Number(m[1]));
  return { rows, maxPage: Math.max(1, ...pages) };
}

const cellText = (cells, key) => htmlText(cells[key]).replace(/^—$/, '');

// Список учеников /student с фильтрами (активные ученики активных групп). Берём только номера ученика и группы
// и серию пропусков; пароль и прочие колонки не читаем.
export function parseStudentList(html) {
  const { rows, maxPage } = parseGrid(html);
  return { maxPage, rows: rows.map(({ cells }) => ({
    studentId: Number((cells.fullname || '').match(/\/student\/update\/(\d+)/)?.[1] || cellText(cells, 'id')),
    groupId: Number((cells.groupId || cells.groupTitle || '').match(/\/group\/view\/(\d+)/)?.[1] || cellText(cells, 'groupId')),
    absenceStreak: parseInt(cellText(cells, 'absence_streak'), 10),
  })).filter(r => r.studentId && r.groupId) };
}

// Список групп /group (используется как запасной источник; основной — JSON /api/v1/group/{id}).
export function parseGroupList(html) {
  const { rows, maxPage } = parseGrid(html);
  return { maxPage, rows: rows.map(({ key, cells }) => ({
    id: Number(key), title: cellText(cells, 'title'), venue: cellText(cells, 'venue'), venueLocation: cellText(cells, 'venueLocation'),
    teacher: cellText(cells, 'teacher'), course: cellText(cells, 'course'), contentType: cellText(cells, 'courseContentType'),
    isOnline: /онлайн|online/i.test(cellText(cells, 'is_online')), type: cellText(cells, 'type'), status: cellText(cells, 'status'),
  })) };
}

// Фрагмент /group/default/stats?groupLessonId=… — таблица lessons-table: строка на ученика, блоки заданий по трекам.
// Решённый уровень — lessons-table__level--green. Задачи «Бонус…» не считаем.
// confirmed — отметка педагога «отработано» (input[name="confirmedByTeacher"] с checked); null, если поля в строке нет.
export function parseLessonStats(html) {
  const result = new Map();
  const parts = String(html).split(/<tr\b[^>]*\blessons-table__tr\b[^>]*>/).slice(1);
  for (const part of parts) {
    const row = part.split(/<\/tr>/)[0];
    const studentId = Number(row.match(/\/student\/update\/(\d+)/)?.[1]);
    if (!studentId) continue;
    let done = 0, total = 0;
    for (const task of row.split(/class="lessons-table__task"/).slice(1)) {
      const name = htmlText(task.match(/lessons-table__track-name"[^>]*>([\s\S]*?)<\/div>/)?.[1] || '');
      if (/бонус/i.test(name)) continue;
      total += (task.match(/class="lessons-table__level[\s"]/g) || []).length;
      done += (task.match(/lessons-table__level--green/g) || []).length;
    }
    const input = row.match(/<input\b[^>]*\bname=["']confirmedByTeacher["'][^>]*>/i)?.[0];
    result.set(studentId, { done, total, confirmed: input ? /\schecked(?=[\s=/>]|$)/i.test(input) : null });
  }
  return result;
}

export const pct = (done, total) => total ? Math.round(done / total * 1000) / 10 : null;

// Итог по ученику. lessons — занятия группы по порядку (id, title, date, passed);
// attendance — статусы из /api/v1/stats/default/attendance в том же порядке;
// stats — Map(groupLessonId → Map(studentId → {done,total,confirmed})); null вместо Map — таблица урока не загрузилась.
export function summarizeStudent({ studentId, lessons, attendance, stats, threshold = 50 }) {
  const used = new Set();
  const statusByLesson = new Map();
  (attendance || []).forEach((entry, index) => {
    let lesson = lessons.find(l => !used.has(l.id) && l.lessonId === entry.lesson_id);
    if (!lesson && lessons[index] && !used.has(lessons[index].id)) lesson = lessons[index];
    if (!lesson) return;
    used.add(lesson.id);
    statusByLesson.set(lesson.id, entry.status);
  });
  const perLesson = [];
  for (const lesson of lessons) {
    if (!lesson.passed) continue;
    const status = statusByLesson.get(lesson.id) || 'unknown';
    if (status === 'inactive' || status === 'future') continue; // ученика ещё не было в группе
    const table = stats.get(lesson.id);
    const s = table?.get(studentId);
    perLesson.push({ id: lesson.id, n: lesson.number, title: lesson.title, date: lesson.date, status,
      done: s?.done ?? null, total: s?.total ?? null, percent: s ? pct(s.done, s.total) : null,
      // Отметка педагога: статус посещаемости «отработано» или галочка в таблице задач урока.
      marked: status === 'confirmed-by-teacher' || s?.confirmed === true,
      statsNote: !table ? 'failed' : !s ? 'absent' : !s.total ? 'empty' : '' });
  }
  const visited = perLesson.filter(l => ['present', 'absent', 'confirmed-by-teacher'].includes(l.status));
  let streak = 0;
  for (let i = visited.length - 1; i >= 0 && visited[i].status !== 'present'; i--) streak++;
  // Пропущенный урок с данными для проверки отработки (статус считается при показе — порог может меняться).
  const missedInfo = l => ({ id: l.id, title: l.title, date: l.date, workedOff: l.status === 'confirmed-by-teacher',
    marked: l.marked, done: l.done, total: l.total, percent: l.percent, statsNote: l.statsNote });
  const missed = perLesson.filter(l => l.status === 'absent' || l.status === 'confirmed-by-teacher').map(missedInfo);
  const streakMissed = visited.slice(visited.length - streak).map(missedInfo);
  const lastPresent = [...perLesson].reverse().find(l => l.status === 'present');
  // % задач — только по урокам, где ученик присутствовал: пропуски учитываются отдельно (серия и список пропусков).
  const counted = perLesson.filter(l => l.status === 'present' && l.total);
  const done = counted.reduce((n, l) => n + l.done, 0), total = counted.reduce((n, l) => n + l.total, 0);
  const low = counted.filter(l => l.percent < threshold)
    .map(l => ({ id: l.id, title: l.title, date: l.date, percent: l.percent }));
  return {
    attended: perLesson.filter(l => l.status === 'present').length,
    streak, streakMissed, missed, lastPresent: lastPresent ? { title: lastPresent.title, date: lastPresent.date } : null,
    done, total, percent: pct(done, total), low,
    lessons: perLesson.map(l => ({ id: l.id, n: l.n, title: l.title, date: l.date, status: l.status, percent: l.percent })),
  };
}

// Статус отработки пропущенного урока. threshold — тот же порог «низкого» %, что на вкладке (по умолчанию 50).
// Нет задач у урока или таблица не загрузилась — «нет данных», а не 0 %.
export const MAKEUP_STATUS = {
  confirmed: 'Отработка подтверждена задачами',
  mismatch: 'Расхождение: отметка есть, задач мало/не решены',
  self: 'Возможна самостоятельная работа',
  not_done: 'Не отработано',
  nodata: 'Нет данных по задачам',
};
export function makeupStatus(m, threshold = 50) {
  if (!m || !Number.isFinite(m.total) || m.total <= 0 || !Number.isFinite(m.done)) return 'nodata';
  const solved = m.done / m.total * 100 >= threshold;
  if (m.marked) return solved ? 'confirmed' : 'mismatch';
  return solved ? 'self' : 'not_done';
}

// Занятия группы из /api/v2/group/lesson/index.
export function normalizeLessons(items, now = new Date()) {
  return (items || []).filter(l => !l.isArchived)
    .sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)) || a.number - b.number)
    .map(l => ({ id: l.id, lessonId: l.lessonId, number: l.number,
      title: [l.content, l.title].filter(Boolean).join('. '), date: String(l.startTime || '').slice(0, 10),
      passed: !!l.startTime && new Date(l.startTime) <= now }));
}
