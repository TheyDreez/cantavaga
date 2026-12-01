'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { createOutbox } = require('../src/outbox');

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL: migracao, dedup, destinos independentes, lease e disputa', { skip: !connectionString }, async () => {
  const { Pool } = require('pg');
  const schema = 'vztest_' + randomBytes(8).toString('hex');
  const root = new Pool({ connectionString });
  let pool;
  try {
    await root.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 4 });
    await pool.query(readFileSync(`${__dirname}/../migrations/001_outbox.sql`, 'utf8'));
    const outbox = createOutbox(pool);
    const rows = ['a@g.us', 'b@g.us'].map((destination) => ({
      destination,
      job_key: 'job1',
      kind: 'group',
      url: 'https://example.com/job',
      payload: 'test'
    }));
    assert.equal(await outbox.enqueue(rows), 2);
    assert.equal(await outbox.enqueue(rows), 0);
    const claims = await Promise.all(Array.from({ length: 3 }, () => outbox.claim(['a@g.us', 'b@g.us'], false)));
    const [one, two] = claims.filter(Boolean);
    assert.equal(claims.filter(Boolean).length, 2);
    assert.notEqual(one.destination_id, two.destination_id);
    assert.equal(await outbox.finish(one, 'sent', 'provider-msg'), true);
    assert.equal(await outbox.finish(one, 'pending'), false);
    await pool.query(`UPDATE vz_outbox SET lease_until=now()-interval '1 second' WHERE id=$1`, [two.id]);
    await outbox.sweep();
    assert.equal(await outbox.claim(['b@g.us', 'a@g.us'], false), null);
    assert.equal((await pool.query('SELECT status FROM vz_outbox WHERE id=$1', [two.id])).rows[0].status, 'unknown');
    const pending = await outbox.enqueue([{ ...rows[0], job_key: 'job2' }]);
    assert.equal(pending, 1);
    const restarted = createOutbox(pool);
    assert.equal((await restarted.claim(['a@g.us'], false)).job_key, 'job2');
  } finally {
    if (pool) await pool.end();
    try {
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await root.end();
    }
  }
});
