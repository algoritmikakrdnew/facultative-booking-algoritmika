// Remind a registered parent 24 hours and 2 hours before the booked local start time.
export const REMINDER_OFFSETS = [24 * 60, 2 * 60];

export const STATIONS = [
  { code: 'krasnodar-kkb', name: 'ККБ — Краснодар, ул. Байбакова 2/1', timezone: 'Europe/Moscow' },
  { code: 'krasnodar-enka', name: 'Энка — Краснодар, ул. Покрышкина 25/а, корпус 2', timezone: 'Europe/Moscow' },
  { code: 'krasnodar-chmr', name: 'ЧМР — Краснодар, ул. Кубанская 55, офис 13', timezone: 'Europe/Moscow' },
  { code: 'krasnodar-ymr', name: 'ЮМР — Краснодар, проспект Чекистов, 26/4', timezone: 'Europe/Moscow' },
  { code: 'spb-slavy', name: 'Санкт-Петербург — проспект Славы, 52к1', timezone: 'Europe/Moscow' },
  { code: 'nefteyugansk-12', name: 'Нефтеюганск — мкр. 12, д. 63, каб. 311', timezone: 'Asia/Yekaterinburg' },
  { code: 'online', name: 'Онлайн', timezone: 'Europe/Moscow' },
];

export const INTRO = 'Здравствуйте! Я бот Алгоритмики. Буду присылать напоминания о проведении факультативов и новости по курсам. Чтобы начать, напишите ФИО ребёнка.';
