const { getPool } = require('./db');

/**
 * AuthState do Baileys usando PostgreSQL (Supabase / Neon / etc.) em lote.
 * Evita perda de sessao em containers efemeros sem volume persistente.
 * Suporta WA_SESSION_ID para isolar multiplas sessoes no mesmo banco.
 */
async function usePostgresAuthState(sessionId = process.env.WA_SESSION_ID || '') {
  const pool = getPool();
  if (!pool) {
    throw new Error('DATABASE_URL nao configurada para usePostgresAuthState.');
  }

  const { proto, initAuthCreds, BufferJSON } = await import('@whiskeysockets/baileys');
  const ns = String(sessionId || '').trim();
  const keyOf = (raw) => (ns ? `${ns}:${raw}` : raw);

  const readSingle = async (id) => {
    const dbKey = keyOf(id);
    try {
      const res = await pool.query('SELECT data FROM wa_auth_keys WHERE id = $1', [dbKey]);
      if (res.rows.length === 0) return null;
      return JSON.parse(res.rows[0].data, BufferJSON.reviver);
    } catch (err) {
      console.error(`[pgAuthState] Erro ao ler ${dbKey}:`, err.message);
      return null;
    }
  };

  const writeSingle = async (id, value) => {
    const dbKey = keyOf(id);
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    await pool.query(
      `INSERT INTO wa_auth_keys (id, data, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [dbKey, serialized]
    );
  };

  const creds = (await readSingle('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || ids.length === 0) return data;

          const prefix = keyOf(`${type}-`);
          const dbIds = ids.map((id) => `${prefix}${id}`);
          try {
            const res = await pool.query(
              'SELECT id, data FROM wa_auth_keys WHERE id = ANY($1::text[])',
              [dbIds]
            );
            const byId = new Map();
            for (const row of res.rows) {
              const rawId = row.id.startsWith(prefix) ? row.id.slice(prefix.length) : row.id;
              let value = JSON.parse(row.data, BufferJSON.reviver);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              byId.set(rawId, value);
            }
            for (const id of ids) {
              data[id] = byId.has(id) ? byId.get(id) : null;
            }
          } catch (err) {
            console.error(`[pgAuthState] Erro no keys.get(${type}):`, err.message);
          }

          return data;
        },
        set: async (data) => {
          const upsertIds = [];
          const upsertData = [];
          const deleteIds = [];

          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const dbId = keyOf(`${category}-${id}`);
              if (value !== null && value !== undefined) {
                upsertIds.push(dbId);
                upsertData.push(JSON.stringify(value, BufferJSON.replacer));
              } else {
                deleteIds.push(dbId);
              }
            }
          }

          if (upsertIds.length === 0 && deleteIds.length === 0) return;

          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            if (upsertIds.length > 0) {
              for (let i = 0; i < upsertIds.length; i += 500) {
                const chunkIds = upsertIds.slice(i, i + 500);
                const chunkData = upsertData.slice(i, i + 500);
                await client.query(
                  `INSERT INTO wa_auth_keys (id, data, updated_at)
                   SELECT k, v, NOW() FROM UNNEST($1::text[], $2::text[]) AS t(k, v)
                   ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
                  [chunkIds, chunkData]
                );
              }
            }
            if (deleteIds.length > 0) {
              await client.query('DELETE FROM wa_auth_keys WHERE id = ANY($1::text[])', [deleteIds]);
            }
            await client.query('COMMIT');
          } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
          } finally {
            client.release();
          }
        }
      }
    },
    saveCreds: async () => {
      return writeSingle('creds', creds);
    },
    clearAll: async () => {
      if (ns) {
        await pool.query('DELETE FROM wa_auth_keys WHERE id LIKE $1', [`${ns}:%`]);
      } else {
        await pool.query('DELETE FROM wa_auth_keys');
      }
    }
  };
}

module.exports = {
  usePostgresAuthState
};
