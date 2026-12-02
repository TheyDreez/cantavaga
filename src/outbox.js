'use strict';

const { randomUUID } = require('node:crypto');

function createOutbox(db) {
  if (!db) throw new Error('Outbox exige PostgreSQL');
  let lastPruneAt = 0;

  return {
    async enqueue(rows) {
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      if (rows.length > 300) throw new Error('Lote excede 300 entregas');
      const result = await db.query(
        `INSERT INTO vz_outbox (destination_id, job_key, delivery_kind, payload, vacancy_url, alert_day)
         SELECT x.destination, x.job_key, x.kind, x.payload, x.url,
           CASE WHEN x.kind = 'alert' THEN (now() AT TIME ZONE 'America/Sao_Paulo')::date END
         FROM jsonb_to_recordset($1::jsonb) AS x(destination text, job_key text, kind text, payload text, url text)
         WHERE x.kind = 'group' OR EXISTS (SELECT 1 FROM vz_alerts WHERE jid = x.destination AND enabled)
         ON CONFLICT DO NOTHING`,
        [JSON.stringify(rows)]
      );
      return result.rowCount;
    },

    async sweep() {
      await db.query(
        `UPDATE vz_outbox SET status = 'unknown', last_error = 'lease_expired'
         WHERE id IN (
           SELECT id FROM vz_outbox
           WHERE status = 'sending' AND lease_until <= now()
           ORDER BY lease_until LIMIT 200
           FOR UPDATE SKIP LOCKED
         )`
      );
      await db.query(
        `UPDATE vz_outbox SET status = 'failed', last_error = 'expired_without_send'
         WHERE id IN (
           SELECT id FROM vz_outbox
           WHERE status = 'pending' AND expires_at <= now()
           ORDER BY id LIMIT 200
           FOR UPDATE SKIP LOCKED
         )`
      );
      const now = Date.now();
      if (now - lastPruneAt >= 6 * 60 * 60 * 1000) {
        lastPruneAt = now;
        await this.prune(14).catch(() => {});
      }
    },

    async prune(retentionDays = 14) {
      const days = Math.max(1, Math.min(90, Number(retentionDays) || 14));
      await db.query(
        `DELETE FROM vz_outbox
         WHERE status IN ('sent', 'failed', 'unknown')
           AND created_at < now() - make_interval(days => $1)`,
        [days]
      );
    },

    async claim(groups, allowAlerts) {
      const token = randomUUID();
      const result = await db.query(
        `WITH candidate AS (
           SELECT o.id FROM vz_outbox o
           WHERE o.status = 'pending'
             AND o.expires_at > now()
             AND o.available_at <= now()
             AND (
               (o.delivery_kind = 'group' AND o.destination_id = ANY($1::text[]))
               OR (
                 o.delivery_kind = 'alert'
                 AND o.alert_day = (now() AT TIME ZONE 'America/Sao_Paulo')::date
                 AND $2
                 AND EXISTS (SELECT 1 FROM vz_alerts a WHERE a.jid = o.destination_id AND a.enabled)
               )
             )
           ORDER BY o.id LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE vz_outbox o
         SET status = 'sending', claim_token = $3, lease_until = now() + interval '90 seconds'
         FROM candidate
         WHERE o.id = candidate.id
         RETURNING o.*`,
        [groups, allowAlerts, token]
      );
      return result.rows[0] || null;
    },

    async owns(row) {
      const { rowCount } = await db.query(
        `SELECT 1 FROM vz_outbox
         WHERE id = $1 AND claim_token = $2
           AND status = 'sending' AND lease_until > now() AND expires_at > now()
           AND (delivery_kind = 'group' OR EXISTS (SELECT 1 FROM vz_alerts WHERE jid = destination_id AND enabled))`,
        [row.id, row.claim_token]
      );
      return rowCount === 1;
    },

    async finish(row, state, value = null) {
      if (!['sent', 'unknown', 'pending', 'failed'].includes(state)) {
        throw new Error('Estado invalido');
      }
      const result = await db.query(
        `UPDATE vz_outbox
         SET status = $3,
             available_at = CASE WHEN $3 = 'pending' THEN now() + interval '5 minutes' ELSE available_at END,
             provider_id = CASE WHEN $3 = 'sent' THEN $4 ELSE NULL END,
             last_error = CASE WHEN $3 IN ('unknown', 'failed') THEN $4 ELSE NULL END,
             sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE NULL END,
             claim_token = NULL,
             lease_until = NULL
         WHERE id = $1 AND claim_token = $2 AND status = 'sending'`,
        [row.id, row.claim_token, state, value]
      );
      return result.rowCount === 1;
    }
  };
}

async function deliverOne(outbox, { groups, allowAlerts, prepare, send, timeoutMs = 20000 }) {
  const row = await outbox.claim(groups, allowAlerts);
  if (!row) return 'idle';

  let disposition;
  try {
    disposition = await prepare(row);
  } catch {
    disposition = 'pending';
  }

  if (disposition !== 'send') {
    await outbox.finish(row, disposition === 'failed' ? 'failed' : 'pending', 'recipient_not_eligible');
    return 'deferred';
  }

  if (outbox.owns && !(await outbox.owns(row))) {
    try {
      await outbox.finish(row, 'failed', 'ownership_lost');
    } catch {
      // ignore if lease already reassigned
    }
    return 'unknown';
  }

  let timer;
  let id;
  try {
    id = await Promise.race([
      Promise.resolve().then(() => send(row)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      })
    ]);
    if (!id) throw new Error('missing_receipt');
  } catch {
    await outbox.finish(row, 'unknown', 'transport_unconfirmed');
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }

  // Never retry transport on DB failure; lease sweeps to unknown for manual inspection.
  return (await outbox.finish(row, 'sent', String(id).slice(0, 256))) ? 'sent' : 'unknown';
}

module.exports = { createOutbox, deliverOne };
