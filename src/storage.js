const fs = require('fs');
const path = require('path');
const { getPool, initSchema } = require('./db');
const { canonicalizeUrl, buildCanonicalId } = require('./jobValidator');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'config.json');
const DEFAULT_SEEN_PATH = path.join(__dirname, '..', 'seen_jobs.json');

const MAX_SEEN_CACHE = 5000;
const PG_PRUNE_KEEP = 6000;
const PG_PRUNE_EVERY = 100;

const DEFAULT_ENABLED_SOURCES = [
  'meupadrinho',
  'br_ats',
  'github',
  'devvagas',
  'apinfo',
  'telegram',
  'remotar',
  'solides',
  'gupy',
  'programathor',
  'trampos',
  'wwr',
  'jobicy',
  'remoteok',
  'remotive',
  'himalayas'
];

const SOURCES_SCHEMA_VERSION = 5;
const SOURCES_ADDED_IN_V2 = ['devvagas', 'apinfo', 'telegram'];
const SOURCES_ADDED_IN_V4 = ['br_ats', 'wwr'];
const SOURCES_ADDED_IN_V5 = ['br_ats'];

const DEFAULT_WHATSAPP_CHANNELS = [
  { code: '0029Vb75qQmJ93wMozHSeI1j', jid: null, name: 'Vagas T.I.', enabled: true },
  { code: '0029Vam28V8KAwEsw3UbWF1T', jid: null, name: 'pir | VAGAS T.I - REMOTAS | pir', enabled: true },
  { code: '0029VbDYn4GBVJl7a1be3s1V', jid: null, name: 'Vagas TECH - Remote', enabled: true }
];

const DEFAULT_CONFIG = {
  levels: ['estagio', 'junior', 'pleno'],
  intervalMinutes: 30,
  maxPerCycle: 2,
  autoBroadcast: true,
  targetGroups: [],
  locationFilter: 'todos',
  keywordFilter: [],
  techFilter: [],
  companyBlocklist: [],
  includeRemoteEn: true,
  maxJobAgeDays: 14,
  enableLinkCheck: true,
  gringaMaxAgeDays: 10,
  gringaMinScore: 55,
  listenWhatsAppChannels: true,
  whatsappChannels: DEFAULT_WHATSAPP_CHANNELS.map((c) => ({ ...c })),
  sourcesVersion: SOURCES_SCHEMA_VERSION,
  enabledSources: [...DEFAULT_ENABLED_SOURCES]
};

const LEVEL_ALIASES = {
  estagio: 'estagio',
  estagiario: 'estagio',
  estagiaria: 'estagio',
  intern: 'estagio',
  internship: 'estagio',
  trainee: 'estagio',
  aprendiz: 'estagio',
  junior: 'junior',
  jr: 'junior',
  entry: 'junior',
  'entry-level': 'junior',
  pleno: 'pleno',
  pl: 'pleno',
  mid: 'pleno',
  middle: 'pleno',
  'mid-level': 'pleno',
  senior: 'senior',
  sr: 'senior'
};

let activeConfigPath = DEFAULT_CONFIG_PATH;
let activeSeenPath = DEFAULT_SEEN_PATH;
let cachedConfig = normalizeConfig(DEFAULT_CONFIG);
let cachedSeen = new Set();
let usePg = false;
let saveCount = 0;

function stripAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalizeLevel(value) {
  const cleaned = stripAccents(value).toLowerCase().trim();
  if (!cleaned) return '';
  return LEVEL_ALIASES[cleaned] || cleaned;
}

function normalizeStringList(input, { lowercase = false } = {}) {
  let items = [];
  if (Array.isArray(input)) {
    items = input;
  } else if (typeof input === 'string') {
    items = input.split(/[,;]+/);
  } else {
    return [];
  }

  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    let val = String(item).trim();
    if (!val) continue;
    if (lowercase) val = val.toLowerCase();
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function normalizeBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1' || v === 'on' || v === 'sim') return true;
    if (v === 'false' || v === '0' || v === 'off' || v === 'nao') return false;
  }
  return fallback;
}

