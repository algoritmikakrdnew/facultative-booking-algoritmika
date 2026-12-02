// Проверки разбора ответов backoffice и сопоставлений. Запуск: cd bot && npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAKEUP_STATUS, makeupStatus, normalizeLessons, parseGroupList, parseLessonStats, parseStudentList, summarizeStudent } from '../bo-parse.mjs';
import { createFixture } from '../attendance-fixture.mjs';
import { buildMakeupCsv, isSharedGroup, csvCell, CSV_COLUMNS, formatPhone, makeupTopic, matchTeacher, normalizePhone, teacherRating, teacherStudent, studentRating, attendancePercent, qualityScore,
  venueCity, withMakeupStatus } from '../attendance-api.mjs';

const fx = createFixture(new Date('2026-12-01T12:00:00Z'));

test('список учеников: номера ученика и группы, серия пропусков; пароль не читается', async () => {
  const { rows, maxPage } = parseStudentList(await fx.respond('/student?StudentSearch[branchId]=40'));
  assert.equal(maxPage, 1);
  assert.ok(rows.length > 10);
  assert.ok(rows.every(r => r.studentId > 0 && r.groupId > 0 && Number.isInteger(r.absenceStreak)));
  assert.ok(rows.every(r => !('password' in r)));
});

test('список групп и пагинация', () => {
  const html = '<table><tbody><tr data-key="5"><td data-col-seq="title"><a href="/group/view/5">Группа &amp; Ко</a></td><td data-col-seq="teacher">—</td></tr></tbody></table>'
    + '<ul class="pagination"><li><a href="/group?x=1&amp;page=1">1</a></li><li><a href="/group?x=1&amp;page=3">3</a></li></ul>';
  const { rows, maxPage } = parseGroupList(html);
  assert.equal(maxPage, 3);
  assert.deepEqual([rows[0].id, rows[0].title, rows[0].teacher], [5, 'Группа & Ко', '']);
});

test('задачи урока: зелёные уровни, бонус не считается', async () => {
  const g = fx.groups[0];
  const stats = parseLessonStats(await fx.respond(`/group/default/stats?groupLessonId=${g.lessons[0].id}`));
  const s = g.students[0];
  assert.deepEqual(stats.get(s.id), { done: s.tasks[0].done, total: s.tasks[0].total, confirmed: s.tasks[0].checked });
});

test('отметка педагога в таблице задач: checked, без checked, нет поля', () => {
  const row = (id, input) => `<tr class="lessons-table__tr"><td><a href="/student/update/${id}">x</a>${input}</td>`
    + '<td><div class="lessons-table__task"><div class="lessons-table__track-name">Задачи</div><a class="lessons-table__level lessons-table__level--green"></a><a class="lessons-table__level"></a></div></td></tr>';
  const html = row(1, '<input type="checkbox" name="confirmedByTeacher" value="1" checked>')
    + row(2, '<input type="checkbox" name="confirmedByTeacher" value="1" data-checked="0">')
    + row(3, '<input checked="checked" class="x" name="confirmedByTeacher" type="checkbox">') + row(4, '');
  const stats = parseLessonStats(html);
  assert.deepEqual([1, 2, 3, 4].map(id => stats.get(id).confirmed), [true, false, true, null]);
  assert.deepEqual([stats.get(1).done, stats.get(1).total], [1, 2]);
});

