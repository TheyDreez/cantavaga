const axios = require('axios');
const {
  canonicalizeUrl,
  buildCanonicalId,
  normalizeText,
  stripHtmlToText
} = require('./jobValidator');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MEUPADRINHO_API = 'https://meupadrinho.com.br/api';
const MEUPADRINHO_LIST_TTL_MS = 3 * 60 * 1000;
const MEUPADRINHO_DETAIL_TTL_MS = 60 * 60 * 1000;
const MEUPADRINHO_429_COOLDOWN_MS = 8 * 60 * 1000;
const MEUPADRINHO_DETAIL_GAP_MS = 350;

const GITHUB_REPOS = [
  'soujava/vagas-java',
  'DevOps-Brazil/Vagas',
  'dotnetdevbr/vagas',
  'frontendbr/vagas',
  'backend-br/vagas',
  'react-brasil/vagas',
  'phpdevbr/vagas'
];

const TALENT_POOL_TITLE_REGEX =
  /\b(general application|banco de talentos|talent pool|spontaneous application|candidatura espontanea|candidatura espontânea|open application|don't see your role)\b/i;

const TELEGRAM_CHANNELS = [
  { username: 'vagasqa', label: 'Vagas QA', language: 'pt' },
  { username: 'vagasdados', label: 'Vagas Dados', language: 'pt' },
  { username: 'vagasbackend', label: 'Vagas Backend', language: 'pt' },
  { username: 'remoteyeah', label: 'RemoteYeah (Global EN)', language: 'en' },
  { username: 'vagas_remotas', label: 'Vagas Remotas', language: 'pt' }
];

const GITHUB_TTL_NO_AUTH_MS = 20 * 60 * 1000;
const GITHUB_TTL_AUTH_MS = 5 * 60 * 1000;
const BOARD_CACHE_TTL_MS = 10 * 60 * 1000;
const PROGRAMATHOR_CACHE_TTL_MS = 15 * 60 * 1000;
const APINFO_CACHE_TTL_MS = 15 * 60 * 1000;
const TELEGRAM_CACHE_TTL_MS = 15 * 60 * 1000;
const DEVVAGAS_CACHE_TTL_MS = 15 * 60 * 1000;

function getDirectParser() {
  return require('./directChannelParser');
}

function sanitizeSourceDashes(str) {
  return String(str || '').replace(/[\u2013\u2014]/g, '-');
}

function extractEmailSafe(rawText) {
  try {
    const parser = getDirectParser();
    const res = parser.extractDirectEmailAndSubject(rawText);
    return {
      applyEmail: res.applyEmail,
      applySubject: res.applySubject,
      isCorporateEmail: res.applyEmail ? parser.isCorporateEmailDomain(res.applyEmail) : false
    };
  } catch {
    return { applyEmail: null, applySubject: null, isCorporateEmail: false };
  }
}

const SOURCES = {
  meupadrinho: {
    id: 'meupadrinho',
    label: 'Meu Padrinho',
    language: 'pt',
    category: 'br_aggregator',
    defaultEnabled: true
  },
  github: {
    id: 'github',
    label: 'GitHub BR Vagas',
    language: 'pt',
    category: 'br_github',
    defaultEnabled: true
  },
  br_ats: {
    id: 'br_ats',
    label: 'ATS Direto BR',
    language: 'pt',
    category: 'br_board',
    defaultEnabled: true
  },
  devvagas: {
    id: 'devvagas',
    label: 'DevVagas',
    language: 'pt',
    category: 'br_board',
    defaultEnabled: true
  },
  apinfo: {
    id: 'apinfo',
    label: 'APInfo',
    language: 'pt',
    category: 'br_board',
    defaultEnabled: true
  },
  telegram: {
    id: 'telegram',
    label: 'Telegram Tech BR',
    language: 'pt',
    category: 'br_channel',
    defaultEnabled: true
  },
  remotar: {
    id: 'remotar',
    label: 'Remotar',
    language: 'pt',
    category: 'br_board',
    defaultEnabled: true
  },
  solides: {
    id: 'solides',
    label: 'Solides Vagas',
    language: 'pt',
    category: 'br_board',
    defaultEnabled: true
  },
  gupy: {
    id: 'gupy',
    label: 'Gupy Portal',
    language: 'pt',
    category: 'br_board',
    defaultEnabled: true
  },
  programathor: {
    id: 'programathor',
    label: 'ProgramaThor',
    language: 'pt',
    category: 'br_board',
    defaultEnabled: true
  },
  trampos: {
    id: 'trampos',
    label: 'Trampos',
    language: 'pt',
    category: 'br_board',
    defaultEnabled: true
  },
  wwr: {
    id: 'wwr',
    label: 'We Work Remotely',
    language: 'en',
    category: 'remote_en',
    defaultEnabled: true
  },
  jobicy: {
    id: 'jobicy',
    label: 'Jobicy',
    language: 'en',
    category: 'remote_en',
    defaultEnabled: true
  },
  remoteok: {
    id: 'remoteok',
    label: 'RemoteOK',
    language: 'en',
    category: 'remote_en',
    defaultEnabled: true
  },
  remotive: {
    id: 'remotive',
    label: 'Remotive',
    language: 'en',
    category: 'remote_en',
    defaultEnabled: true
  },
  himalayas: {
    id: 'himalayas',
    label: 'Himalayas',
    language: 'en',
    category: 'remote_en',
    defaultEnabled: true
  },
  arbeitnow: {
    id: 'arbeitnow',
    label: 'Arbeitnow',
    language: 'en',
    category: 'remote_en',
    defaultEnabled: false
  }
};

const TECH_PATTERNS = [
  { name: 'JavaScript', regex: /\b(javascript|ecmascript)\b|(?<![.])\bjs\b/i },
  { name: 'TypeScript', regex: /\b(typescript|ts)\b/i },
  { name: 'Node.js', regex: /\b(node\.?js|nodejs|expressjs|nestjs|fastify)\b/i },
  { name: 'React', regex: /\b(react\.?js|reactjs|\breact\b)\b/i },
  { name: 'Next.js', regex: /\b(next\.?js|nextjs)\b/i },
  { name: 'React Native', regex: /\breact\s+native\b/i },
  { name: 'Vue.js', regex: /\b(vue\.?js|vuejs|nuxt)\b/i },
  { name: 'Angular', regex: /\bangular\b/i },
  { name: 'Python', regex: /\bpython\b/i },
  { name: 'Django', regex: /\bdjango\b/i },
  { name: 'FastAPI', regex: /\bfastapi\b/i },
  { name: 'Flask', regex: /\bflask\b/i },
  { name: 'Java', regex: /\bjava\b(?!script)/i },
  { name: 'Spring', regex: /\b(spring\s*boot|spring\s*framework|spring)\b/i },
  { name: 'Kotlin', regex: /\bkotlin\b/i },
  { name: 'C#', regex: /(?:^|[\s,;/|(])c#(?:$|[\s,;/|)])|\bcsharp\b/i },
  { name: '.NET', regex: /(?:\.net|dotnet|asp\.net)\b/i },
  { name: 'Go', regex: /\b(golang|\bgo\b)\b/i },
  { name: 'Rust', regex: /\brust\b/i },
  { name: 'PHP', regex: /\bphp\b/i },
  { name: 'Laravel', regex: /\blaravel\b/i },
  { name: 'Ruby', regex: /\b(ruby|rails|ruby\s+on\s+rails)\b/i },
  { name: 'Swift', regex: /\bswift\b/i },
  { name: 'Flutter', regex: /\b(flutter|dart)\b/i },
  { name: 'SQL', regex: /\b(sql|t-sql|pl\/sql)\b/i },
  { name: 'PostgreSQL', regex: /\b(postgres|postgresql)\b/i },
  { name: 'MySQL', regex: /\bmysql\b/i },
  { name: 'MongoDB', regex: /\b(mongo|mongodb)\b/i },
  { name: 'Redis', regex: /\bredis\b/i },
  { name: 'Docker', regex: /\bdocker\b/i },
  { name: 'Kubernetes', regex: /\b(kubernetes|k8s)\b/i },
  { name: 'AWS', regex: /\baws\b|amazon\s+web\s+services/i },
  { name: 'Azure', regex: /\bazure\b/i },
  { name: 'GCP', regex: /\b(gcp|google\s+cloud)\b/i },
  { name: 'Terraform', regex: /\bterraform\b/i },
  { name: 'CI/CD', regex: /\b(ci\/cd|github\s+actions|gitlab\s+ci|jenkins)\b/i },
  { name: 'Git', regex: /\bgit\b/i },
  { name: 'GraphQL', regex: /\bgraphql\b/i },
  { name: 'Kafka', regex: /\bkafka\b/i },
  { name: 'RabbitMQ', regex: /\brabbitmq\b/i },
  { name: 'QA', regex: /\b(qa|quality\s+assurance|cypress|playwright|selenium|jest|pytest)\b/i },
  { name: 'DevOps', regex: /\b(devops|sre|observability)\b/i },
  { name: 'Data/BI', regex: /\b(power\s*bi|spark|airflow|dbt|etl|data\s+engineer|pandas)\b/i },
  { name: 'AI/ML', regex: /\b(machine\s+learning|deep\s+learning|llm|pytorch|tensorflow|intelig[eê]ncia\s+artificial)\b|\b(?:IA|AI)\b/ },
  { name: 'HTML/CSS', regex: /\b(html|css|tailwind|sass)\b/i },
  { name: 'Elixir', regex: /\belixir\b/i },
  { name: 'C++', regex: /(?:^|[\s,;/|(])c\+\+(?:$|[\s,;/|)])/i }
];

const TECH_KEYWORDS_FALLBACK =
  /\b(dev|desenvolv|developer|software|engineer|engenheiro|programador|backend|back-end|frontend|front-end|fullstack|full-stack|mobile|devops|sre|dados|data|qa|testes|cloud|tech|tecnologia|ti|cyber|security|ux|ui|product|analista de sistemas)\b/i;

const LEVEL_MAP = {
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
  sr: 'senior',
  especialista: 'senior',
  specialist: 'senior',
  staff: 'senior',
  principal: 'senior',
  lead: 'senior',
  techlead: 'senior',
  coordenador: 'senior',
  diretor: 'senior'
};

class SimpleTtlCache {
  constructor(maxEntries = 300) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.map.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs) {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  clear() {
    this.map.clear();
  }
}

const sourceCache = new SimpleTtlCache(250);
const meuPadrinhoDetailCache = new SimpleTtlCache(400);

let meuPadrinhoRateLimitedUntil = 0;
let meuPadrinhoNextDetailAt = 0;
let githubRateLimitedUntil = 0;

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#x2F;/gi, '/')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (m, code) => {
      const n = Number(code);
      return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    })
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      const n = parseInt(hex, 16);
      return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    });
}

