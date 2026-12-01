'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  escapeHtml,
  timingSafeStringEqual,
  createIpRateLimiter,
  createConcurrencyLimiter
} = require('../src/httpGuard');

test('escapeHtml e timingSafeStringEqual', () => {
  assert.equal(escapeHtml('<script>"a"&\'b\'</script>'), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');
  assert.equal(timingSafeStringEqual('segredo123', 'segredo123'), true);
  assert.equal(timingSafeStringEqual('segredo123', 'segredo124'), false);
  assert.equal(timingSafeStringEqual('', ''), false);
});

test('createIpRateLimiter respeita limite e reseta apos janela', () => {
  const allow = createIpRateLimiter({ windowMs: 1000, maxRequests: 2 });
  assert.equal(allow('1.2.3.4', 100).allowed, true);
  assert.equal(allow('1.2.3.4', 200).allowed, true);
  assert.equal(allow('1.2.3.4', 300).allowed, false);
  assert.equal(allow('1.2.3.4', 1200).allowed, true);
});

test('createConcurrencyLimiter limita concorrencia e release e idempotente', () => {
  const acquire = createConcurrencyLimiter(1);
  const r1 = acquire();
  assert.ok(r1);
  assert.equal(acquire(), null);
  r1();
  r1();
  const r2 = acquire();
  assert.ok(r2);
  r2();
});

test('startHttpServer: 404 para rota desconhecida, /health sem lastError bruto e /qr desligado por padrao', async () => {
  const prevQr = process.env.WA_QR_WEB_ENABLED;
  delete process.env.WA_QR_WEB_ENABLED;

  const { startHttpServer } = require('../index');
  const server = startHttpServer(0);

  await new Promise((resolve) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
  });

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal('lastError' in healthJson, false);
    assert.equal(typeof healthJson.hasError, 'boolean');
    assert.equal(typeof healthJson.uptimeSec, 'number');

    const notFoundRes = await fetch(`${base}/rota-que-nao-existe`);
    assert.equal(notFoundRes.status, 404);

    const qrRes = await fetch(`${base}/qr`);
    assert.equal(qrRes.status, 404);

    const directRes = await fetch(`${base}/api/direct`);
    assert.equal(directRes.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevQr !== undefined) process.env.WA_QR_WEB_ENABLED = prevQr;
  }
});
