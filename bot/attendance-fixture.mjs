// Вымышленный backoffice для локальной проверки (BO_FIXTURE=1). Отдаёт ответы той же формы, что настоящий:
// HTML-таблицы GridView, JSON API и фрагмент lessons-table, — чтобы проверялся тот же код разбора.
// Все ученики, родители и телефоны выдуманы.

const SURNAMES = ['Орлов', 'Соколова', 'Медведев', 'Лисицына', 'Зайцев', 'Волкова', 'Ёжиков', 'Белкина', 'Совин', 'Журавлёва', 'Котов', 'Синицына'];
const NAMES = ['Артём', 'Маша', 'Глеб', 'Вера', 'Тимур', 'Соня', 'Лев', 'Ева', 'Миша', 'Алиса', 'Федя', 'Нина'];
const DAY = 86_400_000;

function random(seed) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function createFixture(now = new Date()) {
  const rnd = random(20261201);
  const GROUPS = [
    { id: 900001, branch: 40, title: 'ККБ ВП сб 10:00 Тимохин Д', venue: 'Краснодар, ККБ', teacher: 'Тимохин Дмитрий', course: 'Визуальное программирование', passed: 12, total: 36, n: 7 },
    { id: 900002, branch: 40, title: 'ЮМР Python вс 12:00 Фомина Д', venue: 'Краснодар, ЮМР', teacher: 'Фомина Диана', course: 'Питон Старт 1-й год', passed: 10, total: 32, n: 6 },
    { id: 900003, branch: 40, title: 'ЦМР Сайты ср 17:00 Кузнецова А', venue: 'Краснодар, ЦМР', teacher: 'Кузнецова Алиса', course: 'Создание веб-сайтов', passed: 8, total: 32, n: 5 },
    { id: 900004, branch: 40, title: 'ККБ ГД ср 12:00 Сарян Т', venue: 'Краснодар, ККБ', teacher: '', course: 'Геймдизайн', passed: 5, total: 36, n: 4 },
    { id: 900005, branch: 40, title: 'Online Unity пт 18:00 Цой А', venue: 'Online', online: true, teacher: 'Цой Андрей', course: 'Разработка игр на Юнити', passed: 11, total: 36, n: 4 },
    { id: 900006, branch: 2343, title: 'Славы ВП сб 11:00 Блохина В', venue: 'Проспект Славы', teacher: 'Блохина Виктория', course: 'Визуальное программирование', passed: 12, total: 37, n: 6 },
    { id: 900007, branch: 2755, title: 'НЮ Python вт 16:00 Никулин Е', venue: 'Нефтеюганск, мкр 12, д 63', teacher: 'Никулин Евгений', course: 'Питон Старт 1-й год', passed: 9, total: 32, n: 6 },
    { id: 900008, branch: 2755, title: 'НЮ ВП чт 15:00 Тимохин Д', venue: 'Нефтеюганск, мкр 12, д 63', teacher: 'тимохин дмитрий', course: 'Визуальное программирование', passed: 0, total: 36, n: 3 },
  ];
  let studentSeq = 800000;
  for (const g of GROUPS) {
    // Занятия раз в неделю; passed — уже прошли, последнее прошедшее — 2 дня назад.
    g.lessons = Array.from({ length: g.total }, (_, i) => {
      const start = new Date(now.getTime() - (g.passed - 1 - i) * 7 * DAY - 2 * DAY);
      start.setUTCHours(9, 0, 0, 0);
      return { id: g.id * 100 + i + 1, lessonId: 5000 + i, number: i + 1, title: `Тема урока ${i + 1}`, content: `М${Math.floor(i / 4) + 1}У${i % 4 + 1}`,
        startTime: start.toISOString().replace('.000Z', '+00:00'), status: i < g.passed ? 10 : 0, isArchived: 0, isAdditional: 0 };
    });
    g.students = Array.from({ length: g.n }, (_, i) => {
      const id = ++studentSeq;
      const skill = 0.25 + rnd() * 0.75;
      const name = `${SURNAMES[(id + i) % SURNAMES.length]} ${NAMES[(id * 7 + i) % NAMES.length]}`;
      // Серия пропусков в конце: у части учеников 1 или 2 последних урока пропущено.
      const tail = i === 0 ? 1 : i === 1 ? 2 : i === 2 && g.id % 2 ? 1 : 0;
      const marks = g.lessons.map((l, k) => {
        if (k >= g.passed) return 'future';
        if (i === 3 && k < 2) return 'inactive'; // пришёл в группу позже
        if (k >= g.passed - tail) return 'absent';
        if (i === 4 && (k === 3 || k === 5)) return 'absent'; // пропуски уроков без задач / с незагруженной таблицей
        const r = rnd();
        return r < 0.07 ? 'absent' : r < 0.1 ? 'confirmed-by-teacher' : 'present';
      });
      const tasks = g.lessons.map((l, k) => {
        // У одного урока группы 900002 задач нет (проверка «нет данных по задачам»).
        const total = g.id === 900002 && k === 3 ? 0 : 6 + (k % 4) * 2;
        const present = marks[k] === 'present' || marks[k] === 'confirmed-by-teacher';
        // Пропуск без отметки: иногда ученик сам решил задачи дома (≈25 %), обычно — почти ничего.
        const done = present ? Math.min(total, Math.round(total * skill * (0.6 + rnd() * 0.6)))
          : rnd() < 0.25 ? Math.round(total * (0.6 + rnd() * 0.4)) : Math.round(total * rnd() * 0.2);
        // Галочка «отработано» в таблице задач: всегда у статуса confirmed-by-teacher, иногда — у обычного пропуска.
        const checked = marks[k] === 'confirmed-by-teacher' || (marks[k] === 'absent' && rnd() < 0.15);
        return { total, done, bonus: 2, checked };
      });
      return { id, name, age: 8 + ((id + i) % 7), parent: `${SURNAMES[(id + i) % SURNAMES.length]}а Мама ${i + 1}`,
        phone: `+7 (900) 000-${String(10 + (id % 90)).padStart(2, '0')}-${String(10 + i).padStart(2, '0')}`, marks, tasks };
    });
  }
  const branchCity = { 40: 'Краснодар', 2343: 'Санкт-Петербург', 2755: 'Нефтеюганск' };

  function studentListHtml(branch) {
    const rows = GROUPS.filter(g => g.branch === branch && g.passed > 0).flatMap(g => g.students.map(s => {
      let streak = 0;
      for (let k = g.passed - 1; k >= 0 && s.marks[k] !== 'present' && s.marks[k] !== 'inactive'; k--) streak++;
      return `<tr data-key="${s.id}"><td data-col-seq="id">${s.id}</td><td data-col-seq="fullname"><a href="/student/update/${s.id}">${esc(s.name)}</a></td>`
        + `<td data-col-seq="password">******</td><td data-col-seq="groupId"><a href="/group/view/${g.id}">${g.id}</a></td>`
        + `<td data-col-seq="absence_streak">${streak}</td></tr>`;
    }));
    return `<table><thead><tr><th>ID</th></tr></thead><tbody>${rows.join('')}</tbody></table><ul class="pagination"><li class="active"><a href="/student?page=1">1</a></li></ul>`;
  }

  function groupListHtml(branch) {
    const rows = GROUPS.filter(g => g.branch === branch).map(g => `<tr data-key="${g.id}"><td data-col-seq="id">${g.id}</td>`
      + `<td data-col-seq="title"><a href="/group/view/${g.id}">${esc(g.title)}</a></td><td data-col-seq="venue">${esc(g.venue)}</td>`
      + `<td data-col-seq="teacher">${g.teacher ? `<a href="/user/update/1">${esc(g.teacher)}</a>` : '—'}</td><td data-col-seq="course">${esc(g.course)}</td></tr>`);
    return `<table><tbody>${rows.join('')}</tbody></table>`;
  }

  function statsHtml(g, index) {
    const rows = g.students.filter(s => s.marks[index] !== 'inactive').map(s => {
      const t = s.tasks[index];
      const levels = (total, done) => Array.from({ length: total }, (_, k) => `<a class="lessons-table__level${k < done ? ' lessons-table__level--green' : ''}" href="#"></a>`).join('');
      const task = (name, total, done) => `<div class="lessons-table__task"><div class="lessons-table__task-progress"><div class="lessons-table__track-name">${name}</div>`
        + `<div class="lessons-table__flex"><div class="lessons-table__levels">${levels(total, done)}</div></div></div></div>`;
      const half = Math.floor(t.total / 2), doneA = Math.min(half, t.done);
      return `<tr class="lessons-table__tr"><td class="lessons-table__meta-td"><div class="lessons-table__meta-name"><a href="/student/update/${s.id}">${esc(s.name)}</a></div>`
        + `<label class="lessons-table__confirm"><input type="checkbox" name="confirmedByTeacher" value="1"${t.checked ? ' checked' : ''}> Отработано</label></td>`
        + `<td class="lessons-table__levels-td">${task('Задачи урока (трек 1)', half, doneA)}${task('Бонус: дополнительная задача (трек 1)', t.bonus, 1)}`
        + `${task('Проверь себя (трек 1)', t.total - half, t.done - doneA)}</td></tr>`;
    });
    return `<table class="lessons-table">${rows.join('')}</table>`;
  }

  const ok = data => ({ status: 'success', data });
  function respond(path) {
    const url = new URL(path, 'https://backoffice.test');
    const p = url.searchParams;
    const group = id => GROUPS.find(g => g.id === Number(id));
    if (url.pathname === '/student') return studentListHtml(Number(p.get('StudentSearch[branchId]')));
    if (url.pathname === '/group') return groupListHtml(Number(p.get('GroupSearch[branch]')));
    if (url.pathname === '/api/v1/user/profile/index') return ok({ name: 'Тестовый куратор' });
    const groupApi = url.pathname.match(/^\/api\/v1\/group\/(\d+)$/);
    if (groupApi) {
      const g = group(groupApi[1]);
      if (!g) throw new Error('Backoffice ответил 404');
      return ok({ id: g.id, title: g.title, type: { value: 'regular' }, status: { value: 10 }, isOnline: !!g.online,
        course: { name: g.course, contentType: 'course' }, venue: { title: g.venue }, teacher: g.teacher ? { name: g.teacher } : null,
        teachers: [], branch: { id: g.branch, title: branchCity[g.branch] }, lessons_passed: g.passed, lessons_total: g.total });
    }
    if (url.pathname === '/api/v2/group/lesson/index') return ok({ items: group(p.get('groupId'))?.lessons || [], _meta: { pageCount: 1 } });
    if (url.pathname === '/api/v2/group/student/index') {
      const g = group(p.get('groupId'));
      const former = { id: 799999, fullName: 'Бывший Ученик', activeGroups: [] }; // отчисленный — не должен попасть в выгрузку
      return ok({ items: [...(g?.students || []).map(s => ({ id: s.id, fullName: s.name, age: s.age, parentName: s.parent, phone: s.phone,
        password: 'не-сохранять', activeGroups: [{ id: g.id, status: 0 }] })), former] });
    }
    if (url.pathname === '/api/v1/stats/default/attendance') {
      const g = group(p.get('group'));
      const ids = p.getAll('students[]').map(Number);
      return ok(g.students.filter(s => ids.includes(s.id)).map(s => ({ student_id: s.id,
        attendance: g.lessons.map((l, k) => ({ lesson_id: l.lessonId, lesson_title: l.title, start_time_formatted: l.startTime, status: s.marks[k] })) })));
    }
    if (url.pathname === '/group/default/stats') {
      const id = Number(p.get('groupLessonId'));
      const g = GROUPS.find(x => x.lessons.some(l => l.id === id));
      // Таблица 6-го урока группы 900003 «не загружается» (проверка: выгрузка не падает, урок — «нет данных»).
      if (g.id === 900003 && id === 900003 * 100 + 6) throw new Error('Backoffice ответил 502 на /group/default/stats');
      return statsHtml(g, g.lessons.findIndex(l => l.id === id));
    }
    throw new Error('Backoffice ответил 404 на ' + url.pathname);
  }
  return { respond: async path => respond(path), groups: GROUPS };
}