function cleanSnippet(rawText, maxLen = 420) {
  const plain = decodeHtmlEntities(stripHtmlToText(rawText))
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen - 3).trim()}...`;
}

function normalizeLevelToken(raw) {
  const norm = normalizeText(raw).replace(/[^a-z0-9-]/g, '');
  return LEVEL_MAP[norm] || null;
}

function inferLevels(title, hints = [], description = '') {
  const found = new Set();

  for (const h of hints) {
    const mapped = normalizeLevelToken(h);
    if (mapped) found.add(mapped);
  }

  const hintText = normalizeText([title, ...(Array.isArray(hints) ? hints : [])].join(' '));

  if (/\b(estagio|estagiario|estagiaria|intern|internship|trainee|aprendiz)\b/.test(hintText)) {
    found.add('estagio');
  }
  if (/\b(junior|jr|entry-level|entry level|iniciante|developer i|engineer i)\b/.test(hintText)) {
    found.add('junior');
  }
  if (/(?:\bpleno\b|\bjr\/pl\b|\bpl\/sr\b|\b(?:dev|desenvolvedor|analista|engenheiro)\w*\s+pl\b|\bmid-level\b|\bmid level\b|\bmiddle\b|\bintermediate\b|\bdeveloper ii\b|\bengineer ii\b)/.test(hintText)) {
    found.add('pleno');
  }
  if (/\b(senior|sr|especialista|specialist|staff|principal|tech\s*lead|techlead|lead|architect|arquiteto|head|coordenador|diretor|manager)\b/.test(hintText)) {
    found.add('senior');
  }

  if (found.size === 0 && description) {
    const descNorm = normalizeText(description.slice(0, 1200));
    if (/\b(estagio|estagiario|intern|internship)\b/.test(descNorm)) found.add('estagio');
    if (/\b(junior|jr)\b/.test(descNorm)) found.add('junior');
    if (/\bpleno\b/.test(descNorm)) found.add('pleno');
    if (/\b(5\+|6\+|7\+|8\+|10\+)\s*(anos|years)\b/.test(descNorm)) found.add('senior');
  }

  if (found.size === 0) {
    return ['geral'];
  }

  const order = ['estagio', 'junior', 'pleno', 'senior'];
  return order.filter((lvl) => found.has(lvl));
}

function inferWorkMode(explicitMode, textParts = []) {
  const exp = normalizeText(explicitMode);
  if (exp === 'remoto' || exp === 'remote' || exp === 'home_office') return 'remoto';
  if (exp === 'hibrido' || exp === 'hybrid') return 'hibrido';
  if (exp === 'presencial' || exp === 'on-site' || exp === 'onsite') return 'presencial';

  const combined = normalizeText(textParts.join(' '));
  if (/\b(100%\s*remoto|remoto|remote|home\s*office|teletrabalho|anywhere)\b/.test(combined)) {
    return 'remoto';
  }
  if (/\b(hibrido|hybrid)\b/.test(combined)) {
    return 'hibrido';
  }
  if (/\b(presencial|on-site|onsite)\b/.test(combined)) {
    return 'presencial';
  }
  return 'nao_informado';
}

function extractTechs(explicitTags = [], textParts = []) {
  const techs = [];
  const seen = new Set();

  function addTech(name) {
    const clean = String(name || '').trim();
    if (!clean || clean.length > 40) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      techs.push(clean);
    }
  }

  for (const tag of explicitTags) {
    if (!tag) continue;
    const raw = typeof tag === 'string' ? tag : tag.name || '';
    const cleaned = raw.replace(/^[^\w+#.]+/, '').trim();
    const normTag = normalizeText(cleaned);
    if (
      cleaned &&
      !/^(100%\s*remoto|remoto|remote|home\s*office|clt|pj|estagio|junior|pleno|senior|hibrido|presencial|verificada|externa|ingles|espanhol|programacao|desenvolvimento|pcd|afirmativa|efetivo|freelancer|temporario|contrato|alocacao|startup|consultoria|all|dev|tech)$/i.test(
        normTag
      )
    ) {
      addTech(cleaned);
    }
  }

  const combined = textParts.join(' ').slice(0, 2000);
  for (const tp of TECH_PATTERNS) {
    if (tp.regex.test(combined)) {
      addTech(tp.name);
    }
  }

  return techs.slice(0, 12);
}

function parseDateSafe(input, opts = {}) {
  if (!input && input !== 0) return null;

  if (typeof input === 'number' && Number.isFinite(input)) {
    const ms = input < 1e12 ? input * 1000 : input;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  const str = String(input).trim();
  if (!str) return null;

  if (/^\d{10,13}$/.test(str)) {
    return parseDateSafe(Number(str));
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const d = new Date(`${str}T12:00:00.000Z`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  if (opts.meuPadrinhoMode) {
    const hasTz = /(Z|[+-]\d{2}:?\d{2})$/i.test(str);
    const isoBase = str.includes('T') ? str : str.replace(' ', 'T');
    if (hasTz) {
      const d = new Date(isoBase);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    const suffix = opts.meuPadrinhoMode === 'detail' ? 'Z' : '-03:00';
    let d = new Date(`${isoBase}${suffix}`);
    if (Number.isNaN(d.getTime())) return null;
    if (d.getTime() > Date.now() + 15 * 60 * 1000) {
      d = new Date(d.getTime() - 3 * 3600 * 1000);
    }
    return d.toISOString();
  }

  const hasTz = /(Z|[+-]\d{2}:?\d{2})$/i.test(str);
  const candidate = !hasTz && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(str)
    ? `${str.replace(' ', 'T')}Z`
    : str;

  const d = new Date(candidate);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function detectPlatformFromUrl(rawUrl, fallback = 'Web') {
  const lower = String(rawUrl || '').toLowerCase();
  if (lower.includes('linkedin.com')) return 'LinkedIn';
  if (lower.includes('gupy.io')) return 'Gupy';
  if (lower.includes('solides.com.br') || lower.includes('solides.jobs')) return 'Solides';
  if (lower.includes('greenhouse.io')) return 'Greenhouse';
  if (lower.includes('lever.co')) return 'Lever';
  if (lower.includes('vagas.com.br')) return 'Vagas.com';
  if (lower.includes('infojobs.com.br')) return 'InfoJobs';
  if (lower.includes('indeed.com')) return 'Indeed';
  if (lower.includes('programathor.com.br')) return 'ProgramaThor';
  if (lower.includes('remotar.com.br')) return 'Remotar';
  if (lower.includes('trampos.co')) return 'Trampos';
  if (lower.includes('github.com')) return 'GitHub';
  return fallback;
}

function isRemoteEnEligibleForBrazil(locationStr) {
  const norm = normalizeText(locationStr);
  if (!norm) return true;
  if (
    /\b(brazil|brasil|latam|latin america|south america|americas|worldwide|anywhere|global|remote|all)\b/.test(
      norm
    )
  ) {
    return true;
  }
  if (
    /\b(us only|usa only|united states|u\.s\.|canada|uk only|united kingdom|europe|eu only|emea|apac|germany|deutschland|berlin|munich|france|spain|india|australia|philippines|japan|singapore|china|north america)\b/.test(
      norm
    )
  ) {
    return false;
  }
  return true;
}

function normalizeJob(fields) {
  const url = fields.url || fields.sourceUrl || '';
  const canonicalUrl = canonicalizeUrl(fields.applyUrl || url) || canonicalizeUrl(url);
  const canonicalId =
    buildCanonicalId({
      canonicalUrl,
      url: fields.applyUrl || url,
      source: fields.source,
      sourceId: fields.sourceId,
      nano_id: fields.nano_id
    }) || `${fields.source}:${fields.sourceId}`;

  const legacyIds = [];
  if (fields.nano_id) legacyIds.push(String(fields.nano_id));
  if (canonicalId && !legacyIds.includes(canonicalId)) legacyIds.push(canonicalId);

  const levels = Array.isArray(fields.levels) && fields.levels.length > 0 ? fields.levels : ['geral'];
  const levelDisplayMap = {
    estagio: 'Estágio',
    junior: 'Júnior',
    pleno: 'Pleno',
    senior: 'Sênior',
    geral: 'Geral'
  };
  const nivelText = levels.map((l) => levelDisplayMap[l] || l).join(' / ');
  const workMode = fields.workMode || 'nao_informado';
  const techs = Array.isArray(fields.techs) ? fields.techs : [];
  const techText = techs.join('; ');
  const publishedAt = fields.publishedAt || null;
  const snippet = sanitizeSourceDashes(fields.descriptionSnippet || '');
  const nanoIdCompat = fields.nano_id || canonicalId;
  const title = sanitizeSourceDashes(fields.title || 'Vaga em Tecnologia');
  const company = sanitizeSourceDashes(fields.company || 'Empresa Confidencial');
  const location = sanitizeSourceDashes(fields.location || (workMode === 'remoto' ? 'Remoto' : 'Brasil'));
  const salary = fields.salary ? sanitizeSourceDashes(fields.salary) : null;
  const applyEmail = fields.applyEmail || null;
  const applySubject = fields.applySubject ? sanitizeSourceDashes(fields.applySubject) : null;
  const applyContact = fields.applyContact || applyEmail || null;

  return {
    id: `${fields.source}:${fields.sourceId}`,
    sourceId: String(fields.sourceId),
    canonicalId,
    canonicalUrl,
    legacyIds,
    source: fields.source,
    sourceRepo: fields.sourceRepo || null,
    sourceLabel: fields.sourceLabel || SOURCES[fields.source]?.label || fields.source,
    language: fields.language || 'pt',
    title,
    company,
    level: levels[0] || 'geral',
    levels,
    workMode,
    isRemote: workMode === 'remoto',
    location,
    salary,
    techs,
    url,
    applyUrl: fields.applyUrl || null,
    sourceUrl: fields.sourceUrl || null,
    applyEmail,
    applySubject,
    applyContact,
    hasDirectEmail: Boolean(applyEmail || applyContact),
    isCorporateEmail: Boolean(fields.isCorporateEmail),
    platform: fields.platform || detectPlatformFromUrl(fields.applyUrl || url, fields.sourceLabel),
    publishedAt,
    createdAt: publishedAt,
    expiresAt: fields.expiresAt || null,
    descriptionSnippet: snippet,
    highDemand: Boolean(fields.highDemand),

    // Backward-compatible legacy fields
    nano_id: nanoIdCompat,
    titulo_vaga: title,
    nome_empresa: company,
    nivel_vaga: nivelText,
    nivel: nivelText,
    cargo: fields.cargo || '',
    forma_trabalho: workMode,
    local: location,
    salario: salary,
    plataforma: fields.platform || detectPlatformFromUrl(fields.applyUrl || url, fields.sourceLabel),
    link_vaga: fields.applyUrl || url,
    requisitos_tecnicos: techText,
    descricao_vaga: snippet,
    alto_indice_candidaturas: Boolean(fields.highDemand),
    vaga_encerrada: false
  };
}

async function cachedHttpGet(cacheKey, ttlMs, requestFn) {
  const cached = sourceCache.get(cacheKey);
  if (cached) return cached;
  const data = await requestFn();
  sourceCache.set(cacheKey, data, ttlMs);
  return data;
}

function getEnabledSourceList(options = {}) {
  const rawSources = options.sources ?? options.enabledSources;
  const includeRemoteEn = options.includeRemoteEn;

  const allIds = Object.keys(SOURCES);
  let selected = new Set();
  let explicitRemoteGroup = false;

  if (!rawSources || (Array.isArray(rawSources) && rawSources.length === 0)) {
    for (const id of allIds) {
      if (SOURCES[id].defaultEnabled) selected.add(id);
    }
  } else {
    const list = Array.isArray(rawSources)
      ? rawSources
      : String(rawSources)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);

    for (const raw of list) {
      const token = raw.toLowerCase();
      if (token === 'all' || token === 'todos') {
        for (const id of allIds) {
          if (SOURCES[id].defaultEnabled) selected.add(id);
        }
      } else if (token === 'br' || token === 'brasil') {
        for (const id of allIds) {
          if (SOURCES[id].language === 'pt' && SOURCES[id].defaultEnabled) selected.add(id);
        }
      } else if (token === 'remote_en' || token === 'en' || token === 'gringa') {
        explicitRemoteGroup = true;
        for (const id of allIds) {
          if (SOURCES[id].category === 'remote_en' && SOURCES[id].defaultEnabled) selected.add(id);
        }
      } else if (SOURCES[token]) {
        selected.add(token);
      } else if (token.startsWith('github:')) {
        selected.add('github');
      }
    }
  }

  if (includeRemoteEn === false && !options.forceRemoteEn && !explicitRemoteGroup) {
    for (const id of [...selected]) {
      if (SOURCES[id]?.category === 'remote_en') {
        selected.delete(id);
      }
    }
  }

  return [...selected];
}

// =========================================================================
// Source 1: Meu Padrinho (page=0 only, strict rate-limit + detail caching)
// =========================================================================

async function fetchMeuPadrinhoRawList(options = {}) {
  const params = new URLSearchParams();
  const levels = Array.isArray(options.levels)
    ? options.levels
    : options.level
    ? [options.level]
    : [];

  const validLevels = new Set([
    'estagio',
    'junior',
    'pleno',
    'senior',
    'especialista',
    'staff',
    'coordenador',
    'techlead',
    'diretor'
  ]);
  for (const lvl of levels) {
    const norm = normalizeText(lvl);
    if (validLevels.has(norm)) {
      params.append('niveis', norm);
    }
  }

  if (options.termoBusca) {
    params.append('termoBusca', String(options.termoBusca).trim());
  }
  if (options.formaTrabalho && ['remoto', 'hibrido', 'presencial'].includes(options.formaTrabalho)) {
    params.append('formasTrabalho', options.formaTrabalho);
  }
  params.append('page', '0');

  const queryStr = params.toString();
  const cacheKey = `mp:list:${queryStr}`;
  const cached = sourceCache.get(cacheKey);
  if (cached) return cached;

  if (Date.now() < meuPadrinhoRateLimitedUntil) {
    return [];
  }

  try {
    const res = await axios.get(`${MEUPADRINHO_API}/vagas?${queryStr}`, {
      timeout: 8500,
      validateStatus: () => true,
      headers: { 'User-Agent': USER_AGENT }
    });

    if (res.status === 429) {
      meuPadrinhoRateLimitedUntil = Date.now() + MEUPADRINHO_429_COOLDOWN_MS;
      console.warn('[JobSources] Meu Padrinho rate limit (429). Pausando por 8 minutos.');
      return [];
    }

    if (res.status !== 200 || !res.data) {
      return [];
    }

    const vagas = Array.isArray(res.data.vagas) ? res.data.vagas : [];
    const openOnly = vagas.filter((v) => v && !v.vaga_encerrada);
    sourceCache.set(cacheKey, openOnly, MEUPADRINHO_LIST_TTL_MS);
    return openOnly;
  } catch (err) {
    console.warn('[JobSources] Erro em Meu Padrinho list:', err.message);
    return [];
  }
}

async function fetchMeuPadrinhoDetail(nanoId) {
  if (!nanoId) return null;
  const cached = meuPadrinhoDetailCache.get(nanoId);
  if (cached) return cached;

  if (Date.now() < meuPadrinhoRateLimitedUntil) {
    return null;
  }

  const now = Date.now();
  const waitMs = meuPadrinhoNextDetailAt - now;
  meuPadrinhoNextDetailAt = Math.max(now, meuPadrinhoNextDetailAt) + MEUPADRINHO_DETAIL_GAP_MS;
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }

  try {
    const res = await axios.get(`${MEUPADRINHO_API}/vagas/${encodeURIComponent(nanoId)}`, {
      timeout: 8000,
      validateStatus: () => true,
      headers: { 'User-Agent': USER_AGENT }
    });

    if (res.status === 429) {
      meuPadrinhoRateLimitedUntil = Date.now() + MEUPADRINHO_429_COOLDOWN_MS;
      console.warn('[JobSources] Meu Padrinho detail rate limit (429). Pausando por 8 minutos.');
      return null;
    }

    if (res.status !== 200 || !res.data) {
      return null;
    }

    const data = res.data;
    if (data.vaga_encerrada) {
      meuPadrinhoDetailCache.set(nanoId, { ...data, _closed: true }, MEUPADRINHO_DETAIL_TTL_MS);
      return null;
    }

    meuPadrinhoDetailCache.set(nanoId, data, MEUPADRINHO_DETAIL_TTL_MS);
    return data;
  } catch {
    return null;
  }
}

function normalizeMeuPadrinhoItem(raw, detail = null) {
  const merged = detail ? { ...raw, ...detail } : raw;
  const publishedAt =
    parseDateSafe(raw?.horario_registro, { meuPadrinhoMode: 'list' }) ||
    parseDateSafe(detail?.horario_registro, { meuPadrinhoMode: 'detail' });

  const fallbackPageUrl = `https://meupadrinho.com.br/vagas/${merged.slug || merged.nano_id}`;
  const linkUrl = merged.link_vaga || merged.link_plataforma_publicado || fallbackPageUrl;
  const techList = merged.requisitos_tecnicos
    ? String(merged.requisitos_tecnicos)
        .split(';')
        .map((t) => t.trim())
        .filter(Boolean)
    : [];

  const title = merged.titulo_vaga || 'Vaga em Tecnologia';
  const desc = merged.descricao_vaga || '';
  const workMode = inferWorkMode(merged.forma_trabalho, [title, merged.local || '']);
  const levels = inferLevels(title, [merged.nivel_vaga || merged.nivel || ''], desc);
  const emailInfo = extractEmailSafe(`${linkUrl} ${desc}`);

  return normalizeJob({
    source: 'meupadrinho',
    sourceId: merged.nano_id,
    nano_id: merged.nano_id,
    sourceLabel: 'Meu Padrinho',
    language: 'pt',
    title,
    company: merged.nome_empresa || merged.empresa_nome || 'Empresa Confidencial',
    levels,
    cargo: merged.cargo || '',
    workMode,
    location: merged.local || (workMode === 'remoto' ? 'Remoto' : 'Brasil'),
    salary: merged.salario || null,
    techs: techList.length > 0 ? techList : extractTechs([], [title, desc]),
    url: linkUrl,
    sourceUrl: fallbackPageUrl,
    applyEmail: emailInfo.applyEmail,
    applySubject: emailInfo.applySubject,
    isCorporateEmail: emailInfo.isCorporateEmail,
    platform: merged.plataforma || detectPlatformFromUrl(linkUrl, 'Meu Padrinho'),
    publishedAt,
    descriptionSnippet: cleanSnippet(desc),
    highDemand: Boolean(merged.alto_indice_candidaturas)
  });
}

