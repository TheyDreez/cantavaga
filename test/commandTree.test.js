'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseCommand } = require('../src/commandTree');
const { eligibleInternational, personalCommand, matchesTerms, rememberCard } = require('../src/commandStore');
const { extractDirectEmailAndSubject } = require('../src/directChannelParser');
const { scoreGringaJob } = require('../src/gringaEngine');

test('caminhos novos e aliases compartilham o dispatcher', () => {
  assert.deepEqual(parseCommand('!vagas'), { scope: 'public', action: 'search', mode: 'local', args: '' });
  assert.deepEqual(parseCommand(' !VAGAS   buscar Python remoto '), {
    scope: 'public',
    action: 'search',
    mode: 'local',
    args: 'Python remoto'
  });
  assert.deepEqual(parseCommand('!vagagringa visto python'), {
    scope: 'public',
    action: 'search',
    mode: 'visa',
    args: 'python'
  });
  assert.equal(parseCommand('!vagas direto python').mode, 'direct');
  assert.equal(parseCommand('!vagas gringa on').scope, 'admin');
  assert.equal(parseCommand('!admin grupo pausar').scope, 'group-admin');
  assert.equal(parseCommand('!admin retomar').args, '!vagas retomar');
  assert.equal(parseCommand('!gringa portais').action, 'gringaPortals');
  assert.equal(parseCommand('mensagem comum'), null);
});

test('nao aceita local generico ou mencionar visto sem oferta', () => {
  assert.equal(eligibleInternational({ location: 'Brazil' }, 'gringa'), true);
  assert.equal(eligibleInternational({ location: 'Remote (Global)' }, 'gringa'), true);
  assert.equal(eligibleInternational({ location: 'Remote', eligibilityLabel: 'Brasil' }, 'gringa'), false);
  assert.equal(eligibleInternational({ location: 'Worldwide', description: 'US-only' }, 'gringa'), false);
  assert.equal(eligibleInternational({ description: 'We provide visa sponsorship' }, 'visa'), true);
  assert.equal(eligibleInternational({ description: 'Relocation available. No visa sponsorship.' }, 'visa'), false);
  assert.equal(matchesTerms('Dados, Python e Go', 'python go'), true);
});

test('comando pessoal no grupo nao grava e opt-out no privado grava mesmo com flag desligada', async () => {
  const calls = [];
  const texts = [];
  const db = {
    query: async (...args) => {
      calls.push(args);
      return { rows: [] };
    }
  };
  const cmd = parseCommand('!alertas desligar');
  await personalCommand(db, cmd, '1@g.us', async (t) => texts.push(t), false);
  assert.equal(calls.length, 0);
  await personalCommand(db, cmd, '1@lid', async (t) => texts.push(t), false);
  assert.match(calls[0][0], /enabled=false/);
  assert.deepEqual(calls[0][1], ['1@lid']);
});

test('fallback em memoria funciona sem PostgreSQL para !salvas e !reportar', async () => {
  const replies = [];
  const id = await rememberCard(null, 'job:python:1', 'Senior Python Developer | Empresa X');
  assert.match(id, /^[a-f0-9]{12}$/);
  await personalCommand(null, parseCommand(`!salvas guardar ${id}`), '99@s.whatsapp.net', async (t) => replies.push(t), false);
  assert.equal(replies.at(-1), 'Vaga salva.');
  await personalCommand(null, parseCommand('!salvas'), '99@s.whatsapp.net', async (t) => replies.push(t), false);
  assert.match(replies.at(-1), /Senior Python Developer/);
});

test('extracao de e-mail direto prioriza recrutamento explicito sobre rodape generico', () => {
  const text =
    'Vaga Backend Python! Envie seu CV para recrutamento.tech@gmail.com com o assunto "Backend Python". Rodape institucional: imprensa@portalgrande.com.br';
  const parsed = extractDirectEmailAndSubject(text);
  assert.equal(parsed.applyEmail, 'recrutamento.tech@gmail.com');
  assert.equal(parsed.applySubject, 'Backend Python');
});

test('scoreGringaJob nao bonifica vaga sem data e limita updated_at sem first_published', () => {
  const undated = scoreGringaJob({ ageHours: null, track: 'remote', title: 'Backend Dev', portalId: 'remotive' }, {});
  const fresh = scoreGringaJob({ ageHours: 6, track: 'remote', title: 'Backend Dev', portalId: 'remotive' }, {});
  const editedOnly = scoreGringaJob(
    { ageHours: 2, track: 'remote', title: 'Backend Dev', portalId: 'remotive' },
    { dateFromUpdatedOnly: true }
  );
  assert.ok(fresh.hotScore >= undated.hotScore + 25);
  assert.ok(editedOnly.hotScore <= undated.hotScore + 10);
});