function normalizeInteger(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  return Math.max(min, Math.min(max, rounded));
}

function extractChannelCode(input) {
  const str = String(input || '').trim();
  if (!str) return null;
  const urlMatch = str.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]{10,})/i);
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9_-]{16,40}$/.test(str)) return str;
  return null;
}

function normalizeWhatsAppChannels(input) {
  if (!Array.isArray(input)) {
    return DEFAULT_WHATSAPP_CHANNELS.map((c) => ({ ...c }));
  }
  const out = [];
  const seenCodes = new Set();
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const code = extractChannelCode(item.code);
    if (!code || seenCodes.has(code)) continue;
    seenCodes.add(code);
    const jid = typeof item.jid === 'string' && item.jid.endsWith('@newsletter') ? item.jid : null;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 80) : code;
    out.push({ code, jid, name, enabled: item.enabled !== false });
  }
  return out;
}

async function loadChannelSnapshot() {
  if (!usePg) return [];
  try {
    const pool = getPool();
    const res = await pool.query('SELECT data FROM bot_config WHERE key = $1', ['channel_jobs']);
    const jobs = res.rows[0]?.data?.jobs;
    return Array.isArray(jobs) ? jobs : [];
  } catch (err) {
    console.error('[Storage] Erro ao carregar canais:', err.message);
    return [];
  }
}