async function fetchMeuPadrinhoJobs(options = {}) {
  const rawList = await fetchMeuPadrinhoRawList(options);
  if (rawList.length === 0) return [];

  const skipSeenIds = options.skipSeenIds instanceof Set ? options.skipSeenIds : null;
  const resolveDetails = options.resolveDetails !== false;
  const maxDetails = Number(options.maxMeuPadrinhoDetails) > 0 ? Number(options.maxMeuPadrinhoDetails) : 8;

  const jobs = [];
  let detailsFetched = 0;

  const maxAgeDays = Number(options.maxAgeDays) > 0 ? Number(options.maxAgeDays) : 0;
  const maxAgeMs = maxAgeDays > 0 ? maxAgeDays * 24 * 60 * 60 * 1000 : 0;

  for (const raw of rawList) {
    if (!raw || raw.vaga_encerrada) continue;

    if (maxAgeMs > 0 && raw.horario_registro) {
      const iso = parseDateSafe(raw.horario_registro, { meuPadrinhoMode: 'list' });
      if (iso && Date.now() - new Date(iso).getTime() > maxAgeMs) {
        continue;
      }
    }

    if (skipSeenIds && skipSeenIds.has(raw.nano_id)) {
      jobs.push(normalizeMeuPadrinhoItem(raw, null));
      continue;
    }

    let detail = meuPadrinhoDetailCache.get(raw.nano_id);
    if (detail && detail._closed) {
      continue;
    }

    if (!detail && resolveDetails && detailsFetched < maxDetails && Date.now() >= meuPadrinhoRateLimitedUntil) {
      detail = await fetchMeuPadrinhoDetail(raw.nano_id);
      detailsFetched += 1;
      if (!detail && meuPadrinhoDetailCache.get(raw.nano_id)?._closed) {
        continue;
      }
    }

    jobs.push(normalizeMeuPadrinhoItem(raw, detail));
  }

  return jobs;
}

