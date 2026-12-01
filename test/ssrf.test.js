'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isPrivateOrReservedIp,
  assertPublicHttpUrl,
  createValidator
} = require('../src/jobValidator');

test('isPrivateOrReservedIp bloqueia IPs privados/reservados e libera IP publico', () => {
  const blocked = [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.1',
    '172.16.0.5',
    '192.168.1.1',
    '100.64.0.1',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254'
  ];
  for (const ip of blocked) {
    assert.equal(isPrivateOrReservedIp(ip), true, `esperava bloquear ${ip}`);
  }
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
});

test('assertPublicHttpUrl bloqueia hostnames internos e DNS apontando para IP privado', async () => {
  const blockedUrls = [
    'http://127.0.0.1:3000/qr',
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:3000/health',
    'http://foo.internal/secret',
    'http://service.local/api',
    'file:///etc/passwd'
  ];
  for (const u of blockedUrls) {
    await assert.rejects(() => assertPublicHttpUrl(u), { code: 'ERR_SSRF_BLOCKED' });
  }

  await assert.rejects(
    () => assertPublicHttpUrl('https://evil.example.com/vaga', async () => [{ address: '10.0.0.8', family: 4 }]),
    { code: 'ERR_SSRF_BLOCKED' }
  );

  const ok = await assertPublicHttpUrl('https://example.com/vaga', async () => [
    { address: '93.184.216.34', family: 4 }
  ]);
  assert.equal(ok, 'https://example.com/vaga');
});

test('validateUrl bloqueia SSRF sem fail-open', async () => {
  const validator = createValidator();
  const res = await validator.validateUrl('http://169.254.169.254/latest/meta-data/');
  assert.equal(res.valid, false);
  assert.equal(res.status, 'invalid_url');
  assert.equal(res.reason, 'ssrf_blocked');
  assert.equal(res.detector, 'ssrf_guard');
});
