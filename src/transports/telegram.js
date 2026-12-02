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
  let activeTasks = 0;
  const maxConcurrentTasks = 4;
  const maxPendingPerChat = 3;
  const chatQueues = new Map();

  function enqueueCommandTask(chatKey, taskFn) {
    let q = chatQueues.get(chatKey);
    if (!q) {
      q = { items: [], running: false };
      chatQueues.set(chatKey, q);
    }
    if (q.items.length >= maxPendingPerChat) {
      return false;
    }
    q.items.push(taskFn);
    const pump = () => {
      if (!running || q.running || q.items.length === 0) {
        if (!q.running && q.items.length === 0) chatQueues.delete(chatKey);
        return;
      }
      if (activeTasks >= maxConcurrentTasks) {
        setTimeout(pump, 100);
        return;
      }
      const next = q.items.shift();
      q.running = true;
      activeTasks += 1;
      Promise.resolve()
        .then(next)
        .catch((err) => {
          logger.error('[Telegram] Erro ao processar comando:', err?.message || err);
        })
        .finally(() => {
          q.running = false;
          activeTasks = Math.max(0, activeTasks - 1);
          if (q.items.length > 0 && running) {
            pump();
          } else if (q.items.length === 0) {
            chatQueues.delete(chatKey);
          }
        });
    };
    pump();
    return true;
  }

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
          if (res.status === 429) {
            const retrySec = Math.max(1, Number(res.data?.parameters?.retry_after) || 5);
            logger.warn?.(`[Telegram] Rate limit 429 no polling. Aguardando ${retrySec}s...`);
            await new Promise((r) => setTimeout(r, retrySec * 1000));
            continue;
          }
          if (res.status === 401 || res.status === 409) {
            connected = false;
            logger.error(
              `[Telegram] Erro critico HTTP ${res.status} (${res.data?.description || 'verificar token/instancia duplicada'}).`
            );
            await new Promise((r) => setTimeout(r, 15000));
            continue;
          }
          connected = false;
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
            enqueueCommandTask(destinationId, () =>
              onCommand({
                transport: 'telegram',
                rawText: normalizedText,
                from: destinationId,
                senderId: userId ? `tg:${userId}` : destinationId,
                isGroup,
                messageId: String(msg.message_id),
                sendReply: async (replyText) => sendMessage(destinationId, replyText)
              })
            );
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
