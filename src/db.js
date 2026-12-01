const { Pool } = require('pg');

let pool = null;

function validateConnectionString(connStr) {
  if (connStr.includes('[YOUR-PASSWORD]') || connStr.includes('[YOUR-DATABASE-PASSWORD]')) {
    throw new Error(
      'DATABASE_URL ainda contém [YOUR-PASSWORD]. Vá no Render > Environment e substitua pela senha real do banco.'
    );
  }
  if (connStr.includes('db.') && connStr.includes('.supabase.co')) {
    console.log(
      '[PostgreSQL Aviso] Detectado host Direct Connection (db.*.supabase.co), que usa IPv6 no plano grátis. Se falhar com ENETUNREACH, mude no Supabase para Session Pooler (*.pooler.supabase.com).'
    );
  }
}

function buildSslConfig(env = process.env) {
  if (env.PG_SSL === 'false') return false;
  if (env.PG_SSL_CA) {
    return { ca: env.PG_SSL_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true };
  }
  const rejectUnauthorized = env.PG_SSL_REJECT_UNAUTHORIZED !== 'false';
  if (!rejectUnauthorized) {
    console.warn('[PostgreSQL Aviso] PG_SSL_REJECT_UNAUTHORIZED=false ativo (verificacao TLS desabilitada).');
  }
  return { rejectUnauthorized };
}

function getPool() {
  if (pool) return pool;
  const connStr = (process.env.DATABASE_URL || '').trim();
  if (!connStr) return null;

  validateConnectionString(connStr);

  pool = new Pool({
    connectionString: connStr,
    ssl: buildSslConfig(process.env),
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000
  });

  pool.on('error', (err) => {
    console.log('[PostgreSQL] Erro inesperado no pool:', err.message);
  });

  return pool;
}

function resetPool() {
  if (pool) {
    pool.end().catch(() => {});
    pool = null;
  }
}

async function initSchema() {
  const db = getPool();
  if (!db) return false;

  await db.query(`
    CREATE TABLE IF NOT EXISTS wa_auth_keys (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS bot_config (
      key TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS seen_jobs (
      nano_id TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  return true;
}

module.exports = {
  getPool,
  resetPool,
  initSchema
};
