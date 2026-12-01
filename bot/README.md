# Сервер Алгоритмики

Node.js-сервер для сайта факультативов и будущей интеграции Telegram/MAX.

## Требования

Node.js 24+ (встроенный `node:sqlite`). Для локального запуска скопируйте `.env.example` в `.env`, задайте `CURATOR_PASSWORD` и `TEACHER_PASSWORD`, затем:

```powershell
node --env-file=.env server.mjs
```

Откройте `http://localhost:8080`. Страница записи доступна по `/`, состояние сервера — `GET /health`.

## API сайта

- `GET /api/schedule` — общее расписание;
- `POST /api/schedule` / `DELETE /api/schedule` — изменения куратора;
- `GET /api/availability` — количество записей на слот без персональных данных;
- `POST /api/booking-requests` — сохранить запись; сервер проверяет общий лимит 10 детей на площадку, дату и время;
- `GET /api/bookings` — список записей для авторизованных кабинетов;
- `GET/POST /api/teachers` — общий список преподавателей;
- `POST /api/auth` — проверка пароля куратора или преподавателя.
- `GET /api/attendance/status` — подключение backoffice, ход и итог выгрузки;
- `POST /api/attendance/sync` — запустить выгрузку (куратор);
- `GET /api/attendance/students` — последний снимок учеников с пропусками и % задач (куратор);
- `POST /api/attendance/book` — записать отмеченных учеников в слот с пометкой «что отработать» (куратор);
- `PUT /api/attendance/settings` — порог «низкого» % задач (куратор);
- `POST /api/attendance/export` — CSV для Google Таблиц по списку ключей `группа:ученик` (куратор);
- `GET /api/attendance/rating` — рейтинг педагогов (куратор, преподаватель);
- `GET /api/attendance/teacher?name=` — «Мои ученики» без телефонов и родителей (куратор, преподаватель);
- `POST /api/attendance/proposals` — предложить ученика на отработку; `POST /api/attendance/proposals/withdraw` — отозвать своё (преподаватель); `POST /api/attendance/proposals/reject` — отклонить (куратор);
- `GET /api/bookings` преподавателю отдаёт записи без телефона и имени родителя (с «что отработать»);
- `POST /api/bo/login/start|stop|input`, `GET /api/bo/login/frame` — окно входа в backoffice (куратор).

Подробности про backoffice и установку Chromium — в корневом README, раздел «Отработки».

Расписание, записи и преподаватели хранятся в SQLite. Страница не использует локальное хранилище браузера для общих данных.

## Боты

Подписка на Telegram или MAX необязательна и не влияет на оформление записи. Ссылки можно задать через `BOTHELP_TELEGRAM_LINK` и `BOTHELP_MAX_LINK`; если их не заполнить, используются прямые ссылки Telegram и MAX.

Токены Bot API, ключи amoCRM и пароли указываются только в `.env` или переменных окружения хостинга. Не добавляйте `.env` и файлы SQLite в Git.

## Docker

Из корня репозитория:

```bash
docker compose up --build -d
```

`docker-compose.yml` использует постоянный Docker-том для базы. Перед запуском укажите `SITE_DOMAIN`, `CURATOR_PASSWORD` и `TEACHER_PASSWORD` в `bot/.env`.