async function saveChannelSnapshot(jobs) {
  if (!usePg || !Array.isArray(jobs)) return false;
  try {
    const pool = getPool();
    await pool.query(
      `INSERT INTO bot_config (key, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      ['channel_jobs', JSON.stringify({ jobs: jobs.slice(-400) })]
    );
    return true;
  } catch (err) {
    console.error('[Storage] Erro ao salvar canais:', err.message);
    return false;
  }
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const rawLevels = normalizeStringList(source.levels, { lowercase: true })
    .map(normalizeLevel)
    .filter(Boolean);
  const levels = rawLevels.length > 0 ? Array.from(new Set(rawLevels)) : [...DEFAULT_CONFIG.levels];

  const prevVersion = Number(source.sourcesVersion) || 1;
  const rawInterval = normalizeInteger(
    source.intervalMinutes,
    DEFAULT_CONFIG.intervalMinutes,
    1,
    1440
  );
  // Migracao anti-spam v3: sobe intervalo antigo de 10min para 30min automaticamente.
  const intervalMinutes = prevVersion < 3 && rawInterval === 10 ? 30 : rawInterval;

  const maxPerCycle = normalizeInteger(
    source.maxPerCycle,
    DEFAULT_CONFIG.maxPerCycle,
    1,
    10
  );

  const autoBroadcast = normalizeBoolean(
    source.autoBroadcast,
    DEFAULT_CONFIG.autoBroadcast
  );

  const maxJobAgeDays = normalizeInteger(
    source.maxJobAgeDays,
    DEFAULT_CONFIG.maxJobAgeDays,
    1,
    90
  );

  const targetGroups = normalizeStringList(source.targetGroups);

  const locationFilter =
    typeof source.locationFilter === 'string' && source.locationFilter.trim()
      ? source.locationFilter.trim().toLowerCase()
      : DEFAULT_CONFIG.locationFilter;

  const keywordFilter = normalizeStringList(source.keywordFilter, { lowercase: true });
  const techFilter = normalizeStringList(source.techFilter, { lowercase: true });

  const includeRemoteEn = normalizeBoolean(
    source.includeRemoteEn,
    DEFAULT_CONFIG.includeRemoteEn
  );

  const enableLinkCheck = normalizeBoolean(
    source.enableLinkCheck,
    DEFAULT_CONFIG.enableLinkCheck
  );

  const gringaMaxAgeDays = normalizeInteger(
    source.gringaMaxAgeDays,
    DEFAULT_CONFIG.gringaMaxAgeDays,
    1,
    30
  );

  const gringaMinScore = normalizeInteger(
    source.gringaMinScore,
    DEFAULT_CONFIG.gringaMinScore,
    0,
    100
  );

  const hasEnabledSources =
    source.enabledSources !== undefined && source.enabledSources !== null;
  let enabledSources = hasEnabledSources
    ? normalizeStringList(source.enabledSources, { lowercase: true })
    : [...DEFAULT_ENABLED_SOURCES];

  // Migracao unica: configs antigas ganham as fontes novas sem perder personalizacoes.
  if (hasEnabledSources && prevVersion < 2) {
    for (const id of SOURCES_ADDED_IN_V2) {
      if (!enabledSources.includes(id)) enabledSources.push(id);
    }
  }
  if (hasEnabledSources && prevVersion < 4) {
    for (const id of SOURCES_ADDED_IN_V4) {
      if (!enabledSources.includes(id)) enabledSources.push(id);
    }
  }
  if (hasEnabledSources && prevVersion < 5) {
    enabledSources = enabledSources.map((id) => (id === 'vtex' ? 'br_ats' : id));
    for (const id of SOURCES_ADDED_IN_V5) {
      if (!enabledSources.includes(id)) enabledSources.push(id);
    }
    enabledSources = Array.from(new Set(enabledSources));
  }

  const companyBlocklist = normalizeStringList(source.companyBlocklist, { lowercase: true });

  const listenWhatsAppChannels = normalizeBoolean(
    source.listenWhatsAppChannels,
    DEFAULT_CONFIG.listenWhatsAppChannels
  );
  const whatsappChannels = normalizeWhatsAppChannels(source.whatsappChannels);

  return {
    ...source,
    levels,
    intervalMinutes,
    maxPerCycle,
    autoBroadcast,
    targetGroups,
    locationFilter,
    keywordFilter,
    techFilter,
    companyBlocklist,
    includeRemoteEn,
    maxJobAgeDays,
    enableLinkCheck,
    gringaMaxAgeDays,
    gringaMinScore,
    listenWhatsAppChannels,
    whatsappChannels,
    sourcesVersion: SOURCES_SCHEMA_VERSION,
    enabledSources
  };
}

function addUrlVariations(targetSet, rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return;
  const canonical = canonicalizeUrl(rawUrl);
  if (canonical) {
    targetSet.add(canonical);
    const cid = buildCanonicalId(canonical);
    if (cid) targetSet.add(cid);
  }
}

function extractJobKeys(jobOrId) {
  const keys = new Set();

  if (typeof jobOrId === 'string') {
    const trimmed = jobOrId.trim();
    if (!trimmed) return [];
    const canonical = canonicalizeUrl(trimmed);
    if (canonical) {
      keys.add(canonical);
      const cid = buildCanonicalId(canonical);
      if (cid) keys.add(cid);
    } else {
      keys.add(trimmed);
    }
    return Array.from(keys);
  }

  if (!jobOrId || typeof jobOrId !== 'object') {
    return [];
  }

  if (typeof jobOrId.canonicalId === 'string' && jobOrId.canonicalId.trim()) {
    const rawCid = jobOrId.canonicalId.trim();
    const canonicalCid = canonicalizeUrl(rawCid);
    keys.add(canonicalCid || rawCid);
  }

  if (typeof jobOrId.nano_id === 'string' && jobOrId.nano_id.trim()) {
    keys.add(jobOrId.nano_id.trim());
  }

  if (typeof jobOrId.id === 'string' && jobOrId.id.trim()) {
    keys.add(jobOrId.id.trim());
  }

  if (typeof jobOrId.legacyId === 'string' && jobOrId.legacyId.trim()) {
    keys.add(jobOrId.legacyId.trim());
  }

  if (Array.isArray(jobOrId.legacyIds)) {
    for (const lid of jobOrId.legacyIds) {
      if (typeof lid === 'string' && lid.trim()) {
        keys.add(lid.trim());
      }
    }
  }

  const urlCandidates = [
    jobOrId.canonicalUrl,
    jobOrId.applyUrl,
    jobOrId.apply_url,
    jobOrId.url,
    jobOrId.link_vaga,
    jobOrId.link_plataforma_publicado
  ];

  for (const candidate of urlCandidates) {
    addUrlVariations(keys, candidate);
  }

  return Array.from(keys);
}

function isJobSeen(jobOrId, seenSet = cachedSeen) {
  if (!seenSet || seenSet.size === 0) return false;

  const keys = extractJobKeys(jobOrId);
  for (const key of keys) {
    if (seenSet.has(key)) return true;
    if (key.startsWith('http://www.') || key.startsWith('https://www.')) {
      const noWww = key.replace('://www.', '://');
      if (seenSet.has(noWww)) return true;
    }
  }

  if (typeof jobOrId === 'string') {
    const trimmed = jobOrId.trim();
    if (trimmed && seenSet.has(trimmed)) return true;
  } else if (jobOrId && typeof jobOrId === 'object') {
    const rawFallbacks = [
      jobOrId.canonicalId,
      jobOrId.url,
      jobOrId.link_vaga,
      jobOrId.applyUrl,
      jobOrId.apply_url,
      jobOrId.link_plataforma_publicado
    ];
    for (const raw of rawFallbacks) {
      if (typeof raw === 'string' && raw.trim()) {
        const t = raw.trim();
        if (seenSet.has(t) || seenSet.has(t.replace('://www.', '://'))) {
          return true;
        }
      }
    }
  }

  return false;
}

function trimInMemorySeen(seenSet) {
  if (seenSet.size <= MAX_SEEN_CACHE + 500) return;
  const excess = seenSet.size - MAX_SEEN_CACHE;
  let removed = 0;
  for (const key of seenSet) {
    seenSet.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}

function readLocalConfig(configPath = activeConfigPath) {
  if (!fs.existsSync(configPath)) {
    return normalizeConfig(DEFAULT_CONFIG);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    return normalizeConfig(parsed);
  } catch {
    return normalizeConfig(DEFAULT_CONFIG);
  }
}

function readLocalSeen(seenPath = activeSeenPath) {
  if (!fs.existsSync(seenPath)) {
    return [];
  }
  try {
    const arr = JSON.parse(fs.readFileSync(seenPath, 'utf-8'));
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const item of arr) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const keys = extractJobKeys(item);
      for (const k of keys) out.push(k);
    }
    return out;
  } catch {
    return [];
  }
}

function hasMissingConfigKeys(raw) {
  if (!raw || typeof raw !== 'object') return true;
  return Object.keys(DEFAULT_CONFIG).some((k) => raw[k] === undefined);
}

async function initStorage(options = {}) {
  activeConfigPath = options.configPath || DEFAULT_CONFIG_PATH;
  activeSeenPath = options.seenPath || DEFAULT_SEEN_PATH;
  saveCount = 0;

  const pool = options.forceLocal ? null : getPool();
  if (!pool) {
    usePg = false;
    cachedConfig = readLocalConfig(activeConfigPath);
    cachedSeen = new Set(readLocalSeen(activeSeenPath).slice(-MAX_SEEN_CACHE));
    console.log(
      `[Storage] Modo local (arquivos JSON) | Grupos: ${cachedConfig.targetGroups.length} | Vagas vistas: ${cachedSeen.size}`
    );
    return { mode: 'local' };
  }

  await initSchema();
  usePg = true;

  const cfgRes = await pool.query('SELECT data FROM bot_config WHERE key = $1', ['main']);
  if (cfgRes.rows.length > 0 && cfgRes.rows[0].data) {
    const rawDb = cfgRes.rows[0].data;
    cachedConfig = normalizeConfig(rawDb);
    if (hasMissingConfigKeys(rawDb) || (Number(rawDb.sourcesVersion) || 1) < SOURCES_SCHEMA_VERSION) {
      await pool.query(
        `INSERT INTO bot_config (key, data, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
        ['main', JSON.stringify(cachedConfig)]
      );
    }
  } else {
    cachedConfig = readLocalConfig(activeConfigPath);
    await pool.query(
      `INSERT INTO bot_config (key, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      ['main', JSON.stringify(cachedConfig)]
    );
  }

  const seenRes = await pool.query(
    'SELECT nano_id FROM seen_jobs ORDER BY created_at DESC LIMIT $1',
    [MAX_SEEN_CACHE]
  );

  if (seenRes.rows.length > 0) {
    const ordered = seenRes.rows.map((r) => r.nano_id).reverse();
    cachedSeen = new Set(ordered);
  } else {
    const localIds = Array.from(new Set(readLocalSeen(activeSeenPath))).slice(-MAX_SEEN_CACHE);
    cachedSeen = new Set(localIds);
    if (localIds.length > 0) {
      await pool.query(
        'INSERT INTO seen_jobs (nano_id) SELECT UNNEST($1::text[]) ON CONFLICT DO NOTHING',
        [localIds]
      );
    }
  }

  console.log(
    `[Storage] Modo PostgreSQL ativo | Grupos: ${cachedConfig.targetGroups.length} | Vagas vistas: ${cachedSeen.size}`
  );
  return { mode: 'postgres' };
}

function loadConfig() {
  return cachedConfig;
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

async function saveConfig(cfg) {
  cachedConfig = normalizeConfig(cfg);
  if (usePg) {
    const pool = getPool();
    await pool.query(
      `INSERT INTO bot_config (key, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      ['main', JSON.stringify(cachedConfig)]
    );
  } else {
    writeJsonAtomic(activeConfigPath, cachedConfig);
  }
  return cachedConfig;
}

function loadSeenJobs() {
  return cachedSeen;
}

async function saveSeenJobs(items, seenSet = cachedSeen) {
  const list = Array.isArray(items) ? items : [items];
  const newKeys = [];

  for (const item of list) {
    const keys = extractJobKeys(item);
    for (const key of keys) {
      if (!seenSet.has(key)) {
        seenSet.add(key);
        newKeys.push(key);
      }
    }
  }

  if (newKeys.length === 0) return [];

  trimInMemorySeen(seenSet);

  if (usePg) {
    const pool = getPool();
    try {
      await pool.query(
        'INSERT INTO seen_jobs (nano_id) SELECT UNNEST($1::text[]) ON CONFLICT (nano_id) DO NOTHING',
        [newKeys]
      );
      const prevBucket = Math.floor(saveCount / PG_PRUNE_EVERY);
      saveCount += newKeys.length;
      const nextBucket = Math.floor(saveCount / PG_PRUNE_EVERY);

      if (nextBucket > prevBucket) {
        await pool.query(
          `DELETE FROM seen_jobs
           WHERE nano_id NOT IN (
             SELECT nano_id FROM seen_jobs ORDER BY created_at DESC LIMIT $1
           )`,
          [PG_PRUNE_KEEP]
        );
      }
    } catch (err) {
      console.error('[Storage] Erro ao salvar seen_job:', err.message);
    }
  } else {
    const arr = Array.from(seenSet).slice(-MAX_SEEN_CACHE);
    writeJsonAtomic(activeSeenPath, arr);
  }

  return newKeys;
}

async function saveSeenJob(jobOrId, seenSet = cachedSeen) {
  return saveSeenJobs([jobOrId], seenSet);
}

module.exports = {
  DEFAULT_CONFIG,
  DEFAULT_ENABLED_SOURCES,
  DEFAULT_WHATSAPP_CHANNELS,
  extractChannelCode,
  loadChannelSnapshot,
  saveChannelSnapshot,
  initStorage,
  loadConfig,
  saveConfig,
  loadSeenJobs,
  saveSeenJob,
  saveSeenJobs,
  markJobSeen: saveSeenJob,
  isJobSeen,
  normalizeConfig,
  normalizeLevel,
  normalizeStringList,
  canonicalizeUrl,
  extractJobKeys
};
