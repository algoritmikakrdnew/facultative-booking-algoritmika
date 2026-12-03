import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const API_BASE = (process.env.AMO_CHAT_API_BASE || 'https://amojo.amocrm.ru').replace(/\/$/, '');

function envPrefix(platform) {
  if (platform === 'telegram') return 'AMO_TELEGRAM';
  if (platform === 'max') return 'AMO_MAX';
  throw new Error('Unsupported amoCRM platform');
}

export function channelSettings(platform) {
  const prefix = envPrefix(platform);
  return {
    platform,
    channelId: process.env[`${prefix}_CHANNEL_ID`],
    channelSecret: process.env[`${prefix}_CHANNEL_SECRET`],
    accountId: process.env[`${prefix}_ACCOUNT_ID`],
    scopeId: process.env[`${prefix}_SCOPE_ID`],
    title: platform === 'telegram' ? 'Алгоритмика Telegram' : 'Алгоритмика MAX',
  };
}

export function isValidWebhookSignature(rawBody, signature, secret) {
  if (!signature || !secret) return false;
  const expected = createHmac('sha1', secret).update(rawBody.trim()).digest();
  let received;
  try { received = Buffer.from(signature, 'hex'); } catch { return false; }
  return expected.length === received.length && timingSafeEqual(expected, received);
}

async function signedRequest({ method, path, body, secret }) {
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  const contentType = 'application/json';
  const date = new Date().toUTCString().replace(' GMT', ' +0000');
  const checksum = createHash('md5').update(bodyText).digest('hex');
  const signatureInput = [method.toUpperCase(), checksum, contentType, date, path].join('\n');
  const signature = createHmac('sha1', secret).update(signatureInput).digest('hex');
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Date: date,
      'Content-Type': contentType,
      'Content-MD5': checksum,
      'X-Signature': signature,
    },
    body: method === 'GET' || method === 'DELETE' ? undefined : bodyText,
  });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!response.ok) throw new Error(`amoCRM Chat API returned HTTP ${response.status}`);
  return data;
}

export async function connectChannel(platform, accountId, db) {
  const config = channelSettings(platform);
  if (!config.channelId || !config.channelSecret) throw new Error(`${platform} amoCRM channel credentials are missing`);
  const resolvedAccountId = accountId || config.accountId;
  if (!resolvedAccountId) throw new Error('amoCRM Chat API account ID is missing');
  const path = `/v2/origin/custom/${encodeURIComponent(config.channelId)}/connect`;
  const response = await signedRequest({
    method: 'POST', path, secret: config.channelSecret,
    body: { account_id: resolvedAccountId, title: config.title, hook_api_version: 'v2', is_time_window_disabled: true },
  });
  if (!response.scope_id) throw new Error('amoCRM did not return a scope_id');
  db.prepare(`INSERT INTO amo_channels (platform, channel_id, account_id, scope_id, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(platform) DO UPDATE SET
    channel_id=excluded.channel_id, account_id=excluded.account_id, scope_id=excluded.scope_id, updated_at=excluded.updated_at`)
    .run(platform, config.channelId, resolvedAccountId, response.scope_id, new Date().toISOString());
  return response;
}

export function getChannelByScope(scopeId, db) {
  const row = db.prepare('SELECT * FROM amo_channels WHERE scope_id = ?').get(scopeId);
  return row ? { ...row, ...channelSettings(row.platform) } : null;
}

export async function forwardIncomingMessage({ platform, externalUserId, displayName, text, sourceMessageId }, db) {
  const row = db.prepare('SELECT * FROM amo_channels WHERE platform = ?').get(platform);
  const config = channelSettings(platform);
  const scopeId = row?.scope_id || config.scopeId;
  if (!scopeId || !config.channelSecret || !text) return false;
  const now = Date.now();
  const conversationId = `${platform}:${externalUserId}`;
  const messageId = `${platform}:${sourceMessageId || `${now}-${Math.random().toString(36).slice(2, 8)}`}`;
  const path = `/v2/origin/custom/${encodeURIComponent(scopeId)}`;
  const payload = {
    timestamp: Math.floor(now / 1000),
    msec_timestamp: now,
    conversation_id: conversationId,
    silent: false,
    sender: { id: String(externalUserId), name: displayName || `${platform} user` },
    message: { id: messageId, type: 'text', text },
  };
  await signedRequest({ method: 'POST', path, secret: config.channelSecret, body: { event_type: 'new_message', payload } });
  return true;
}

export async function sendManagerMessageToChannel({ scopeId, rawBody, signature, db, sendMessage }) {
  const channel = getChannelByScope(scopeId, db);
  if (!channel || !isValidWebhookSignature(rawBody, signature, channel.channelSecret)) return { accepted: false, status: 403 };
  let hook;
  try { hook = JSON.parse(rawBody); } catch { return { accepted: false, status: 400 }; }
  const envelope = hook.message || {};
  const conversationId = envelope.conversation?.client_id;
  const senderId = envelope.sender?.id;
  const recipientId = envelope.receiver?.client_id;
  const message = envelope.message || {};
  const text = message.text;
  if (!conversationId || !text || message.type !== 'text') {
    console.warn('amoCRM chat webhook received an unsupported or unmapped message');
    return { accepted: true, status: 200, delivered: false };
  }
  const separator = conversationId.indexOf(':');
  if (separator < 1) return { accepted: true, status: 200, delivered: false };
  const platform = conversationId.slice(0, separator);
  const externalUserId = conversationId.slice(separator + 1);
  if (platform !== channel.platform) return { accepted: true, status: 200, delivered: false };
  const subscriber = db.prepare('SELECT * FROM subscribers WHERE platform = ? AND external_user_id = ?').get(platform, externalUserId);
  if (!subscriber) return { accepted: true, status: 200, delivered: false };
  const sourceMessageId = message.id ? String(message.id) : null;
  if (sourceMessageId && db.prepare(`SELECT 1 FROM inbox_messages WHERE platform=? AND external_user_id=? AND direction='outgoing' AND source_message_id=?`).get(platform, externalUserId, sourceMessageId)) {
    return { accepted: true, status: 200, delivered: true, senderId, recipientId };
  }
  await sendMessage(platform, subscriber.chat_id, text, externalUserId);
  db.prepare(`INSERT INTO inbox_messages(id, platform, external_user_id, direction, text, source_message_id, created_at)
    VALUES (?, ?, ?, 'outgoing', ?, ?, ?)`).run(randomUUID(), platform, externalUserId, String(text), sourceMessageId, new Date().toISOString());
  return { accepted: true, status: 200, delivered: true, senderId, recipientId };
}
