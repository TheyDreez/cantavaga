'use strict';

/**
 * Contrato padrao que todo canal de entrega (Telegram, WhatsApp, Discord) deve implementar.
 *
 * Destination IDs sao prefixados por transporte para evitar colisao na tabela vz_outbox:
 * - WhatsApp legado: mantem JID original (ex.: 120363...@g.us, 5511...@s.whatsapp.net)
 * - Telegram: "tg:<chatId>" (ex.: tg:-1001234567890 ou tg:987654321)
 * - Discord (futuro): "dc:<channelId>"
 */
function createNoopTransport(name = 'noop') {
  return {
    name,
    isConnected: () => false,
    start: async () => {},
    stop: async () => {},
    sendMessage: async () => null,
    supportsDestination: () => false
  };
}

module.exports = { createNoopTransport };
