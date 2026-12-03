'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isPrivateOrReservedIp,
  resolvePublicHttpTarget,
  createPinnedAgents
} = require('../src/jobValidator');
const { extractDirectEmailAndSubject } = require('../src/directChannelParser');

test('SSRF: bloqueia IPv4-mapped IPv6 em hex, NAT64, 6to4 e documentacao; libera IPv6 publico', () => {
  assert.equal(isPrivateOrReservedIp('::ffff:7f00:1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:a9fe:a9fe'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:0a00:0001'), true);
  assert.equal(isPrivateOrReservedIp('64:ff9b::127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('2001:db8::1'), true);
  assert.equal(isPrivateOrReservedIp('2002:7f00:0001::1'), true);
  assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateOrReservedIp('::ffff:0808:0808'), false);
});

test('SSRF: resolvePublicHttpTarget rejeita credenciais na URL e portas fora de 80/443', async () => {
  const fakeLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(
    () => resolvePublicHttpTarget('https://user:pass@example.com/vaga', fakeLookup),
    (err) => err.code === 'ERR_SSRF_BLOCKED'
  );
  await assert.rejects(
    () => resolvePublicHttpTarget('https://example.com:8443/vaga', fakeLookup),
    (err) => err.code === 'ERR_SSRF_BLOCKED'
  );
  const ok = await resolvePublicHttpTarget('https://example.com/vaga', fakeLookup);
  assert.equal(ok.hostname, 'example.com');
  assert.deepEqual(ok.addresses, [{ address: '93.184.216.34', family: 4 }]);
});

test('SSRF: createPinnedAgents retorna apenas IPs validados e bloqueia hostname divergente', async () => {
  const { httpsAgent } = createPinnedAgents('example.com', [{ address: '93.184.216.34', family: 4 }]);
  try {
    const resolved = await new Promise((resolve, reject) => {
      httpsAgent.options.lookup('example.com', {}, (err, addr, fam) => {
        if (err) reject(err);
        else resolve({ addr, fam });
      });
    });
    assert.deepEqual(resolved, { addr: '93.184.216.34', fam: 4 });

    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          httpsAgent.options.lookup('evil.internal', {}, (err, addr) => {
            if (err) reject(err);
            else resolve(addr);
          });
        }),
      (err) => err.code === 'ERR_SSRF_BLOCKED'
    );
  } finally {
    httpsAgent.destroy();
  }
});

test('directChannelParser: ignora e-mail generico de rodape e aceita contexto explicito de candidatura', () => {
  const footerOnly = extractDirectEmailAndSubject(
    'Vaga Dev Node.js Senior 100% remoto. Conheca nossa empresa! Duvidas gerais: comercial@empresa.com.br'
  );
  assert.equal(footerOnly.applyEmail, null);

  const explicitGmail = extractDirectEmailAndSubject(
    'Vaga Dev Node.js Pleno. Envie seu CV para recrutadora.tech@gmail.com com o assunto: Dev Node Pleno'
  );
  assert.equal(explicitGmail.applyEmail, 'recrutadora.tech@gmail.com');
  assert.equal(explicitGmail.applySubject, 'Dev Node Pleno');

  const explicitMailto = extractDirectEmailAndSubject(
    'Candidatura direta: mailto:vagas@startup.io?subject=Backend%20Node'
  );
  assert.equal(explicitMailto.applyEmail, 'vagas@startup.io');
  assert.equal(explicitMailto.applySubject, 'Backend Node');
});

test('HTTP endpoints: /livez, /readyz e /api/channels anonimo sem API_KEY', async () => {
  const prevKey = process.env.API_KEY;
  const prevQr = process.env.QR_TOKEN;
  delete process.env.API_KEY;
  delete process.env.QR_TOKEN;

  const { startHttpServer } = require('../index');
  const server = startHttpServer(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const liveRes = await fetch(`${base}/livez`);
    assert.equal(liveRes.status, 200);
    const liveJson = await liveRes.json();
    assert.equal(liveJson.alive, true);

    const readyRes = await fetch(`${base}/readyz`);
    assert.equal(readyRes.status, 200);
    const readyJson = await readyRes.json();
    assert.equal(readyJson.ready, true);

    const chRes = await fetch(`${base}/api/channels`);
    assert.equal(chRes.status, 200);
    const chJson = await chRes.json();
    assert.equal(chJson.ok, true);
    assert.equal(chJson.channels, undefined);
    assert.equal(typeof chJson.channelsCount, 'number');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevKey !== undefined) process.env.API_KEY = prevKey;
    if (prevQr !== undefined) process.env.QR_TOKEN = prevQr;
  }
});

test('WhatsApp & Telegram command reception fixes (nested wrappers, append, /start, operator group)', () => {
  const { extractIncomingCommandText, isRecentFromMeAppend } = require('../index');
  const { parseCommand } = require('../src/commandTree');
  const { createTrafficGuard } = require('../src/trafficGuard');

  const nestedMsg = {
    message: {
      deviceSentMessage: {
        destinationJid: '5515988293609@s.whatsapp.net',
        message: {
          ephemeralMessage: {
            message: {
              extendedTextMessage: { text: '!vagas remoto' }
            }
          }
        }
      }
    }
  };
  assert.equal(extractIncomingCommandText(nestedMsg), '!vagas remoto');

  const nowMs = 1700000000000;
  assert.equal(
    isRecentFromMeAppend({ key: { fromMe: true }, messageTimestamp: Math.floor(nowMs / 1000) - 5 }, 'append', nowMs),
    true
  );
  assert.equal(
    isRecentFromMeAppend({ key: { fromMe: true }, messageTimestamp: Math.floor(nowMs / 1000) - 180 }, 'append', nowMs),
    false
  );
  assert.equal(
    isRecentFromMeAppend({ key: { fromMe: false }, messageTimestamp: Math.floor(nowMs / 1000) - 5 }, 'append', nowMs),
    false
  );

  assert.deepEqual(parseCommand('!start'), { scope: 'public', action: 'help' });
  assert.deepEqual(parseCommand('!help'), { scope: 'public', action: 'help' });

  const guard = createTrafficGuard({}, Date.now, { getApprovedGroups: () => ['111@g.us'] });
  assert.equal(guard.allow({ id: 'm1', remoteJid: '999@g.us', fromMe: true }, 'public'), true);
  assert.equal(guard.allow({ id: 'm2', remoteJid: '999@g.us', fromMe: false }, 'public'), false);
});