test('статус отработки пропущенного урока', () => {
  assert.equal(makeupStatus({ marked: true, done: 5, total: 10 }), 'confirmed');
  assert.equal(makeupStatus({ marked: true, done: 4, total: 10 }), 'mismatch');
  assert.equal(makeupStatus({ marked: false, done: 6, total: 10 }), 'self');
  assert.equal(makeupStatus({ marked: false, done: 0, total: 10 }), 'not_done');
  assert.equal(makeupStatus({ marked: true, done: 0, total: 0 }), 'nodata');      // у урока нет задач — не 0 %
  assert.equal(makeupStatus({ marked: false, done: null, total: null }), 'nodata'); // таблица не загрузилась
  assert.equal(makeupStatus({ marked: true, done: 6, total: 10 }, 70), 'mismatch'); // порог настраивается
  assert.equal(Object.keys(MAKEUP_STATUS).length, 5);
  // Старый снимок без задач: отметка берётся из статуса посещаемости, статус — «нет данных».
  assert.deepEqual(withMakeupStatus({ id: 1, workedOff: true }, 50), { id: 1, workedOff: true, marked: true, status: 'nodata' });
});

test('итог по ученику: серия пропусков, пропущенные уроки, процент', () => {
  const lessons = normalizeLessons([
    { id: 1, lessonId: 10, number: 1, title: 'А', content: 'М1У1', startTime: '2026-11-01T10:00:00+03:00' },
    { id: 2, lessonId: 11, number: 2, title: 'Б', content: 'М1У2', startTime: '2026-11-08T10:00:00+03:00' },
    { id: 3, lessonId: 11, number: 3, title: 'В', content: 'М1У3', startTime: '2026-11-15T10:00:00+03:00' },
    { id: 4, lessonId: 12, number: 4, title: 'Г', content: 'М1У4', startTime: '2026-12-20T10:00:00+03:00' },
  ], new Date('2026-12-01T00:00:00Z'));
  const attendance = [{ lesson_id: 10, status: 'present' }, { lesson_id: 11, status: 'confirmed-by-teacher' }, { lesson_id: 11, status: 'absent' }, { lesson_id: 12, status: 'future' }];
  const stats = new Map([[1, new Map([[7, { done: 3, total: 4 }]])], [2, new Map([[7, { done: 0, total: 4 }]])], [3, new Map([[7, { done: 1, total: 2 }]])]]);
  const s = summarizeStudent({ studentId: 7, lessons, attendance, stats });
  assert.equal(s.streak, 2);
  assert.deepEqual(s.streakMissed.map(m => [m.title, m.workedOff]), [['М1У2. Б', true], ['М1У3. В', false]]);
  assert.equal(s.attended, 1);
  assert.equal(s.percent, 75); // только урок, где ученик присутствовал (3 из 4)
  assert.deepEqual([s.done, s.total], [3, 4]);
  assert.equal(s.lastPresent.title, 'М1У1. А');
  // Урок 2: отметка есть, решено 0 из 4 — расхождение; урок 3: отметки нет, решено 1 из 2 (50 %) — возможно сам.
  assert.deepEqual(s.missed.map(m => withMakeupStatus(m, 50).status), ['mismatch', 'self']);
  assert.deepEqual(s.missed.map(m => [m.marked, m.done, m.total]), [[true, 0, 4], [false, 1, 2]]);
  assert.equal(makeupTopic({ ...s, lowRecent: [] }), 'Пропущен урок: «М1У2. Б» (08.11), «М1У3. В» (15.11)');
  // Подтверждённая задачами отработка в «что отработать» не попадает.
  const ok = summarizeStudent({ studentId: 7, lessons, attendance, stats: new Map([...stats, [2, new Map([[7, { done: 4, total: 4 }]])]]) });
  assert.equal(makeupTopic({ ...ok, lowRecent: [] }), 'Пропущен урок: «М1У3. В» (15.11)');
  // Таблица урока не загрузилась — «нет данных», а не 0 %.
  const failed = summarizeStudent({ studentId: 7, lessons, attendance, stats: new Map([...stats, [3, null]]) });
  assert.equal(failed.missed[1].statsNote, 'failed');
  assert.equal(withMakeupStatus(failed.missed[1], 50).status, 'nodata');
});

