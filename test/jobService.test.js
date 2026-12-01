'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isWithinMaxAge, matchesJobFilters } = require('../src/jobService');
const { parseApInfoBoxes } = require('../src/jobSources');
const { toIsoDate, decodeEntities } = require('../src/sources/sharedFeeds');
const { displayCompanyName } = require('../src/sources/atsBoards');

test('sharedFeeds e atsBoards: toIsoDate normaliza segundos, decodeEntities evita dupla decodificacao e displayCompanyName formata orgs', () => {
  assert.equal(toIsoDate(1700000000), '2023-11-14T22:13:20.000Z');
  assert.equal(toIsoDate('1700000000'), '2023-11-14T22:13:20.000Z');
  assert.equal(decodeEntities('&amp;lt;script&amp;gt; &quot;ok&quot;'), '&lt;script&gt; "ok"');
  assert.equal(displayCompanyName('gitlab'), 'GitLab');
  assert.equal(displayCompanyName('mercadolibre'), 'Mercado Livre');
  assert.equal(displayCompanyName('olxbrasil'), 'OLX Brasil');
  assert.equal(displayCompanyName('ubiminds'), 'Ubiminds');
});

test('isWithinMaxAge e matchesJobFilters respeitam allowUnknownDate=false', () => {
  const undatedJob = {
    title: 'Desenvolvedor Node.js Junior',
    company: 'Acme',
    levels: ['junior'],
    workMode: 'remoto',
    location: 'Remoto',
    publishedAt: null,
    createdAt: null
  };

  assert.equal(isWithinMaxAge(undatedJob, 7, { allowUnknownDate: false }), false);
  assert.equal(isWithinMaxAge(undatedJob, 7, { allowUnknownDate: true }), true);
  assert.equal(
    matchesJobFilters(undatedJob, { levels: ['junior'], maxAgeDays: 7, allowUnknownDate: false }),
    false
  );
});

test('parseApInfoBoxes nao gera URL relativa quando PUBLIC_BASE_URL esta vazio', () => {
  const prevPub = process.env.PUBLIC_BASE_URL;
  const prevRender = process.env.RENDER_EXTERNAL_URL;
  delete process.env.PUBLIC_BASE_URL;
  delete process.env.RENDER_EXTERNAL_URL;

  try {
    const html = `
      <div class="box-vagas">
        <div class="cargo">Desenvolvedor Node.js Junior</div>
        <div class="info-data">SP - Sao Paulo 29/11/26</div>
        <div class="texto">Empresa ...: Acme Tech<br>Vaga para dev Node.js e TypeScript remoto<br>Codigo ...: 123456</div>
      </div>
    `;
    const jobs = parseApInfoBoxes(html);
    assert.equal(jobs.length, 1);
    assert.match(jobs[0].url, /^https?:\/\//);
    assert.match(jobs[0].applyUrl, /^https?:\/\//);
  } finally {
    if (prevPub !== undefined) process.env.PUBLIC_BASE_URL = prevPub;
    if (prevRender !== undefined) process.env.RENDER_EXTERNAL_URL = prevRender;
  }
});
