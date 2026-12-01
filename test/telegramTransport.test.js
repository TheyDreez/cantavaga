'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseTgDestination,
  normalizeTelegramCommandText,
  createTelegramTransport
} = require('../src/transports/telegram');
const {
  parseEnabledTransports,
  createTransportRegistry
} = require('../src/transports/registry');

test('parseTgDestination e normalizeTelegramCommandText', () => {
  assert.equal(parseTgDestination('tg:-1001234567890'), '-1001234567890');
  assert.equal(parseTgDestination('tg:987654321'), '987654321');
  assert.equal(parseTgDestination('120363412688589003@g.us'), null);
  assert.equal(parseTgDestination('tg:abc'), null);

  assert.equal(normalizeTelegramCommandText('/vagas python'), '!vagas python');
  assert.equal(normalizeTelegramCommandText('/vagas@VaguinhasBot python'), '!vagas python');
  assert.equal(normalizeTelegramCommandText('!gringa react'), '!gringa react');
});

test('parseEnabledTransports suporta TRANSPORTS e mantem compatibilidade com SKIP_WHATSAPP', () => {
  assert.deepEqual([...parseEnabledTransports({ TRANSPORTS: 'telegram' })], ['telegram']);
  assert.deepEqual([...parseEnabledTransports({ TRANSPORTS: 'telegram, whatsapp' })], ['telegram', 'whatsapp']);
  assert.deepEqual([...parseEnabledTransports({ TRANSPORTS: 'api' })], ['api']);
  assert.deepEqual([...parseEnabledTransports({ SKIP_WHATSAPP: '1' })], ['api']);
  assert.deepEqual([...parseEnabledTransports({})], ['whatsapp']);
});

test('createTransportRegistry roteia destinos por adapter', async () => {
  const reg = createTransportRegistry();
  const sent = [];
  reg.register({
    name: 'telegram',
    isConnected: () => true,
    supportsDestination: (d) => Boolean(parseTgDestination(d)),
    sendMessage: async (d, text) => {
      sent.push({ d, text });
      return 'tg:1:99';
    },
    stop: async () => {}
  });

  const receipt = await reg.sendMessage('tg:12345', 'Vaga nova');
  assert.equal(receipt, 'tg:1:99');
  assert.equal(sent.length, 1);
  assert.equal(reg.resolve('120363@g.us'), null);
});

test('createTelegramTransport exige TELEGRAM_BOT_TOKEN', () => {
  assert.throws(() => createTelegramTransport({ token: '' }), /TELEGRAM_BOT_TOKEN/);
});
