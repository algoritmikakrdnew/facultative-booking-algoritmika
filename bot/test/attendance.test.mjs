// Проверки разбора ответов backoffice и сопоставлений. Запуск: cd bot && npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLessons, parseGroupList, parseLessonStats, parseStudentList, summarizeStudent } from '../bo-parse.mjs';
import { createFixture } from '../attendance-fixture.mjs';
import { makeupTopic, matchTeacher, normalizePhone, venueCity } from '../attendance-api.mjs';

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
  assert.deepEqual(stats.get(s.id), { done: s.tasks[0].done, total: s.tasks[0].total });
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
  assert.equal(makeupTopic({ ...s, lowRecent: [] }), 'Пропущен урок: «М1У3. В» (15.11)');
});

test('сопоставление педагогов, телефонов и городов', () => {
  const teachers = ['Тимохин Дмитрий', 'Журавлёва Анна', 'Вершинин Егор'];
  assert.equal(matchTeacher('ТИМОХИН  дмитрий', '', teachers).name, 'Тимохин Дмитрий');
  assert.equal(matchTeacher('Журавлева Анна', '', teachers).name, 'Журавлёва Анна');
  assert.equal(matchTeacher('Дмитрий Тимохин', '', teachers).name, 'Тимохин Дмитрий');
  assert.equal(matchTeacher('Иванов Иван', '', teachers).source, 'unmatched');
  assert.equal(matchTeacher('', 'ККБ ГД ср 12:00 Вершинин Е', teachers).name, 'Вершинин Егор');
  assert.equal(normalizePhone('+7 (900) 123-45-67'), '+79001234567');
  assert.equal(normalizePhone('8 900 123 45 67'), '+79001234567');
  assert.equal(normalizePhone('123'), '');
  assert.equal(venueCity({ name: 'ККБ', address: 'ул. Байбакова 2/1, Краснодар' }), 'Краснодар');
  assert.equal(venueCity({ name: 'Онлайн', address: '' }), '');
});
