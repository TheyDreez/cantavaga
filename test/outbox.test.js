'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { deliverOne, createOutbox } = require('../src/outbox');

const row = { id: 1, claim_token: 'token' };

function setup(override = {}) {
  const calls = [];
  return {
    calls,
    outbox: {
      claim: async () => row,
      finish: async (...args) => {
        calls.push(args);
        return true;
      },
      ...override
    }
  };
}

test('confirma com ID do provedor e so apos chamar o transporte', async () => {
  const { calls, outbox } = setup();
  assert.equal(
    await deliverOne(outbox, {
      prepare: async () => 'send',
      send: async () => {
        assert.equal(calls.length, 0);
        return 'msg';
      }
    }),
    'sent'
  );
  assert.deepEqual(calls, [[row, 'sent', 'msg']]);
});

test('pausa ou vaga encerrada nao chama o transporte', async () => {
  for (const state of ['pending', 'failed']) {
    const { calls, outbox } = setup();
    await deliverOne(outbox, {
      prepare: async () => state,
      send: async () => assert.fail()
    });
    assert.equal(calls[0][1], state);
  }
});

test('erro, retorno sem ID e timeout nao reenviam automaticamente', async () => {
  for (const send of [
    async () => {
      throw Error('transport');
    },
    async () => null,
    () => new Promise(() => {})
  ]) {
    const { calls, outbox } = setup();
    let attempts = 0;
    assert.equal(
      await deliverOne(outbox, {
        prepare: async () => 'send',
        send: () => {
          attempts++;
          return send();
        },
        timeoutMs: 15
      }),
      'unknown'
    );
    assert.equal(calls[0][1], 'unknown');
    assert.equal(attempts, 1);
  }
});

test('falha de gravacao apos envio nao chama transporte de novo', async () => {
  const { outbox } = setup({
    finish: async () => {
      throw Error('database');
    }
  });
  let sent = 0;
  await assert.rejects(
    () =>
      deliverOne(outbox, {
        prepare: async () => 'send',
        send: async () => {
          sent++;
          return 'msg';
        }
      }),
    /database/
  );
  assert.equal(sent, 1);
});

test('lote e parametrizado e tem limite', async () => {
  const q = [];
  const o = createOutbox({
    query: async (...args) => {
      q.push(args);
      return { rowCount: 1 };
    }
  });
  assert.equal(await o.enqueue([]), 0);
  await assert.rejects(() => o.enqueue(Array(301).fill({})), /300/);
  await o.enqueue([{ payload: "x'" }]);
  assert.equal(q.length, 1);
  assert.match(q[0][0], /ON CONFLICT DO NOTHING/);
  assert.equal(JSON.parse(q[0][1][0])[0].payload, "x'");
});
