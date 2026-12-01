'use strict';

const axios = require('axios');

function parseTgDestination(destinationId) {
  const m = String(destinationId || '').match(/^tg:(-?\d+)$/);
  return m ? m[1] : null;
}

function normalizeTelegramCommandText(text) {
  return String(text || '')
    .trim()
    .replace(/^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?/i, '!$1');
}

function formatTelegramText(text) {
  return String(text || '').slice(0, 4096);
}

function createTelegramTransport({ token, onCommand, logger = console }) {
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN nao configurado');
  }

  const apiBase = `https://api.telegram.org/bot${token}`;
  let running = false;
  let connected = false;
  let offset = 0;
  let pollAbort = null;

  async function apiCall(method, payload = {}, timeoutMs = 15000) {
    const res = await axios.post(`${apiBase}/${method}`, payload, {
      timeout: timeoutMs,
      validateStatus: () => true
    });
    if (res.status !== 200 || !res.data?.ok) {
      throw new Error(`telegram_${method}_error:${res.data?.description || res.status}`);
    }
    return res.data.result;
  }

  async function sendMessage(destinationId, text) {
    const chatId = parseTgDestination(destinationId);
    if (!chatId) return null;
    const res = await apiCall('sendMessage', {
      chat_id: chatId,
      text: formatTelegramText(text),
      disable_web_page_preview: true
    });
    return res?.message_id ? `tg:${chatId}:${res.message_id}` : null;
  }

  async function pollLoop() {
    while (running) {
      try {
        pollAbort = new AbortController();
        const res = await axios.get(`${apiBase}/getUpdates`, {
          params: { offset, timeout: 25, allowed_updates: JSON.stringify(['message']) },
          timeout: 35000,
          signal: pollAbort.signal,
          validateStatus: () => true
        });

        if (res.status !== 200 || !res.data?.ok) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }

        connected = true;
        const updates = Array.isArray(res.data.result) ? res.data.result : [];
        for (const upd of updates) {
          offset = Math.max(offset, Number(upd.update_id) + 1);
          const msg = upd.message;
          if (!msg || !msg.text) continue;

          const chatId = msg.chat?.id;
          const userId = msg.from?.id;
          const isGroup = msg.chat?.type === 'group' || msg.chat?.type === 'supergroup';
          if (!chatId) continue;

          const normalizedText = normalizeTelegramCommandText(msg.text);
          const destinationId = `tg:${chatId}`;

          if (typeof onCommand === 'function') {
            await onCommand({
              transport: 'telegram',
              rawText: normalizedText,
              from: destinationId,
              senderId: userId ? `tg:${userId}` : destinationId,
              isGroup,
              messageId: String(msg.message_id),
              sendReply: async (replyText) => sendMessage(destinationId, replyText)
            });
          }
        }
      } catch (err) {
        if (!running) break;
        connected = false;
        logger.error('[Telegram] Erro no polling:', err.message);
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  }

  return {
    name: 'telegram',
    isConnected: () => connected,
    supportsDestination: (dest) => Boolean(parseTgDestination(dest)),
    sendMessage,
    async start() {
      if (running) return;
      const me = await apiCall('getMe');
      logger.log(`[Telegram] Bot conectado como @${me.username}`);
      running = true;
      connected = true;
      void pollLoop();
    },
    async stop() {
      running = false;
      connected = false;
      if (pollAbort) {
        try {
          pollAbort.abort();
        } catch {
          // ignore
        }
      }
    }
  };
}

module.exports = {
  createTelegramTransport,
  parseTgDestination,
  normalizeTelegramCommandText,
  formatTelegramText
};
