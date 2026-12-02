'use strict';

const { createHash } = require('node:crypto');

const jobCode = (key) => createHash('sha256').update(String(key)).digest('hex').slice(0, 12);
const fold = (text) =>
  String(text || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

const MAX_MEMORY_SAVED_USERS = 300;
const MAX_MEMORY_SAVED_PER_USER = 50;
const MAX_MEMORY_REPORTS = 1000;

const memoryCards = new Map();
const memorySaved = new Map();
const memoryReports = new Set();

function matchesTerms(content, terms) {
  const tokens = fold(content).match(/[a-z0-9+#.]+/g) || [];
  return fold(terms)
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => tokens.includes(term));
}

function eligibleInternational(job, mode) {
  const facts = fold([job.location, job.locationLabel].filter(Boolean).join(' '));
  const evidence = fold(
    [job.description, job.descriptionPlain, job.descriptionSnippet, job.visaEvidence]
      .filter(Boolean)
      .join(' ')
  );

  if (mode === 'visa') {
    if (
      /\b(?:no|without) (?:visa |work visa )?sponsorship\b|sponsorship (?:is )?not|(?:cannot|do not|don't|unable to) sponsor/.test(
        evidence
      )
    ) {
      return false;
    }
    if (job.visaEligible === true) return true;
    return (
      /\b(?:we (?:offer|provide|sponsor|can sponsor)|(?:offer|provide|provides|offering|providing)) (?:work )?visa (?:sponsorship|support)\b|\bvisa sponsorship (?:is )?(?:available|provided|offered)\b|\bwe (?:can )?sponsor (?:work )?visas?\b|\brelocacao paga\b|\brelocacao\/visto\b/.test(
        `${facts} ${evidence}`
      ) ||
      job.portalId === 'relocateme' ||
      job.portalId === 'workinestonia'
    );
  }

  if (/\b(?:us|uk|usa|canada|europe|eu)[ -]only\b/.test(`${facts} ${evidence}`)) {
    return false;
  }
  if (job.geoEligible === true) {
    return true;
  }
  return /\b(?:brazil|brasil|latam|latin america|worldwide|anywhere|global|americas|south america)\b/.test(facts);
}

async function rememberCard(db, key, card) {
  if (!key) return '';
  const id = jobCode(key);
  const safeCard = String(card || '').slice(0, 3000);
  if (!safeCard) return '';

  memoryCards.delete(id);
  memoryCards.set(id, safeCard);
  if (memoryCards.size > 600) {
    memoryCards.delete(memoryCards.keys().next().value);
  }

  if (db) {
    await db.query(
      `INSERT INTO vz_jobs(id, job_key, card) VALUES ($1, $2, $3)
       ON CONFLICT (job_key) DO UPDATE SET card = EXCLUDED.card`,
      [id, key, safeCard]
    );
  }
  return id;
}

async function personalCommand(db, cmd, jid, sendReply, allowAlerts) {
  if (jid.endsWith('@g.us') || /^tg:-\d+$/.test(String(jid || ''))) {
    return sendReply('Use este comando no privado para proteger suas preferencias.');
  }

  const args = String(cmd.args || '')
    .toLowerCase()
    .split(' ')
    .filter(Boolean);
  const validId = (id) => /^[a-f0-9]{12}$/.test(id || '');

  if (!db) {
    if (cmd.action === 'alerts') {
      return sendReply('Alertas privados exigem armazenamento PostgreSQL ativo.');
    }
    if (cmd.action === 'saved' && args.length === 0) {
      const savedIds = [...(memorySaved.get(jid) || [])].reverse().slice(0, 5);
      const rendered = savedIds
        .map((id) => `${id}\n${(memoryCards.get(id) || '').slice(0, 500)}`)
        .filter((s) => s.trim().length > 12)
        .join('\n\n');
      return sendReply(
        (rendered || 'Voce ainda nao salvou vagas.') +
          '\n\nUse !salvas guardar ID ou !salvas remover ID.'
      );
    }
    if (cmd.action === 'saved') {
      const [op, id] = args;
      if (args.length !== 2 || !validId(id) || !['guardar', 'remover'].includes(op)) {
        return sendReply('Use !salvas guardar ID ou !salvas remover ID.');
      }
      const set = memorySaved.get(jid) || new Set();
      if (op === 'remover') {
        set.delete(id);
        memorySaved.set(jid, set);
        return sendReply('Vaga removida das salvas.');
      }
      if (!memoryCards.has(id)) return sendReply('ID de vaga nao encontrado.');
      set.delete(id);
      set.add(id);
      if (set.size > MAX_MEMORY_SAVED_PER_USER) {
        set.delete(set.values().next().value);
      }
      memorySaved.delete(jid);
      memorySaved.set(jid, set);
      if (memorySaved.size > MAX_MEMORY_SAVED_USERS) {
        memorySaved.delete(memorySaved.keys().next().value);
      }
      return sendReply('Vaga salva.');
    }
    const [id, reason] = args;
    if (args.length !== 2 || !validId(id) || !['fechou', 'pais', 'duplicada', 'suspeita'].includes(reason)) {
      return sendReply('Use !reportar ID fechou, pais, duplicada ou suspeita.');
    }
    if (!memoryCards.has(id)) return sendReply('ID de vaga nao encontrado.');
    const reportKey = `${jid}:${id}:${reason}`;
    memoryReports.add(reportKey);
    if (memoryReports.size > MAX_MEMORY_REPORTS) {
      memoryReports.delete(memoryReports.values().next().value);
    }
    return sendReply('Relato registrado para triagem.');
  }

  if (cmd.action === 'alerts') {
    const [op, ...rest] = args;
    if (op === 'desligar' && rest.length === 0) {
      await db.query(
        `WITH opt_out AS (
           INSERT INTO vz_alerts(jid, enabled) VALUES($1, false)
           ON CONFLICT(jid) DO UPDATE SET enabled=false RETURNING jid
         )
         UPDATE vz_outbox SET status='failed', last_error='opt_out'
         WHERE delivery_kind='alert' AND status='pending'
           AND destination_id IN (SELECT jid FROM opt_out)`,
        [jid]
      );
      return sendReply('Alertas desligados.');
    }
    if (op === 'ligar') {
      if (!allowAlerts) {
        return sendReply('Alertas privados ainda nao estao disponiveis neste ambiente.');
      }
      const terms = rest.join(' ');
      if (terms.length > 100 || rest.length > 8) {
        return sendReply('Use ate oito termos e 100 caracteres.');
      }
      await db.query(
        `INSERT INTO vz_alerts(jid, enabled, terms) VALUES($1, true, $2)
         ON CONFLICT(jid) DO UPDATE SET enabled=true, terms=$2, consent_at=now()`,
        [jid, terms]
      );
      return sendReply('Alertas ligados. Ate uma vaga por dia. Para sair, use !alertas desligar.');
    }
    const { rows } = await db.query('SELECT enabled, terms FROM vz_alerts WHERE jid=$1', [jid]);
    const state =
      rows[0]?.enabled && allowAlerts
        ? `ligados (${rows[0].terms || 'sem filtro extra'})`
        : 'desligados';
    return sendReply(
      `Alertas ${state}. Envie !alertas ligar python para aceitar ate uma vaga por dia no privado. Use !alertas desligar para parar.`
    );
  }

  if (cmd.action === 'saved' && args.length === 0) {
    const { rows } = await db.query(
      `SELECT j.id, j.card FROM vz_saved s
       JOIN vz_jobs j ON j.id = s.job_id
       WHERE s.jid = $1 ORDER BY s.saved_at DESC LIMIT 5`,
      [jid]
    );
    return sendReply(
      (rows.map((j) => `${j.id}\n${j.card.slice(0, 500)}`).join('\n\n') ||
        'Voce ainda nao salvou vagas.') +
        '\n\nUse !salvas guardar ID ou !salvas remover ID. Salvar nao confirma que a vaga continua aberta.'
    );
  }

  if (cmd.action === 'saved') {
    const [op, id] = args;
    if (args.length !== 2 || !validId(id) || !['guardar', 'remover'].includes(op)) {
      return sendReply('Use !salvas guardar ID ou !salvas remover ID.');
    }
    if (op === 'remover') {
      await db.query('DELETE FROM vz_saved WHERE jid=$1 AND job_id=$2', [jid, id]);
      return sendReply('Vaga removida das salvas.');
    }
    const result = await db.query(
      `WITH target AS (SELECT id FROM vz_jobs WHERE id=$2),
            added AS (
              INSERT INTO vz_saved(jid, job_id) SELECT $1, id FROM target
              ON CONFLICT DO NOTHING RETURNING job_id
            )
       SELECT EXISTS (SELECT 1 FROM target) AS present`,
      [jid, id]
    );
    return sendReply(result.rows[0].present ? 'Vaga salva.' : 'ID de vaga nao encontrado.');
  }

  const [id, reason] = args;
  if (args.length !== 2 || !validId(id) || !['fechou', 'pais', 'duplicada', 'suspeita'].includes(reason)) {
    return sendReply('Use !reportar ID fechou, pais, duplicada ou suspeita.');
  }
  const result = await db.query(
    `WITH target AS (SELECT id FROM vz_jobs WHERE id=$2),
          added AS (
            INSERT INTO vz_reports(jid, job_id, reason) SELECT $1, id, $3 FROM target
            ON CONFLICT DO NOTHING RETURNING job_id
          )
     SELECT EXISTS (SELECT 1 FROM target) AS present`,
    [jid, id, reason]
  );
  return sendReply(result.rows[0].present ? 'Relato registrado para triagem.' : 'ID de vaga nao encontrado.');
}

module.exports = { jobCode, rememberCard, personalCommand, matchesTerms, eligibleInternational };