const student = (over = {}) => ({
  key: '5:7', studentId: 7, groupId: 5, name: 'Орлов Глеб', age: 10, city: 'Краснодар', groupTitle: 'ККБ ВП, сб', course: 'ВП', venue: 'ККБ',
  isOnline: false, lessonsPassed: 3, lessonsTotal: 30, attended: 1, streak: 1, lastPresent: { title: 'А', date: '2026-11-01' },
  percent: 40, done: 4, total: 10, groupAvg: 55, lagging: true, topic: 'Пропущен урок', teacher: 'Тимохин Дмитрий',
  parent: 'Орлова Мама', phone: '8 900 123-45-67', low: [], lowRecent: [], booked: [{ id: 'uuid', loc: 1, date: '2026-12-05', time: '10:00', teacher: 'Цой Андрей', topic: 'x' }],
  missed: [{ id: 2, title: 'Б, "кавычки"', date: '2026-11-08', marked: true, done: 0, total: 4, percent: 0, statsNote: '' },
    { id: 3, title: '=СУММ(1)', date: '2026-11-15', marked: false, done: null, total: null, percent: null, statsNote: 'failed' }],
  proposals: [], ...over,
});
const withStatuses = s => ({ ...s, missed: s.missed.map(m => withMakeupStatus(m, 50)) });

test('CSV для Google Таблиц: BOM, запятые, экранирование, телефон текстом', () => {
  const csv = buildMakeupCsv([student(), student({ key: '5:8', studentId: 8, name: 'Без Пропусков', missed: [], phone: '', parent: '' })]);
  assert.ok(csv.startsWith('﻿'));
  const lines = csv.slice(1).trimEnd().split('\r\n');
  assert.equal(lines.length, 4); // заголовок + 2 пропуска + ученик без пропусков
  assert.equal(lines[0], CSV_COLUMNS.map(c => `"${c}"`).join(','));
  assert.equal(CSV_COLUMNS.length, 14);
  // Новые пропуски сверху; формула в теме урока обезврежена апострофом; нет данных — пустые числа и пояснение.
  assert.ok(lines[1].includes(`"15.11.2026 =СУММ(1)","Нет","","","","Нет данных по задачам"`));
  assert.ok(lines[1].includes('таблица задач урока не загрузилась'));
  assert.ok(lines[2].includes(`"08.11.2026 Б, ""кавычки""","Да","0","4","0%","Расхождение: отметка есть, задач мало/не решены"`));
  assert.ok(lines[2].includes(`"'+7 (900) 123-45-67"`));
  assert.ok(lines[2].includes('"https://backoffice.algoritmika.org/student/update/7","ККБ ВП, сб","https://backoffice.algoritmika.org/group/view/5"'));
  assert.ok(lines[2].includes('Записан на отработку 05.12 10:00'));
  assert.ok(lines[3].includes('"нет пропусков"'));
  assert.equal(csvCell('-1'), `"'-1"`);
  assert.equal(csvCell('@x'), `"'@x"`);
  assert.equal(csvCell(null), '""');
  assert.equal(formatPhone('+79001234567'), '+7 (900) 123-45-67');
  assert.equal(formatPhone('12-34'), '12-34');
});

test('кабинет преподавателя: без телефона, родителя и номера записи', () => {
  const t = teacherStudent(withStatuses(student()));
  for (const field of ['phone', 'parent', 'teacherBo', 'branchId']) assert.ok(!(field in t), field);
  assert.ok(!JSON.stringify(t).includes('900'));
  assert.ok(!JSON.stringify(t).includes('Мама'));
  assert.ok(!('id' in t.booked[0]));
  assert.equal(t.missed[0].status, 'mismatch');
});