// =========================================================================
// Source 2: Brazilian GitHub Issues Job Boards
// =========================================================================

function extractGitHubApplyUrl(body) {
  if (!body) return null;
  const atsRegex =
    /https?:\/\/(?:[\w-]+\.)?(?:gupy\.io\/job[s]?\/[^\s)>\]"']+|vagas\.solides\.com\.br\/vaga\/\d+[^\s)>\]"']*|(?:[\w-]+\.)?linkedin\.com\/jobs\/view\/[^\s)>\]"']+|(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/[^/\s]+\/jobs\/\d+[^\s)>\]"']*|jobs(?:\.eu)?\.lever\.co\/[^/\s]+\/[a-f0-9-]{8,}[^\s)>\]"']*|vagas\.com\.br\/vagas\/v\d+[^\s)>\]"']*)/gi;
  const m = String(body).match(atsRegex);
  return m ? m[0].replace(/[.,;!?]+$/, '') : null;
}

function inferGitHubCompany(title, body, userLogin) {
  const titleMatch =
    String(title || '').match(/\b(?:na|at|no|em)\s+([^|[\]\-()]+?)(?:\s*(?:\[|\(|$|\|))/i) ||
    String(title || '').match(/@\s*([A-Za-z0-9._\s&-]{2,40})/);
  if (titleMatch && titleMatch[1].trim().length >= 2) {
    return titleMatch[1].trim();
  }
  const bodyMatch = String(body || '').match(
    /(?:empresa|company|sobre a)\s*[:\-]\s*([^\n\r]{2,50})/i
  );
  if (bodyMatch) {
    return bodyMatch[1].replace(/[*_#]/g, '').trim();
  }
  return userLogin || 'Comunidade GitHub';
}

function inferGitHubLocation(title, labels, workMode) {
  const bracketMatches = [...String(title || '').matchAll(/\[([^\]]+)\]/g)].map((m) => m[1].trim());
  for (const tag of bracketMatches) {
    const norm = normalizeText(tag);
    if (
      !['remoto', 'remote', 'home office', 'clt', 'pj', 'estagio', 'junior', 'pleno', 'senior', 'vaga', 'presencial', 'hibrido'].includes(norm)
    ) {
      return tag;
    }
  }
  if (workMode === 'remoto') return 'Remoto';
  const locLabel = labels.find((l) => /\b(sp|rj|mg|pr|rs|sc|ba|ce|df|sorocaba|sao paulo|campinas|remoto)\b/i.test(l));
  return locLabel || 'Brasil';
}

function extractSalaryFromText(text) {
  const m = String(text || '').match(/R\$\s?[\d.,]+(?:\s*(?:a|ate|-)\s*R?\$?\s?[\d.,]+)?/i);
  return m ? m[0].trim() : null;
}

async function fetchGitHubRepoIssues(repo) {
  const token = process.env.GITHUB_TOKEN || '';
  const ttl = token ? GITHUB_TTL_AUTH_MS : GITHUB_TTL_NO_AUTH_MS;
  const cacheKey = `gh:${repo}`;
  const cached = sourceCache.get(cacheKey);
  if (cached) return cached;

  if (Date.now() < githubRateLimitedUntil) {
    return [];
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'vaguinhas-zap-bot'
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const res = await axios.get(
      `https://api.github.com/repos/${repo}/issues?state=open&per_page=15&sort=created&direction=desc`,
      {
        timeout: 8000,
        validateStatus: () => true,
        headers
      }
    );

    const remaining = Number(res.headers?.['x-ratelimit-remaining']);
    const resetSec = Number(res.headers?.['x-ratelimit-reset']);
    if ((res.status === 403 || res.status === 429) && remaining === 0 && resetSec) {
      githubRateLimitedUntil = resetSec * 1000;
      console.warn('[JobSources] GitHub API rate limit atingido. Aguardando reset.');
      return [];
    }

    if (res.status !== 200 || !Array.isArray(res.data)) {
      return [];
    }

    const issues = res.data.filter((item) => item && !item.pull_request && item.state === 'open');
    sourceCache.set(cacheKey, issues, ttl);
    return issues;
  } catch (err) {
    console.warn(`[JobSources] Erro GitHub ${repo}:`, err.message);
    return [];
  }
}

async function fetchGitHubJobs(options = {}) {
  const customRepos = [];
  if (Array.isArray(options.sources || options.enabledSources)) {
    for (const s of options.sources || options.enabledSources) {
      if (String(s).startsWith('github:')) {
        customRepos.push(String(s).slice(7));
      }
    }
  }
  const repos = customRepos.length > 0 ? customRepos : GITHUB_REPOS;

  const results = [];
  const concurrency = 3;
  let idx = 0;

  async function worker() {
    while (idx < repos.length) {
      const repo = repos[idx++];
      const issues = await fetchGitHubRepoIssues(repo);
      for (const issue of issues) {
        const labels = (issue.labels || []).map((l) => l.name).filter(Boolean);
        const body = issue.body || '';
        const title = issue.title || 'Vaga Tech';
        const workMode = inferWorkMode(null, [title, ...labels, body.slice(0, 600)]);
        const levels = inferLevels(title, labels, body);
        const location = inferGitHubLocation(title, labels, workMode);
        const applyUrl = extractGitHubApplyUrl(body);
        const techs = extractTechs(labels, [title, body, repo]);
        const salary = extractSalaryFromText(body);
        const emailInfo = extractEmailSafe(body);

        results.push(
          normalizeJob({
            source: 'github',
            sourceRepo: repo,
            sourceId: `${repo}#${issue.number}`,
            sourceLabel: `GitHub (${repo})`,
            language: 'pt',
            title,
            company: inferGitHubCompany(title, body, issue.user?.login),
            levels,
            workMode,
            location,
            salary,
            techs,
            url: issue.html_url,
            applyUrl,
            sourceUrl: issue.html_url,
            applyEmail: emailInfo.applyEmail,
            applySubject: emailInfo.applySubject,
            isCorporateEmail: emailInfo.isCorporateEmail,
            platform: applyUrl ? detectPlatformFromUrl(applyUrl, 'GitHub') : 'GitHub',
            publishedAt: parseDateSafe(issue.created_at),
            descriptionSnippet: cleanSnippet(body)
          })
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, repos.length) }, () => worker()));
  return results;
}

// =========================================================================
// Source 3: Remotar API
// =========================================================================

async function fetchRemotarJobs(options = {}) {
  const search = options.termoBusca ? `&search=${encodeURIComponent(options.termoBusca)}` : '';
  const url = `https://api.remotar.com.br/jobs?page=1&limit=25&categoryId=13${search}`;

  try {
    const items = await cachedHttpGet(`remotar:${url}`, BOARD_CACHE_TTL_MS, async () => {
      const res = await axios.get(url, {
        timeout: 8500,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      if (res.status !== 200) return [];
      return Array.isArray(res.data?.data) ? res.data.data : [];
    });

    const nowMs = Date.now();
    return items
      .filter((item) => {
        if (!item || !item.active || item.expired) return false;
        if (item.expiresAt) {
          const exp = new Date(item.expiresAt).getTime();
          if (!Number.isNaN(exp) && exp < nowMs) return false;
        }
        return true;
      })
      .map((item) => {
        const tagNames = (item.jobTags || []).map((t) => t?.tag?.name).filter(Boolean);
        const catNames = (item.jobCategories || []).map((c) => c?.category?.name).filter(Boolean);
        const workMode = inferWorkMode(item.type, [item.title, ...tagNames]);
        const levels = inferLevels(item.title, [...tagNames, ...catNames], item.description || '');
        const techs = extractTechs([...tagNames, ...catNames], [item.title, item.description || '']);
        const locParts = [item.city, item.state, item.country].filter(Boolean);
        const location = locParts.length > 0 ? locParts.join(' - ') : workMode === 'remoto' ? 'Remoto' : 'Brasil';

        let salary = null;
        if (item.jobSalary && (item.jobSalary.from || item.jobSalary.to)) {
          const cur = item.jobSalary.currency || 'R$';
          salary = [item.jobSalary.from, item.jobSalary.to].filter(Boolean).join(' - ');
          if (salary) salary = `${cur} ${salary}`;
        }

        const rawExt = String(item.externalLink || '');
        const emailInfo = extractEmailSafe(`${rawExt} ${item.description || ''}`);
        const destUrl =
          rawExt && !rawExt.startsWith('mailto:')
            ? rawExt
            : `https://remotar.com.br/job/${item.id}`;
        return normalizeJob({
          source: 'remotar',
          sourceId: item.id,
          sourceLabel: 'Remotar',
          language: 'pt',
          title: item.title,
          company: item.companyDisplayName || item.company?.name || 'Empresa Confidencial',
          levels,
          workMode,
          location,
          salary,
          techs,
          url: destUrl,
          sourceUrl: `https://remotar.com.br/job/${item.id}`,
          applyEmail: emailInfo.applyEmail,
          applySubject: emailInfo.applySubject,
          isCorporateEmail: emailInfo.isCorporateEmail,
          platform: detectPlatformFromUrl(destUrl, 'Remotar'),
          publishedAt: parseDateSafe(item.createdAt),
          expiresAt: parseDateSafe(item.expiresAt),
          descriptionSnippet: cleanSnippet(item.subtitle || item.description || '')
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro Remotar:', err.message);
    return [];
  }
}

// =========================================================================
// Source 4: Solides API v3
// =========================================================================

function extractSolidesUrl(item) {
  const idStr = String(item?.id || '').trim();
  if (/^\d+$/.test(idStr)) {
    return `https://vagas.solides.com.br/vaga/${idStr}`;
  }

  const publishers = item?.publishers;
  if (publishers && typeof publishers === 'object') {
    const entries = Array.isArray(publishers) ? publishers : Object.values(publishers);
    for (const entry of entries) {
      const candidate = entry?.redirectUrl || entry?.url;
      if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim())) {
        return candidate.trim();
      }
    }
  }

  return null;
}

async function fetchSolidesJobs(options = {}) {
  const levelsFilter = Array.isArray(options.levels) ? options.levels : [];
  const queries = options.termoBusca
    ? [String(options.termoBusca).trim()]
    : levelsFilter.includes('estagio')
    ? ['desenvolvedor', 'estagio ti']
    : ['desenvolvedor'];

  const allItems = [];
  const seenIds = new Set();

  for (const q of queries) {
    const url = `https://apigw.solides.com.br/jobs/v3/portal-vacancies?page=1&take=20&title=${encodeURIComponent(q)}`;
    try {
      const items = await cachedHttpGet(`solides:${q}`, BOARD_CACHE_TTL_MS, async () => {
        const res = await axios.get(url, {
          timeout: 8500,
          validateStatus: () => true,
          headers: { 'User-Agent': USER_AGENT }
        });
        if (res.status !== 200) return [];
        const data = res.data?.data?.data || res.data?.data || [];
        return Array.isArray(data) ? data : [];
      });

      for (const item of items) {
        if (!item || !item.id || seenIds.has(item.id)) continue;
        if (item.currentState && item.currentState !== 'em_andamento') continue;
        seenIds.add(item.id);
        allItems.push(item);
      }
    } catch (err) {
      console.warn(`[JobSources] Erro Solides (${q}):`, err.message);
    }
  }

  return allItems
    .filter((item) => {
      if (!extractSolidesUrl(item)) return false;
      return TECH_KEYWORDS_FALLBACK.test(
        `${item.title || ''} ${(item.occupationAreas || []).map((a) => a.name).join(' ')}`
      );
    })
    .map((item) => {
      const seniorityNames = (item.seniority || []).map((s) => s.name).filter(Boolean);
      const contractNames = (item.recruitmentContractType || []).map((c) => c.name).filter(Boolean);
      const skillNames = (item.hardSkills || []).map((h) => h.name).filter(Boolean);
      const workMode = item.homeOffice
        ? 'remoto'
        : inferWorkMode(item.jobType, [item.title, item.description || '']);
      const levels = inferLevels(item.title, [...seniorityNames, ...contractNames], item.description || '');
      const locParts = [item.city?.name, item.state?.code].filter(Boolean);
      const location =
        locParts.length > 0 ? locParts.join(' - ') : workMode === 'remoto' ? 'Remoto' : 'Brasil';

      let salary = null;
      if (item.salary && (item.salary.initialRange > 0 || item.salary.finalRange > 0)) {
        const parts = [item.salary.initialRange, item.salary.finalRange].filter((n) => n > 0);
        if (parts.length > 0) salary = `R$ ${parts.join(' - ')}`;
      }

      const canonicalPortalUrl = extractSolidesUrl(item);
      const emailInfo = extractEmailSafe(item.description || '');
      return normalizeJob({
        source: 'solides',
        sourceId: item.id,
        sourceLabel: 'Solides',
        language: 'pt',
        title: item.title,
        company: item.companyName || 'Empresa Confidencial',
        levels,
        workMode,
        location,
        salary,
        techs: extractTechs(skillNames, [item.title, item.description || '']),
        url: canonicalPortalUrl,
        sourceUrl: canonicalPortalUrl,
        applyEmail: emailInfo.applyEmail,
        applySubject: emailInfo.applySubject,
        isCorporateEmail: emailInfo.isCorporateEmail,
        platform: detectPlatformFromUrl(canonicalPortalUrl, 'Solides'),
        publishedAt: parseDateSafe(item.createdAt),
        descriptionSnippet: cleanSnippet(item.description || '')
      });
    });
}

// =========================================================================
// Source 5: Gupy Portal SSR (__NEXT_DATA__)
// =========================================================================

async function fetchGupyJobs(options = {}) {
  const term = options.termoBusca ? String(options.termoBusca).trim() : 'desenvolvedor';
  const remoteOnly = options.formaTrabalho === 'remoto' || options.locationFilter === 'remoto';
  const workplaceQuery = remoteOnly ? '&workplaceTypes[]=remote' : '';
  const url = `https://portal.gupy.io/job-search/term=${encodeURIComponent(term)}${workplaceQuery}`;

  try {
    const items = await cachedHttpGet(`gupy:${term}:${remoteOnly}`, BOARD_CACHE_TTL_MS, async () => {
      const res = await axios.get(url, {
        timeout: 9000,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      if (res.status !== 200 || typeof res.data !== 'string') return [];
      const m = res.data.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (!m) return [];
      try {
        const json = JSON.parse(m[1]);
        const list = json?.props?.pageProps?.initialJobList?.data;
        return Array.isArray(list) ? list : [];
      } catch {
        return [];
      }
    });

    const nowMs = Date.now();
    return items
      .filter((item) => {
        if (!item || !item.id || !item.jobUrl) return false;
        if (item.applicationDeadline) {
          const dl = new Date(item.applicationDeadline).getTime();
          if (!Number.isNaN(dl) && dl < nowMs) return false;
        }
        return true;
      })
      .map((item) => {
        const workMode = inferWorkMode(item.workplaceType, [item.name, item.description || '']);
        const levels = inferLevels(item.name, [item.type || ''], item.description || '');
        const locParts = [item.city, item.state].filter(Boolean);
        const location =
          locParts.length > 0 ? locParts.join(' - ') : workMode === 'remoto' ? 'Remoto' : 'Brasil';

        const emailInfo = extractEmailSafe(item.description || '');
        return normalizeJob({
          source: 'gupy',
          sourceId: item.id,
          sourceLabel: 'Gupy',
          language: 'pt',
          title: item.name,
          company: item.careerPageName || 'Empresa Confidencial',
          levels,
          workMode,
          location,
          salary: null,
          techs: extractTechs([], [item.name, item.description || '']),
          url: item.jobUrl,
          sourceUrl: item.jobUrl,
          applyEmail: emailInfo.applyEmail,
          applySubject: emailInfo.applySubject,
          isCorporateEmail: emailInfo.isCorporateEmail,
          platform: 'Gupy',
          publishedAt: parseDateSafe(item.publishedDate),
          expiresAt: parseDateSafe(item.applicationDeadline),
          descriptionSnippet: cleanSnippet(item.description || '')
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro Gupy:', err.message);
    return [];
  }
}

// =========================================================================
// Source 6: ProgramaThor SSR
// =========================================================================

function parseProgramathorHtml(html) {
  const chunks = String(html || '').split('<div class="cell-list ');
  const parsed = [];

  for (let i = 1; i < chunks.length; i += 1) {
    const block = chunks[i];
    const linkMatch = block.match(/<a\s+href="(\/jobs\/(\d+)-[^"]+)"/i);
    const titleMatch = block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
    if (!linkMatch || !titleMatch) continue;

    const path = linkMatch[1];
    const id = linkMatch[2];
    const title = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim();

    const iconSectionMatch = block.match(/<div class=['"]cell-list-content-icon['"]>([\s\S]*?)<\/div>/i);
    const iconHtml = iconSectionMatch ? iconSectionMatch[1] : '';
    const iconSpans = [...iconHtml.matchAll(/<span>([\s\S]*?)<\/span>/gi)].map((m) =>
      decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '')).trim()
    );

    const company = iconSpans[0] || 'Empresa Confidencial';
    const locationRaw = iconSpans[1] || 'Brasil';
    const levelHint = iconSpans.find((s) => /est[aá]gio|j[uú]nior|pleno|s[eê]nior/i.test(s)) || '';
    const salaryHint = iconSpans.find((s) => /R\$/.test(s)) || null;

    const tags = [...block.matchAll(/<span class=['"]tag-list[^'"]*['"]>([\s\S]*?)<\/span>/gi)]
      .map((m) => decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '')).trim())
      .filter(Boolean);

    const workMode = inferWorkMode(null, [title, locationRaw, ...iconSpans]);
    const levels = inferLevels(title, [levelHint, ...iconSpans], '');

    parsed.push(
      normalizeJob({
        source: 'programathor',
        sourceId: id,
        sourceLabel: 'ProgramaThor',
        language: 'pt',
        title,
        company,
        levels,
        workMode,
        location: locationRaw,
        salary: salaryHint,
        techs: extractTechs(tags, [title]),
        url: `https://programathor.com.br${path}`,
        sourceUrl: `https://programathor.com.br${path}`,
        platform: 'ProgramaThor',
        publishedAt: null,
        descriptionSnippet: tags.length > 0 ? `Stack: ${tags.join(', ')}` : ''
      })
    );
  }

  return parsed;
}

async function fetchProgramathorJobs(options = {}) {
  const levelsFilter = Array.isArray(options.levels) ? options.levels : [];
  const urls = [];

  if (options.formaTrabalho === 'remoto' || options.locationFilter === 'remoto') {
    urls.push('https://programathor.com.br/jobs-city/remoto');
  } else {
    urls.push('https://programathor.com.br/jobs');
    if (levelsFilter.includes('estagio')) {
      urls.push('https://programathor.com.br/jobs?contract_type=Est%C3%A1gio');
    }
    if (levelsFilter.includes('junior')) {
      urls.push('https://programathor.com.br/jobs?expertise=J%C3%BAnior');
    }
  }

  const all = [];
  const seenIds = new Set();

  for (const url of urls) {
    try {
      const jobs = await cachedHttpGet(`pt:${url}`, PROGRAMATHOR_CACHE_TTL_MS, async () => {
        const res = await axios.get(url, {
          timeout: 8500,
          validateStatus: () => true,
          headers: { 'User-Agent': USER_AGENT }
        });
        if (res.status !== 200 || typeof res.data !== 'string') return [];
        return parseProgramathorHtml(res.data);
      });

      for (const j of jobs) {
        if (!seenIds.has(j.sourceId)) {
          seenIds.add(j.sourceId);
          all.push(j);
        }
      }
    } catch (err) {
      console.warn(`[JobSources] Erro ProgramaThor (${url}):`, err.message);
    }
  }

  return all;
}

// =========================================================================
// Source 7: Trampos API v2
// =========================================================================

async function fetchTramposJobs() {
  const url = 'https://trampos.co/api/v2/opportunities?per_page=25';
  try {
    const items = await cachedHttpGet('trampos:latest', BOARD_CACHE_TTL_MS, async () => {
      const res = await axios.get(url, {
        timeout: 8500,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      if (res.status !== 200) return [];
      return Array.isArray(res.data?.opportunities) ? res.data.opportunities : [];
    });

    return items
      .filter((item) => {
        if (!item || !item.id) return false;
        if (item.category_slug === 'ti') return true;
        return TECH_KEYWORDS_FALLBACK.test(`${item.name || ''} ${item.category_name || ''}`);
      })
      .map((item) => {
        const workMode = item.hybrid
          ? 'hibrido'
          : inferWorkMode(null, [item.name, item.type_name || '']);
        const levels = inferLevels(item.name, [item.type_slug || '', item.type_name || ''], '');
        const locParts = [item.city, item.state].filter(Boolean);
        const location = locParts.length > 0 ? locParts.join(' - ') : 'Brasil';
        const salary =
          item.salary && !/nao divulgada|não divulgada/i.test(item.salary) ? item.salary : null;
        const pageUrl = `https://trampos.co/oportunidades/${item.id}`;
        const destUrl = item.apply_url && item.apply_url.startsWith('http') ? item.apply_url : pageUrl;

        return normalizeJob({
          source: 'trampos',
          sourceId: item.id,
          sourceLabel: 'Trampos',
          language: 'pt',
          title: item.name,
          company: item.custom_company_name || item.company?.name || 'Empresa Confidencial',
          levels,
          workMode,
          location,
          salary,
          techs: extractTechs([], [item.name]),
          url: destUrl,
          sourceUrl: pageUrl,
          platform: detectPlatformFromUrl(destUrl, 'Trampos'),
          publishedAt: parseDateSafe(item.published_at),
          descriptionSnippet: item.category_name ? `Area: ${item.category_name}` : ''
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro Trampos:', err.message);
    return [];
  }
}

// =========================================================================
// Remote English Tech Sources (Jobicy, RemoteOK, Remotive, Himalayas, Arbeitnow)
// =========================================================================

async function fetchJobicyJobs() {
  const url = 'https://jobicy.com/api/v2/remote-jobs?count=40&geo=brazil&industry=dev';
  try {
    const items = await cachedHttpGet('jobicy:brazil:dev', BOARD_CACHE_TTL_MS, async () => {
      const res = await axios.get(url, {
        timeout: 8500,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      if (res.status !== 200) return [];
      return Array.isArray(res.data?.jobs) ? res.data.jobs : [];
    });

    return items
      .filter((item) => item && item.id && isRemoteEnEligibleForBrazil(item.jobGeo || ''))
      .map((item) => {
        const desc = item.jobExcerpt || item.jobDescription || '';
        const levels = inferLevels(item.jobTitle, [item.jobLevel || ''], desc);
        let salary = null;
        if (item.annualSalaryMin || item.annualSalaryMax) {
          const cur = item.salaryCurrency || 'USD';
          salary = `${cur} ${[item.annualSalaryMin, item.annualSalaryMax].filter(Boolean).join('-')}/yr`;
        }
        return normalizeJob({
          source: 'jobicy',
          sourceId: item.id,
          sourceLabel: 'Jobicy (Remote EN)',
          language: 'en',
          title: decodeHtmlEntities(item.jobTitle),
          company: decodeHtmlEntities(item.companyName || 'Remote Company'),
          levels,
          workMode: 'remoto',
          location: item.jobGeo || 'Remote (LATAM / Global)',
          salary,
          techs: extractTechs([], [item.jobTitle, desc]),
          url: item.url,
          sourceUrl: item.url,
          platform: 'Jobicy',
          publishedAt: parseDateSafe(item.pubDate),
          descriptionSnippet: cleanSnippet(desc)
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro Jobicy:', err.message);
    return [];
  }
}

async function fetchRemoteOkJobs() {
  const url = 'https://remoteok.com/api?tag=dev';
  try {
    const items = await cachedHttpGet('remoteok:dev', BOARD_CACHE_TTL_MS, async () => {
      const res = await axios.get(url, {
        timeout: 9000,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      if (res.status !== 200 || !Array.isArray(res.data)) return [];
      return res.data.filter((x) => x && !x.legal && x.id);
    });

    return items
      .filter((item) => isRemoteEnEligibleForBrazil(item.location || ''))
      .map((item) => {
        const tags = Array.isArray(item.tags) ? item.tags : [];
        const levels = inferLevels(item.position, tags, item.description || '');
        let salary = null;
        if (item.salary_min > 0 || item.salary_max > 0) {
          salary = `USD ${[item.salary_min, item.salary_max].filter((n) => n > 0).join('-')}/yr`;
        }
        const destUrl = item.url || item.apply_url;
        return normalizeJob({
          source: 'remoteok',
          sourceId: item.id,
          sourceLabel: 'RemoteOK (Remote EN)',
          language: 'en',
          title: item.position,
          company: item.company || 'Remote Company',
          levels,
          workMode: 'remoto',
          location: item.location || 'Remote (Worldwide)',
          salary,
          techs: extractTechs(tags, [item.position, item.description || '']),
          url: destUrl,
          sourceUrl: destUrl,
          platform: 'RemoteOK',
          publishedAt: parseDateSafe(item.date || item.epoch),
          descriptionSnippet: cleanSnippet(item.description || '')
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro RemoteOK:', err.message);
    return [];
  }
}

async function fetchRemotiveJobs() {
  try {
    const { fetchRemotiveRawItems } = require('./sources/sharedFeeds');
    const items = await fetchRemotiveRawItems();
    return items
      .filter((item) => item && item.id && isRemoteEnEligibleForBrazil(item.location || ''))
      .map((item) => {
        const tags = Array.isArray(item.tags) ? item.tags : [];
        const levels = inferLevels(item.title, tags, item.descriptionPlain || '');
        return normalizeJob({
          source: 'remotive',
          sourceId: item.id,
          sourceLabel: 'Remotive (Remote EN)',
          language: 'en',
          title: item.title,
          company: item.company || 'Remote Company',
          levels,
          workMode: 'remoto',
          location: item.location || 'Remote (Worldwide)',
          salary: item.salary || null,
          techs: extractTechs(tags, [item.title, item.descriptionPlain || '']),
          url: item.url,
          sourceUrl: item.url,
          platform: 'Remotive',
          publishedAt: parseDateSafe(item.pubDate),
          descriptionSnippet: cleanSnippet(item.descriptionPlain || '')
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro Remotive:', err.message);
    return [];
  }
}

async function fetchHimalayasJobs() {
  try {
    const { fetchHimalayasRawItems } = require('./sources/sharedFeeds');
    const items = await fetchHimalayasRawItems(2);
    return items
      .filter((item) => {
        if (!item || !item.url) return false;
        const cats = Array.isArray(item.categories) ? item.categories.join(' ') : '';
        if (!TECH_KEYWORDS_FALLBACK.test(`${item.title || ''} ${cats}`)) return false;
        const locs = Array.isArray(item.locationRestrictions) ? item.locationRestrictions : [];
        if (locs.length === 0) return true;
        return locs.some((l) => isRemoteEnEligibleForBrazil(l));
      })
      .map((item) => {
        const cats = Array.isArray(item.categories) ? item.categories : [];
        const seniority = Array.isArray(item.seniority) ? item.seniority : [];
        const levels = inferLevels(item.title, seniority, item.descriptionPlain || '');
        const locs = Array.isArray(item.locationRestrictions) ? item.locationRestrictions : [];
        const location = locs.length > 0 ? locs.join(', ') : 'Remote (Worldwide)';

        let salary = null;
        if (item.minSalary || item.maxSalary) {
          const cur = item.currency || 'USD';
          salary = `${cur} ${[item.minSalary, item.maxSalary].filter(Boolean).join('-')}`;
        }

        return normalizeJob({
          source: 'himalayas',
          sourceId: item.guid || item.url,
          sourceLabel: 'Himalayas (Remote EN)',
          language: 'en',
          title: item.title,
          company: item.company || 'Remote Company',
          levels,
          workMode: 'remoto',
          location,
          salary,
          techs: extractTechs(cats, [item.title, item.descriptionPlain || '']),
          url: item.url,
          sourceUrl: item.guid || item.url,
          platform: detectPlatformFromUrl(item.url, 'Himalayas'),
          publishedAt: parseDateSafe(item.pubDate),
          expiresAt: parseDateSafe(item.expiryDate),
          descriptionSnippet: cleanSnippet(item.descriptionPlain || '')
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro Himalayas:', err.message);
    return [];
  }
}

async function fetchArbeitnowJobs() {
  try {
    const { fetchArbeitnowRawItems } = require('./sources/sharedFeeds');
    const items = await fetchArbeitnowRawItems();
    return items
      .filter((item) => {
        if (!item || !item.remote || !item.url) return false;
        const title = String(item.title || '');
        if (/\((?:m\/w\/d|w\/m\/d|m\/f\/d)\)|werkstudent|entwickler/i.test(title)) {
          return false;
        }
        const tags = Array.isArray(item.tags) ? item.tags.join(' ') : '';
        if (!TECH_KEYWORDS_FALLBACK.test(`${title} ${tags}`)) return false;
        return isRemoteEnEligibleForBrazil(item.location || '');
      })
      .map((item) => {
        const tags = Array.isArray(item.tags) ? item.tags : [];
        const types = Array.isArray(item.jobTypes) ? item.jobTypes : [];
        const levels = inferLevels(item.title, [...tags, ...types], item.descriptionPlain || '');

        return normalizeJob({
          source: 'arbeitnow',
          sourceId: item.slug,
          sourceLabel: 'Arbeitnow (Remote EN)',
          language: 'en',
          title: item.title,
          company: item.company || 'Remote Company',
          levels,
          workMode: 'remoto',
          location: item.location || 'Remote',
          salary: null,
          techs: extractTechs(tags, [item.title, item.descriptionPlain || '']),
          url: item.url,
          sourceUrl: item.url,
          platform: 'Arbeitnow',
          publishedAt: parseDateSafe(item.createdAt),
          descriptionSnippet: cleanSnippet(item.descriptionPlain || '')
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro Arbeitnow:', err.message);
    return [];
  }
}

// =========================================================================
// Source 8: DevVagas JSON API (with direct mailto: extraction)
// =========================================================================

async function fetchDevVagasJobs() {
  const url = 'https://devvagas.com.br/api/jobs';
  try {
    const items = await cachedHttpGet('devvagas:latest', DEVVAGAS_CACHE_TTL_MS, async () => {
      const res = await axios.get(url, {
        timeout: 8500,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      if (res.status !== 200) return [];
      return Array.isArray(res.data?.jobs) ? res.data.jobs : [];
    });

    return items
      .filter((item) => item && item.id && item.title)
      .map((item) => {
        const rawSourceUrl = String(item.sourceUrl || '').trim();
        const isMailto = /^mailto:/i.test(rawSourceUrl);
        const emailInfo = extractEmailSafe(rawSourceUrl);
        const externalUrl = !isMailto && /^https?:\/\//i.test(rawSourceUrl) ? rawSourceUrl : 'https://devvagas.com.br';

        const tags = Array.isArray(item.tags) ? item.tags : [];
        const workMode = inferWorkMode(null, [item.title, item.location || '', item.region || '']);
        const levels = inferLevels(item.title, [item.level || ''], '');

        let salary = item.salary || null;
        if (!salary && (item.salaryMin || item.salaryMax)) {
          const range = [item.salaryMin, item.salaryMax].filter((n) => Number(n) > 0);
          if (range.length > 0) salary = `R$ ${range.join(' - ')}`;
        }

        return normalizeJob({
          source: 'devvagas',
          sourceId: item.id,
          sourceLabel: 'DevVagas',
          language: 'pt',
          title: item.title,
          company: item.company || 'Empresa Confidencial',
          levels,
          workMode,
          location: item.location || (workMode === 'remoto' ? 'Remoto' : 'Brasil'),
          salary,
          techs: extractTechs(tags, [item.title]),
          url: externalUrl,
          applyUrl: !isMailto && /^https?:\/\//i.test(rawSourceUrl) ? rawSourceUrl : null,
          sourceUrl: 'https://devvagas.com.br',
          applyEmail: emailInfo.applyEmail,
          applySubject: emailInfo.applySubject,
          isCorporateEmail: emailInfo.isCorporateEmail,
          platform: isMailto ? 'Email Direto (DevVagas)' : detectPlatformFromUrl(externalUrl, 'DevVagas'),
          publishedAt: parseDateSafe(item.createdAt),
          descriptionSnippet: [item.type, item.level, ...tags].filter(Boolean).join(' | ')
        });
      });
  } catch (err) {
    console.warn('[JobSources] Erro DevVagas:', err.message);
    return [];
  }
}

// =========================================================================
// Source 9: APInfo (latin1 HTML decoding + optional POST keyword search)
// =========================================================================

function getPublicBaseUrl() {
  return String(
    process.env.PUBLIC_BASE_URL ||
      process.env.RENDER_EXTERNAL_URL ||
      ''
  )
    .trim()
    .replace(/\/+$/, '');
}

function parseApInfoDate(infoDataStr) {
  const m = String(infoDataStr || '').match(/(\d{2})\/(\d{2})\/(\d{2,4})/);
  if (!m) return null;
  const dd = m[1];
  const mm = m[2];
  const yyyy = m[3].length === 2 ? `20${m[3]}` : m[3];
  const d = new Date(`${yyyy}-${mm}-${dd}T12:00:00.000-03:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseApInfoBoxes(html) {
  const boxes = String(html || '').split(/<div\s+class=["']box-vagas[^"']*["']>/i).slice(1);
  const jobs = [];

  for (const box of boxes) {
    const infoMatch = box.match(/<div\s+class=["']info-data["']>([\s\S]*?)<\/div>/i);
    const cargoMatch = box.match(/<div\s+class=["']cargo[^"']*["']>([\s\S]*?)<\/div>/i);
    const textoMatch = box.match(/<div\s+class=["']texto["']>([\s\S]*?)<\/div>/i);
    if (!cargoMatch) continue;

    const infoRaw = decodeHtmlEntities(stripHtmlToText(infoMatch?.[1] || '')).replace(/\s+/g, ' ').trim();
    const publishedAt = parseApInfoDate(infoRaw);
    const location = infoRaw.replace(/\s*-?\s*\d{2}\/\d{2}\/\d{2,4}.*$/, '').trim() || 'Brasil';

    const title = sanitizeSourceDashes(
      decodeHtmlEntities(String(cargoMatch[1] || '').replace(/<[^>]+>/g, ''))
        .replace(/\s+/g, ' ')
        .trim()
    );
    if (!title) continue;

    const textoHtml = (textoMatch?.[1] || box).replace(/<span[^>]*>\s*<\/span>/gi, '');
    const textoPlain = sanitizeSourceDashes(
      decodeHtmlEntities(stripHtmlToText(textoHtml.replace(/<br\s*\/?>|<\/p>/gi, '\n')))
        .replace(/\n{2,}/g, '\n')
        .trim()
    );

    const companyMatch = textoPlain.match(/Empresa\s*\.+:\s*([^\n\r]+)/i);
    const company = companyMatch ? companyMatch[1].trim() : 'Empresa via APInfo';

    const codeMatch =
      textoPlain.match(/C[oó]digo\s*\.+:\s*(\d+)/i) ||
      box.match(/codvaga=(\d+)/i);
    const codvaga = codeMatch ? codeMatch[1] : null;
    if (!codvaga) continue;

    if (!TECH_KEYWORDS_FALLBACK.test(`${title} ${textoPlain.slice(0, 600)}`)) {
      continue;
    }

    const workMode = inferWorkMode(null, [title, location, textoPlain.slice(0, 600)]);
    const levels = inferLevels(title, [], textoPlain);
    const emailInfo = extractEmailSafe(textoPlain);
    const salary = extractSalaryFromText(textoPlain);
    const publicBase = getPublicBaseUrl();
    const hasValidPublicBase = /^https?:\/\//i.test(publicBase);
    const bridgeUrl = hasValidPublicBase
      ? `${publicBase}/vaga/apinfo/${codvaga}`
      : 'https://www.apinfo.com/apinfo/inc/list4.cfm';
    const extLinks = (textoPlain.match(/https?:\/\/[^\s"'<>()]+/gi) || [])
      .map((u) => u.replace(/[.,;!?)]+$/, ''))
      .filter((u) => !/apinfo\.com/i.test(u));
    const applyUrl = extLinks[0] || bridgeUrl;

    jobs.push(
      normalizeJob({
        source: 'apinfo',
        sourceId: codvaga,
        sourceLabel: 'APInfo',
        language: 'pt',
        title,
        company,
        levels,
        workMode,
        location: workMode === 'remoto' && !/remoto/i.test(location) ? `${location} (Remoto)` : location,
        salary,
        techs: extractTechs([], [title, textoPlain]),
        url: bridgeUrl,
        applyUrl,
        sourceUrl: bridgeUrl,
        applyEmail: emailInfo.applyEmail,
        applySubject: emailInfo.applySubject,
        isCorporateEmail: emailInfo.isCorporateEmail,
        platform: 'APInfo',
        publishedAt,
        descriptionSnippet: cleanSnippet(textoPlain, 380)
      })
    );
  }

  return jobs;
}

async function fetchApInfoJobs(options = {}) {
  const termo = options.termoBusca ? String(options.termoBusca).trim() : '';
  const cacheKey = `apinfo:${termo || 'latest'}`;
  const cached = sourceCache.get(cacheKey);
  if (cached) return cached;

  try {
    const getRes = await axios.get('https://www.apinfo.com/apinfo/inc/list4.cfm', {
      timeout: 9000,
      responseType: 'arraybuffer',
      validateStatus: () => true,
      headers: { 'User-Agent': USER_AGENT }
    });
    if (getRes.status !== 200) return [];

    const htmlGet = Buffer.from(getRes.data).toString('latin1');
    let parsedJobs = parseApInfoBoxes(htmlGet);

    if (termo) {
      const pkeyMatch =
        htmlGet.match(/name=["']?pkey["']?[^>]*value=["']?([^"'\s>]+)/i) ||
        htmlGet.match(/value=["']?([^"'\s>]+)["']?[^>]*name=["']?pkey["']?/i);
      const cookies = (getRes.headers?.['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
      if (pkeyMatch && pkeyMatch[1]) {
        const body = `tcv=1&pag=1&keyw=${encodeURIComponent(termo)}&onde=1&andor=1&pkey=${encodeURIComponent(pkeyMatch[1])}`;
        const postRes = await axios.post('https://www.apinfo.com/apinfo/inc/list4.cfm', body, {
          timeout: 9000,
          responseType: 'arraybuffer',
          validateStatus: () => true,
          headers: {
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/x-www-form-urlencoded',
            ...(cookies ? { Cookie: cookies } : {})
          }
        });
        if (postRes.status === 200) {
          const postJobs = parseApInfoBoxes(Buffer.from(postRes.data).toString('latin1'));
          if (postJobs.length > 0) parsedJobs = postJobs;
        }
      }
    }

    sourceCache.set(cacheKey, parsedJobs, APINFO_CACHE_TTL_MS);
    return parsedJobs;
  } catch (err) {
    console.warn('[JobSources] Erro APInfo:', err.message);
    return [];
  }
}

// =========================================================================
// Source 10: Telegram Public Web Channels (t.me/s/<channel>)
// =========================================================================

async function fetchTelegramChannelPosts(channelObj, options = {}) {
  const username = channelObj.username;
  const cacheKey = `tg:${username}`;
  const cached = sourceCache.get(cacheKey);
  if (cached) return cached;

  try {
    const res = await axios.get(`https://t.me/s/${username}`, {
      timeout: 8500,
      validateStatus: () => true,
      headers: { 'User-Agent': USER_AGENT }
    });
    if (res.status !== 200 || typeof res.data !== 'string') return [];

    const parser = getDirectParser();
    const wraps = res.data.split('tgme_widget_message_wrap').slice(1);
    const jobs = [];

    for (const wrap of wraps) {
      const postMatch = wrap.match(/data-post="([^"]+)"/i);
      const timeMatch = wrap.match(/<time[^>]+datetime="([^"]+)"/i);
      const textMatch = wrap.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?:<div class="tgme_widget_message_footer|<div class="tgme_widget_message_inline|<\/div>)/i) ||
        wrap.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);

      if (!postMatch || !textMatch) continue;

      const dataPost = postMatch[1];
      const postId = dataPost.split('/')[1] || dataPost;
      const publishedAt = timeMatch ? timeMatch[1] : null;
      const rawHtml = textMatch[1]
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<i class="emoji"[^>]*><b>([^<]*)<\/b><\/i>/gi, '$1');

      const hrefLinks = [...wrap.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"/gi)]
        .map((m) => decodeHtmlEntities(m[1]))
        .filter((u) => !u.includes('t.me/'));

      const parsed = parser.parseChannelJobPost(rawHtml, {
        source: 'telegram',
        channel: username,
        channelCode: username,
        channelName: channelObj.label,
        sourceLabel: `Telegram (@${username})`,
        postId,
        publishedAt,
        permalink: `https://t.me/${dataPost}`,
        links: hrefLinks,
        language: channelObj.language,
        query: options.termoBusca || ''
      });

      if (parsed) {
        jobs.push(parsed);
      }
    }

    sourceCache.set(cacheKey, jobs, TELEGRAM_CACHE_TTL_MS);
    return jobs;
  } catch (err) {
    console.warn(`[JobSources] Erro Telegram (@${username}):`, err.message);
    return [];
  }
}

async function fetchTelegramJobs(options = {}) {
  const channels = TELEGRAM_CHANNELS.filter(
    (ch) => !(options.includeRemoteEn === false && ch.language === 'en')
  );
  const all = [];
  const concurrency = 3;
  let idx = 0;

  async function worker() {
    while (idx < channels.length) {
      const ch = channels[idx++];
      const posts = await fetchTelegramChannelPosts(ch, options);
      all.push(...posts);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, channels.length) }, () => worker()));
  return all;
}

async function fetchBrAtsJobs() {
  try {
    const { fetchAtsBucket } = require('./sources/atsBoards');
    const items = await fetchAtsBucket('br', { withGreenhouseContent: true });
    const out = [];

    for (const j of items) {
      if (!j || !j.id || !j.url) continue;
      const title = sanitizeSourceDashes(j.title || '');
      if (!title || TALENT_POOL_TITLE_REGEX.test(title)) continue;
      if (
        /\b(administrativ[oa]|financeir[oa]|contabil|juridic[oa]|recrutador|talent acquisition|people partner|sales|account executive|comercial)\b/i.test(
          title
        )
      ) {
        continue;
      }
      const loc = sanitizeSourceDashes(j.location || 'Brasil');
      if (
        !/\b(brazil|brasil|sao paulo|rio de janeiro|recife|curitiba|joao pessoa|belo horizonte|campinas|sorocaba|porto alegre|florianopolis|latam|latin america)\b/i.test(
          `${loc} ${j.descriptionPlain?.slice(0, 400) || ''}`
        )
      ) {
        continue;
      }
      const plain = j.descriptionPlain || '';
      if (!TECH_KEYWORDS_FALLBACK.test(`${title} ${j.department || ''} ${plain.slice(0, 600)}`)) continue;

      const workMode = j.isRemote ? 'remoto' : inferWorkMode(loc, [title, loc, plain.slice(0, 500)]);
      const levels = inferLevels(title, [j.department || ''], plain);
      const techs = extractTechs([j.department || ''], [title, plain]);
      out.push(
        normalizeJob({
          source: 'br_ats',
          sourceId: `${j.provider}:${j.org}:${j.id}`,
          sourceLabel: `${j.company} (${j.provider})`,
          language: 'pt',
          title,
          company: j.company,
          levels,
          workMode,
          location: loc,
          salary: j.salary || null,
          techs,
          url: j.url,
          applyUrl: j.url,
          platform: j.provider,
          publishedAt: parseDateSafe(j.publishedAt),
          dateFromUpdatedOnly: Boolean(j.dateFromUpdatedOnly),
          descriptionSnippet: cleanSnippet(plain)
        })
      );
    }
    return out;
  } catch (err) {
    console.warn('[JobSources] Erro ATS Direto BR:', err.message);
    return [];
  }
}

async function fetchWeWorkRemotelySourceJobs() {
  try {
    const { fetchWwrRawItems } = require('./sources/sharedFeeds');
    const items = await fetchWwrRawItems();
    const out = [];

    for (const item of items) {
      const { link, title, company, region, category, pubDate, descriptionPlain } = item;
      if (!link || !title || TALENT_POOL_TITLE_REGEX.test(title)) continue;
      if (!isRemoteEnEligibleForBrazil(`${region} ${title}`)) continue;
      if (
        /\b(us only|usa only|u\.s\. only|united states only|must reside in the us|us citizen)\b/i.test(
          `${region} ${title} ${(descriptionPlain || '').slice(0, 1000)}`
        )
      ) {
        continue;
      }

      const levels = inferLevels(title, [category], descriptionPlain || '');
      const techs = extractTechs([category], [title, descriptionPlain || '']);
      out.push(
        normalizeJob({
          source: 'wwr',
          sourceId: canonicalizeUrl(link) || link,
          sourceLabel: 'We Work Remotely',
          language: 'en',
          title,
          company,
          levels,
          workMode: 'remoto',
          location: `Remote (${region})`,
          salary: extractSalaryFromText(descriptionPlain || ''),
          techs,
          url: link,
          applyUrl: link,
          platform: 'We Work Remotely',
          publishedAt: parseDateSafe(pubDate),
          descriptionSnippet: cleanSnippet(descriptionPlain || '')
        })
      );
    }
    return out;
  } catch (err) {
    console.warn('[JobSources] Erro WeWorkRemotely RSS:', err.message);
    return [];
  }
}

const SOURCE_FETCHERS = {
  meupadrinho: fetchMeuPadrinhoJobs,
  github: fetchGitHubJobs,
  br_ats: fetchBrAtsJobs,
  vtex: fetchBrAtsJobs,
  devvagas: fetchDevVagasJobs,
  apinfo: fetchApInfoJobs,
  telegram: fetchTelegramJobs,
  remotar: fetchRemotarJobs,
  solides: fetchSolidesJobs,
  gupy: fetchGupyJobs,
  programathor: fetchProgramathorJobs,
  trampos: fetchTramposJobs,
  wwr: fetchWeWorkRemotelySourceJobs,
  jobicy: fetchJobicyJobs,
  remoteok: fetchRemoteOkJobs,
  remotive: fetchRemotiveJobs,
  himalayas: fetchHimalayasJobs,
  arbeitnow: fetchArbeitnowJobs
};

async function fetchFromSource(sourceId, options = {}) {
  const fetcher = SOURCE_FETCHERS[sourceId];
  if (!fetcher) return [];
  return fetcher(options);
}

async function fetchAllSources(options = {}) {
  const enabled = getEnabledSourceList(options);
  const perSourceCounts = {};
  const allJobs = [];

  const concurrency = Math.max(1, Math.min(4, Number(options.sourceConcurrency) || 3));
  let idx = 0;
  async function worker() {
    while (idx < enabled.length) {
      const sourceId = enabled[idx++];
      try {
        const jobs = await fetchFromSource(sourceId, options);
        const filteredJobs = jobs.filter((j) => !TALENT_POOL_TITLE_REGEX.test(j?.title || ''));
        perSourceCounts[sourceId] = filteredJobs.length;
        allJobs.push(...filteredJobs);
      } catch {
        perSourceCounts[sourceId] = 0;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, enabled.length) }, () => worker()));

  return {
    jobs: allJobs,
    enabledSources: enabled,
    perSourceCounts
  };
}

function getAvailableSources() {
  return Object.values(SOURCES).map((s) => ({ ...s }));
}

function clearSourceCaches() {
  sourceCache.clear();
  meuPadrinhoDetailCache.clear();
  meuPadrinhoRateLimitedUntil = 0;
  githubRateLimitedUntil = 0;
  try {
    require('./sources/sharedFeeds').clearSharedFeedsCache();
    require('./sources/atsBoards').clearAtsCache();
  } catch {
    // ignore
  }
}

module.exports = {
  SOURCES,
  GITHUB_REPOS,
  TELEGRAM_CHANNELS,
  getAvailableSources,
  getEnabledSourceList,
  fetchFromSource,
  fetchAllSources,
  fetchMeuPadrinhoRawList,
  fetchMeuPadrinhoDetail,
  normalizeMeuPadrinhoItem,
  inferLevels,
  inferWorkMode,
  extractTechs,
  parseDateSafe,
  isRemoteEnEligibleForBrazil,
  decodeHtmlEntities,
  cleanSnippet,
  SimpleTtlCache,
  TECH_KEYWORDS_FALLBACK,
  clearSourceCaches,
  parseApInfoBoxes
};
