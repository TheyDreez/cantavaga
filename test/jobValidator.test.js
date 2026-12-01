'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createValidator } = require('../src/jobValidator');

const url = 'https://example.com/jobs/7';
const gupy = 'https://empresa.gupy.io/jobs/12345';
const now = () => Date.parse('2026-11-25T12:00:00Z');

const fixture = (statusCode, body = '', finalUrl) =>
  createValidator({
    now,
    requestText: async (request) => ({ statusCode, body, finalUrl: finalUrl || request })
  });

const gupyBody = (job) => `<script id="__NEXT_DATA__">${JSON.stringify({ props: { pageProps: { job } } })}</script>`;
const jsonld = (value) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

for (const code of [404, 410]) {
  test(`${code} do detalhe encerra`, async () => {
    const result = await fixture(code).validateUrl(url);
    assert.equal(result.status, 'closed');
    assert.equal(result.valid, false);
  });
}

for (const code of [403, 429, 500]) {
  test(`${code} temporario fica inconclusivo sem encerrar`, async () => {
    const result = await fixture(code).validateUrl(url);
    assert.equal(result.status, 'inconclusive');
    assert.equal(result.uncertain, true);
    assert.equal(result.valid, true);
  });
}

test('200 sem marcadores de encerramento permanece open para nao bloquear fontes limpas', async () => {
  const result = await fixture(200, '<html><body><h1>Senior Python Engineer</h1></body></html>').validateUrl(url);
  assert.equal(result.status, 'open');
  assert.equal(result.valid, true);
});

test('timeout de rede nao encerra', async () => {
  const validator = createValidator({
    requestText: async () => {
      throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    }
  });
  assert.equal((await validator.validateUrl(url)).status, 'inconclusive');
});

test('Gupy publicado prevalece sobre texto generico e fechado estruturado encerra', async () => {
  assert.equal((await fixture(200, gupyBody({ status: 'published' }) + 'vaga encerrada').validateUrl(gupy)).status, 'open');
  assert.equal((await fixture(200, gupyBody({ status: 'closed' })).validateUrl(gupy)).status, 'closed');
});

test('Gupy login, pagina sem vaga e HTML truncado sao inconclusivos', async () => {
  const cases = [
    fixture(200, '', 'https://empresa.gupy.io/candidates/signin'),
    fixture(200, gupyBody(null)),
    fixture(200, '<script id="__NEXT_DATA__">{')
  ];
  for (const item of cases) {
    assert.equal((await item.validateUrl(gupy)).status, 'inconclusive');
  }
});

test('validThrough passado encerra; data futura e pagina com varios anuncios permanecem abertas', async () => {
  const past = { '@type': 'JobPosting', validThrough: '2026-11-24T12:00:00Z' };
  const future = { ...past, validThrough: '2026-11-26T12:00:00Z' };
  assert.equal((await fixture(200, jsonld(past)).validateUrl(url)).reason, 'valid_through_expired');
  assert.equal((await fixture(200, jsonld(future)).validateUrl(url)).status, 'open');
  assert.equal((await fixture(200, jsonld({ '@graph': [past, future] })).validateUrl(url)).status, 'open');
});

test('contato por email em canal permanece elegivel sem consultar permalink HTTP', async () => {
  const validator = createValidator({
    requestText: async () => assert.fail('nao deve consultar o permalink')
  });
  const result = await validator.validateJobs([{ url: 'https://t.me/canal/1', applyEmail: 'vagas@example.com' }]);
  assert.equal(result.validJobs[0].validation.status, 'open');
  assert.equal(result.stats.open, 1);
});

test('rota ponte do APInfo valida box-vagas aberto e encerra codigo inexistente', async () => {
  const openVal = fixture(200, '<div class="box-vagas linha pd">Codigo: 85600</div>');
  const wrongCodeVal = fixture(200, '<div class="box-vagas linha pd">Codigo: 12345 (ref 85600)</div>');
  const closedVal = fixture(200, '<html><body>Nenhuma vaga encontrada</body></html>');
  assert.equal((await openVal.validateUrl('https://example.com/vaga/apinfo/85600')).status, 'open');
  assert.equal((await wrongCodeVal.validateUrl('https://example.com/vaga/apinfo/85600')).status, 'closed');
  assert.equal((await closedVal.validateUrl('https://example.com/vaga/apinfo/99999999')).status, 'closed');
});