test('рейтинг педагогов: средний % по ученикам с данными, мало данных — внизу', () => {
  const rows = [
    ...[60, 80, null, 70].map((p, i) => student({ key: `1:${i}`, groupId: 1, percent: p, teacher: 'А', lagging: p === null, city: 'Краснодар' })),
    ...[90, 95].map((p, i) => student({ key: `2:${i}`, groupId: 2, percent: p, teacher: 'Б', city: 'Нефтеюганск', lagging: false })),
    ...[50, 50, 52].map((p, i) => student({ key: `3:${i}`, groupId: 3, percent: p, teacher: 'В', city: i ? 'Санкт-Петербург' : 'Краснодар', lagging: false })),
    student({ teacher: '' }),
  ];
  const r = teacherRating(rows);
  assert.deepEqual(r.map(x => [x.teacher, x.avg, x.fewData]), [['А', 70, false], ['В', 50.7, false], ['Б', 92.5, true]]);
  assert.deepEqual([r[0].students, r[0].withData, r[0].lagging], [4, 3, 1]);
  assert.deepEqual(r[1].cities, ['Краснодар', 'Санкт-Петербург']);
});

test('рейтинг учеников и балл качества: задачи 60% + посещаемость 40%', () => {
  const L = (...st) => st.map((status, n) => ({ n, status }));
  assert.equal(attendancePercent({ lessons: L('present', 'absent', 'present', 'present', 'inactive') }), 75);
  assert.equal(attendancePercent({ lessons: [] }), null);
  assert.equal(qualityScore(80, 50), 68);
  assert.equal(qualityScore(80, null), 80);
  const rows = [
    student({ key: 'a', name: 'Аня', percent: 90, attended: 2, lessons: L('present', 'present') }),
    student({ key: 'b', name: 'Боря', percent: 70, attended: 4, lessons: L('present', 'present', 'present', 'present') }),
    student({ key: 'c', name: 'Вера', percent: 90, attended: 3, lessons: L('present', 'absent', 'present', 'present') }),
    student({ key: 'd', name: 'Гена', percent: null, attended: 5 }),
  ];
  const r = studentRating(rows);
  assert.deepEqual(r.map(x => [x.name, x.score, x.fewData]), [['Вера', 84, false], ['Боря', 82, false], ['Аня', 94, true]]);
  assert.ok(!('phone' in r[0]) && !('parent' in r[0]));
});

test('сопоставление педагогов, телефонов и городов', () => {
  const teachers = ['Тимохин Дмитрий', 'Журавлёва Анна', 'Вершинин Егор'];
  assert.equal(matchTeacher('ТИМОХИН  дмитрий', '', teachers).name, 'Тимохин Дмитрий');
  assert.equal(matchTeacher('Журавлева Анна', '', teachers).name, 'Журавлёва Анна');
  assert.equal(matchTeacher('Дмитрий Тимохин', '', teachers).name, 'Тимохин Дмитрий');
  assert.equal(matchTeacher('Иванов Иван', '', teachers).source, 'unmatched');
  assert.equal(matchTeacher('Тимохин Д', '', teachers).name, 'Тимохин Дмитрий');
  assert.equal(matchTeacher('Д. Тимохин', '', teachers).name, 'Тимохин Дмитрий');
  assert.equal(matchTeacher('Тимохин А', '', teachers).source, 'unmatched');
  assert.equal(matchTeacher('Цой А', '', [...teachers, 'Цой Андрей', 'Цой Алина']).source, 'unmatched');
  assert.equal(isSharedGroup('11 ps1 общ сб 9-00 МСК 26/27', 1), true);
  assert.equal(isSharedGroup('7 PP2 общ. ВС 17:30', 1), true);
  assert.equal(isSharedGroup('7 PP2 общ. ВС 17:30', 0), false);
  assert.equal(matchTeacher('', 'ККБ ГД ср 12:00 Вершинин Е', teachers).name, 'Вершинин Егор');
  assert.equal(normalizePhone('+7 (900) 123-45-67'), '+79001234567');
  assert.equal(normalizePhone('8 900 123 45 67'), '+79001234567');
  assert.equal(normalizePhone('123'), '');
  assert.equal(venueCity({ name: 'ККБ', address: 'ул. Байбакова 2/1, Краснодар' }), 'Краснодар');
  assert.equal(venueCity({ name: 'Онлайн', address: '' }), '');
});
