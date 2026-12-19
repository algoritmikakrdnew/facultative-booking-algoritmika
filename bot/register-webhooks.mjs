const siteDomain = process.env.SITE_DOMAIN;
const telegramTransport = (process.env.TELEGRAM_TRANSPORT || 'webhook').toLowerCase();
const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
const telegramSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
const maxToken = process.env.MAX_BOT_TOKEN;
const maxSecret = process.env.MAX_WEBHOOK_PATH_TOKEN;

if (!['webhook', 'polling'].includes(telegramTransport)) {
  throw new Error('TELEGRAM_TRANSPORT must be webhook or polling.');
}
if (!siteDomain || !maxToken || !maxSecret || (telegramTransport === 'webhook' && (!telegramToken || !telegramSecret))) {
  throw new Error('Set SITE_DOMAIN, MAX_BOT_TOKEN and MAX_WEBHOOK_PATH_TOKEN; webhook mode also requires the Telegram token and secret.');
}
if (telegramTransport === 'webhook' && !/^[A-Za-z0-9_-]{1,256}$/.test(telegramSecret)) throw new Error('TELEGRAM_WEBHOOK_SECRET has unsupported characters or length.');
if (!/^[A-Za-z0-9_-]{5,256}$/.test(maxSecret)) throw new Error('MAX_WEBHOOK_PATH_TOKEN has unsupported characters or length.');

const baseUrl = new URL(siteDomain.includes('://') ? siteDomain : `https://${siteDomain}`);
if (baseUrl.protocol !== 'https:') throw new Error('SITE_DOMAIN must use HTTPS.');
baseUrl.pathname = '';
baseUrl.search = '';
baseUrl.hash = '';

async function request(url, options) {
  const response = await fetch(url, options);
  let result = {};
  try { result = await response.json(); } catch {}
  if (!response.ok) throw new Error(`Webhook registration failed (HTTP ${response.status}).`);
  return result;
}

if (telegramTransport === 'webhook') {
  const telegramUrl = new URL('/webhooks/telegram', baseUrl);
  const telegramResult = await request(`https://api.telegram.org/bot${telegramToken}/setWebhook`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: telegramUrl.href,
      secret_token: telegramSecret,
      allowed_updates: ['message', 'edited_message', 'callback_query'],
      drop_pending_updates: false,
    }),
  });
  if (!telegramResult.ok) throw new Error(`Telegram rejected webhook registration: ${telegramResult.description || 'unknown error'}`);
}

const maxUrl = new URL(`/webhooks/max/${maxSecret}`, baseUrl);
const maxResult = await request('https://platform-api2.max.ru/subscriptions', {
  method: 'POST', headers: { Authorization: maxToken, 'content-type': 'application/json' },
  body: JSON.stringify({ url: maxUrl.href, update_types: ['message_created', 'message_callback', 'bot_started'], secret: maxSecret }),
});
if (maxResult.success !== true) throw new Error(`MAX rejected webhook registration: ${maxResult.message || maxResult.code || 'unknown error'}`);

console.log(`MAX webhook updated with button callbacks; Telegram ${telegramTransport} configuration preserved.`);
