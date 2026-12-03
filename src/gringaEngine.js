const axios = require('axios');
const { SimpleTtlCache } = require('./shared/cache');
const {
  validateJobs,
  canonicalizeUrl,
  buildCanonicalId,
  normalizeText,
  stripHtmlToText
} = require('./jobValidator');
const {
  inferLevels,
  extractTechs,
  parseDateSafe,
  decodeHtmlEntities,
  cleanSnippet,
  TECH_KEYWORDS_FALLBACK
} = require('./jobSources');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PORTAL_CACHE_TTL_MS = 15 * 60 * 1000;
const HN_STORY_CACHE_TTL_MS = 60 * 60 * 1000;
const VALIDATED_RESULT_TTL_MS = 5 * 60 * 1000;

const portalCache = new SimpleTtlCache(150);
const queryResultCache = new SimpleTtlCache(60);

const ASHBY_ORGS = [
  'supabase',
  'posthog',
  'linear',
  'resend',
  'plane',
  'railway',
  'n8n',
  'lovable',
  'readyon.ai',
  'commure',
  'alternativepayments',
  'elevenlabs'
];
const GREENHOUSE_ORGS = ['gitlab', 'vercel', 'discord', 'cloudflare', 'elastic', 'mongodb', 'vtex'];
const LEVER_ORGS = ['neon', 'Ubiminds', 'ciandt', 'tryjeeves', 'loadsmart'];

const TALENT_POOL_TITLE_REGEX =
  /\b(general application|banco de talentos|talent pool|spontaneous application|candidatura espontanea|open application|don't see your role)\b/i;

const NEGATIVE_VISA_REGEX =
  /\b(no visa sponsorship|without visa sponsorship|sponsorship is not available|cannot sponsor|do not sponsor|don't sponsor|unable to sponsor|must already have work authorization|eu citizens only)\b/i;

const EUROPEAN_COUNTRIES = new Set([
  'germany',
  'netherlands',
  'spain',
  'portugal',
  'estonia',
  'finland',
  'lithuania',
  'uk',
  'united-kingdom',
  'united kingdom',
  'ireland',
  'france',
  'poland',
  'sweden',
  'denmark',
  'norway',
  'switzerland',
  'austria',
  'belgium',
  'italy',
  'czechia',
  'czech-republic',
  'luxembourg',
  'latvia',
  'malta',
  'cyprus',
  'greece',
  'romania',
  'bulgaria',
  'croatia',
  'hungary',
  'slovakia',
  'slovenia',
  'europe'
]);

const COMPANY_BLOCKLIST = [
  'bairesdev',
  'turing',
  'outlier',
  'scale ai',
  'remotasks',
  'dataannotation',
  'data annotation',
  'mindrift',
  'crossover',
  'jobgether',
  'lensa',
  'canonical',
  'micro1',
  'mercor',
  'alignerr',
  'appen',
  'telus international',
  'telus digital',
  'the global move'
];

const US_GEO_TRAP_REGEX =
  /\b(us only|usa only|u\.s\. only|united states only|must reside in the us|must reside in the united states|must be located in the us|located in the united states|based in the us|based in the united states|us resident|u\.s\. resident|us residents only|us citizen|u\.s\. citizen|us citizenship required|us work authorization|authorized to work in the us|w-2 only|w2 only|security clearance|continental us|us & canada only|usa & canada only|north america only|uk only|uk residents only|eu only|eu citizens only|europe only|emea only|apac only|canada only|australia only|india only|germany only|philippines only)\b/i;

const POSITIVE_REMOTE_ELIGIBILITY_REGEX =
  /\b(brazil|brasil|latam|latin america|south america|americas|amer|worldwide|anywhere|global|work from anywhere|wfa|utc-3|utc -3|gmt-3|brt|est overlap|americas timezones|remote - americas|remote worldwide|all countries)\b/i;

const NON_TECH_TITLE_REGEX =
  /\b(account executive|sales representative|sales manager|business development|bdr|sdr|recruiter|talent acquisition|human resources|people partner|hr manager|marketing manager|growth marketer|content writer|copywriter|social media|legal counsel|paralegal|accountant|accounting|bookkeeper|finance controller|financial analyst|customer support|customer success|rights infringement|office manager|executive assistant|virtual assistant|esl teacher|content reviewer|moderator)\b/i;

const HIGH_DEMAND_STACK_REGEXES = [
  { label: 'AI/LLM', regex: /\b(ai|llm|agents|machine learning|deep learning|openai|anthropic|rag|langchain|pytorch|nlp)\b/i },
  { label: 'TypeScript/Node/React', regex: /\b(typescript|node\.?js|react|next\.?js)\b/i },
  { label: 'Python/Go', regex: /\b(python|fastapi|django|golang|\bgo\b)\b/i },
  { label: 'Cloud/K8s/SQL', regex: /\b(aws|gcp|kubernetes|k8s|docker|terraform|postgresql|postgres|sql)\b/i }
];

const GRINGA_PORTALS = [
  {
    id: 'hiringcafe',
    name: 'Hiring.cafe (ATS Direto)',
    track: 'remote',
    url: 'https://hiring.cafe',
    accessible: true,
    status: 'ats_backed',
    mode: 'ats_boards',
    aliases: ['ats', 'hiringcafe', 'hiring_cafe', 'hiring.cafe'],
    notes: 'Conectado via APIs JSON diretas Ashby/Greenhouse/Lever de empresas globais remotas'
  },
  {
    id: 'workatastartup',
    name: 'Y Combinator (Work at a Startup)',
    track: 'remote',
    url: 'https://www.ycombinator.com/jobs',
    accessible: true,
    status: 'connected',
    mode: 'ssr_json',
    aliases: ['yc', 'ycombinator', 'workatastartup'],
    notes: 'SSR Inertia JSON em ycombinator.com/jobs e /jobs/role/software-engineer com filtro de visto'
  },
  {
    id: 'hnhiring',
    name: 'HN Who is Hiring',
    track: 'remote',
    url: 'https://news.ycombinator.com',
    accessible: true,
    status: 'connected',
    mode: 'json_api',
    aliases: ['hn', 'hackernews', 'whoishiring'],
    notes: 'API Algolia oficial do ultimo thread mensal Ask HN: Who is hiring?'
  },
  {
    id: 'getonbrd',
    name: 'Get on Board',
    track: 'remote',
    url: 'https://www.getonbrd.com',
    accessible: true,
    status: 'connected',
    mode: 'json_api',
    aliases: ['getonbrd', 'getonboard', 'gob'],
    notes: 'API publica v0 LATAM (programming, machine-learning-ai, sysadmin-devops-qa, data-science-analytics)'
  },
  {
    id: 'himalayas',
    name: 'Himalayas',
    track: 'remote',
    url: 'https://himalayas.app',
    accessible: true,
    status: 'connected',
    mode: 'json_api',
    aliases: [],
    notes: 'API publica filtrada por Brazil/LATAM/Worldwide ou timezone UTC-3'
  },
  {
    id: 'remotive',
    name: 'Remotive',
    track: 'remote',
    url: 'https://remotive.com',
    accessible: true,
    status: 'connected',
    mode: 'json_api',
    aliases: [],
    notes: 'API publica software-dev filtrada por Worldwide/LATAM/Americas/Brazil'
  },
  {
    id: 'weworkremotely',
    name: 'We Work Remotely',
    track: 'remote',
    url: 'https://weworkremotely.com',
    accessible: true,
    status: 'connected',
    mode: 'rss',
    aliases: ['wwr', 'weworkremotely'],
    notes: 'Feeds RSS oficiais (programming + devops/sysadmin) filtrados por elegibilidade Brasil/LATAM/Worldwide'
  },
  {
    id: 'eu_ats',
    name: 'ATS Direto Europa',
    track: 'visa',
    url: 'https://boards-api.greenhouse.io',
    accessible: true,
    status: 'ats_backed',
    mode: 'ats_boards',
    aliases: ['euats', 'visa_ats'],
    notes: 'Boards diretos Ashby/Greenhouse/Lever na Europa filtrados por visto/relocacao'
  },
  {
    id: 'relocateme',
    name: 'Relocate.me',
    track: 'visa',
    url: 'https://relocate.me/international-jobs',
    accessible: true,
    status: 'connected',
    mode: 'ssr_html',
    aliases: ['relocateme', 'relocate', 'relocate.me'],
    notes: 'HTML SSR com vagas tech europeias oferecendo relocacao e visto'
  },
  {
    id: 'landingjobs',
    name: 'Landing.jobs',
    track: 'visa',
    url: 'https://landing.jobs',
    accessible: true,
    status: 'connected',
    mode: 'json_api',
    aliases: ['landingjobs', 'landing.jobs', 'landing'],
    notes: 'API publica v1 (PT/DE/NL/PL/Europa) com salario em EUR e filtro de atividade recente'
  },
  {
    id: 'nofluffjobs',
    name: 'No Fluff Jobs',
    track: 'visa',
    url: 'https://nofluffjobs.com',
    accessible: true,
    status: 'connected',
    mode: 'json_api',
    aliases: ['nofluff', 'nfj'],
    notes: 'API JSON europeia com faixas salariais transparentes'
  },
  {
    id: 'arbeitnow_visa',
    name: 'Arbeitnow EU Visa',
    track: 'visa',
    url: 'https://www.arbeitnow.com',
    accessible: true,
    status: 'connected',
    mode: 'json_api',
    isSupplement: true,
    aliases: ['arbeitnow', 'eu_visa'],
    notes: 'Suplemento europeu (Alemanha/UE) filtrado por vagas tech em ingles com visa/relocation'
  }
];

function sanitizeDashes(str) {
  return String(str || '').replace(/[\u2013\u2014]/g, '-');
}

function cleanText(str, maxLen = 400) {
  return sanitizeDashes(cleanSnippet(str, maxLen));
}

function isBlocklistedCompany(company = '', title = '', url = '', extraBlocklist = []) {
  const haystack = normalizeText(`${company} ${title} ${url}`);
  const custom = Array.isArray(extraBlocklist)
    ? extraBlocklist.map((s) => normalizeText(s)).filter(Boolean)
    : [];
  for (const blocked of [...COMPANY_BLOCKLIST, ...custom]) {
    if (blocked === 'turing') {
      if (/\bturing\b/.test(haystack)) return true;
      continue;
    }
    if (haystack.includes(blocked)) return true;
  }
  return false;
}

function isNonTechRole(title = '', extra = '') {
  const titleStr = sanitizeDashes(title);
  if (TALENT_POOL_TITLE_REGEX.test(titleStr)) {
    return true;
  }
  if (NON_TECH_TITLE_REGEX.test(titleStr) && !/\b(software|engineer|developer|devops|data engineer|ml engineer|ai engineer|backend|frontend|fullstack|sre|architect|cto|vp of engineering)\b/i.test(titleStr)) {
    return true;
  }
  return !TECH_KEYWORDS_FALLBACK.test(`${titleStr} ${extra}`);
}

function evaluateRemoteGeoEligibility({ location = '', title = '', description = '', acceptedLocations = [], timezones = [], visaText = '' } = {}) {
  const locStr = sanitizeDashes(location);
  const titleStr = sanitizeDashes(title);
  const descSlice = sanitizeDashes(String(description || '').slice(0, 1800));
  const combinedHeader = `${locStr} ${titleStr} ${visaText}`;
  const fullText = `${combinedHeader} ${descSlice}`;

  if (visaText && /\b(us citizen|visa only|us citizenship required)\b/i.test(visaText)) {
    return { eligible: false, explicitBrazilLatam: false, reason: 'yc_us_visa_lock' };
  }

  if (US_GEO_TRAP_REGEX.test(combinedHeader) || US_GEO_TRAP_REGEX.test(descSlice)) {
    return { eligible: false, explicitBrazilLatam: false, reason: 'geo_locked_trap' };
  }

  const headerRemoteRestrict = /\bremote\s*[\(\[\-\/:]\s*(?:us|usa|u\.s\.|uk|eu|europe|canada|emea|apac|india|germany|us\/canada|us\/uk|uk\/eu)\b/i;
  if (headerRemoteRestrict.test(combinedHeader)) {
    const alsoAllowsLatam = /\b(latam|latin america|south america|brazil|brasil|worldwide|anywhere|global|americas)\b/i.test(combinedHeader);
    if (!alsoAllowsLatam) {
      return { eligible: false, explicitBrazilLatam: false, reason: 'header_region_locked' };
    }
  }

  const acceptedArr = Array.isArray(acceptedLocations) ? acceptedLocations.filter(Boolean) : [];
  if (acceptedArr.length > 0) {
    const joined = acceptedArr.join(' ');
    const hasLatamBr = /\b(brazil|brasil|latam|latin america|south america|americas)\b/i.test(joined);
    const hasGlobal = /\b(worldwide|anywhere|global|all)\b/i.test(joined);
    if (!hasLatamBr && !hasGlobal) {
      return { eligible: false, explicitBrazilLatam: false, reason: 'restricted_location_list' };
    }
    return { eligible: true, explicitBrazilLatam: hasLatamBr, reason: hasLatamBr ? 'accepted_brazil_latam' : 'accepted_worldwide' };
  }

  const tzArr = Array.isArray(timezones) ? timezones.map((t) => String(t)) : [];
  const hasBrtTz = tzArr.some((tz) => /(?:^|[^0-9])-3(?:$|[^0-9])|america\/sao_paulo|utc-3|brt/i.test(tz));

  if (hasBrtTz) {
    return { eligible: true, explicitBrazilLatam: true, reason: 'timezone_brt' };
  }

  if (POSITIVE_REMOTE_ELIGIBILITY_REGEX.test(fullText)) {
    const explicitBrazilLatam = /\b(brazil|brasil|latam|latin america|south america|americas|amer|utc-3|utc -3|gmt-3|brt|est overlap)\b/i.test(fullText);
    return {
      eligible: true,
      explicitBrazilLatam,
      reason: explicitBrazilLatam ? 'explicit_brazil_latam' : 'explicit_worldwide'
    };
  }

  return { eligible: false, explicitBrazilLatam: false, reason: 'missing_positive_eligibility' };
}

function mapGringaLevel(levels = []) {
  const arr = Array.isArray(levels) ? levels : [levels];
  const mapped = new Set();
  for (const l of arr) {
    if (l === 'estagio' || l === 'junior') mapped.add('junior');
    else if (l === 'pleno') mapped.add('pleno');
    else if (l === 'senior') mapped.add('senior');
  }
  if (mapped.size === 0) return { level: 'any', levels: ['any'] };
  const ordered = ['junior', 'pleno', 'senior'].filter((x) => mapped.has(x));
  return { level: ordered[0], levels: ordered };
}

function inferCurrency(salaryStr, fallbackCurrency = null) {
  const s = String(salaryStr || '');
  if (/€|\bEUR\b/i.test(s)) return 'EUR';
  if (/£|\bGBP\b/i.test(s)) return 'GBP';
  if (/\$|\bUSD\b/i.test(s)) return 'USD';
  return fallbackCurrency || null;
}

function computeAgeHours(publishedAt) {
  if (!publishedAt) return null;
  const ms = new Date(publishedAt).getTime();
  if (Number.isNaN(ms)) return null;
  return Math.max(0, Math.round(((Date.now() - ms) / 3600000) * 10) / 10);
}

function scoreGringaJob(job, signals = {}) {
  let score = 0;
  const reasons = [];

  const age = job.ageHours;
  if (age !== null && age !== undefined) {
    if (signals.dateFromUpdatedOnly) {
      if (age <= 168) {
        score += 10;
        reasons.push('Atualizada recentemente');
      } else if (age <= 336) {
        score += 5;
        reasons.push('Ativa (<=14d)');
      }
    } else if (age <= 24) {
      score += 30;
      reasons.push('Publicada <24h');
    } else if (age <= 48) {
      score += 25;
      reasons.push('Publicada <48h');
    } else if (age <= 72) {
      score += 20;
      reasons.push('Publicada <72h');
    } else if (age <= 168) {
      score += 12;
      reasons.push('Recente (<=7d)');
    } else if (age <= 336) {
      score += 5;
      reasons.push('Ativa (<=14d)');
    }
  }

  if (job.track === 'visa') {
    if (signals.explicitVisaRelocation) {
      score += 25;
      reasons.push('Visto/Relocacao Europa');
    } else {
      score += 16;
      reasons.push('Tech Europa');
    }
  } else if (signals.explicitBrazilLatam) {
    score += 25;
    reasons.push('Elegivel Brasil/LATAM');
  } else {
    score += 20;
    reasons.push('Remoto Global');
  }

  if (job.salary) {
    score += 15;
    reasons.push(`Salario divulgado (${job.currency || 'USD/EUR'})`);
  }

  if (['workatastartup', 'hnhiring', 'hiringcafe', 'getonbrd'].includes(job.portalId)) {
    score += 15;
    reasons.push('Canal direto / alta taxa de resposta');
  } else if (['workinestonia', 'relocateme', 'landingjobs'].includes(job.portalId)) {
    score += 12;
    reasons.push('Portal dedicado de relocacao EU');
  }

  const stackText = `${job.title} ${(job.techs || []).join(' ')} ${job.descriptionSnippet || ''}`;
  let stackPoints = 0;
  const matchedStacks = [];
  for (const s of HIGH_DEMAND_STACK_REGEXES) {
    if (s.regex.test(stackText)) {
      stackPoints += 5;
      matchedStacks.push(s.label);
      if (stackPoints >= 15) break;
    }
  }
  if (stackPoints > 0) {
    score += stackPoints;
    reasons.push(`Stack em alta: ${matchedStacks.join(', ')}`);
  }

  return {
    hotScore: Math.min(100, Math.max(0, score)),
    hotReasons: reasons
  };
}

function buildGringaJob(fields) {
  const title = sanitizeDashes(fields.title || 'Software Engineer').trim();
  const company = sanitizeDashes(fields.company || 'Tech Company').trim();
  const rawUrl = String(fields.url || '').trim();
  const canonicalUrl = canonicalizeUrl(rawUrl);
  const url = canonicalUrl || rawUrl;
  const canonicalId =
    buildCanonicalId({
      canonicalUrl,
      url,
      source: fields.portalId,
      sourceId: fields.sourceId
    }) || `${fields.portalId}:${fields.sourceId}`;

  const id = `gringa:${fields.portalId}:${fields.sourceId}`;
  const legacyIds = [id];
  if (canonicalId && !legacyIds.includes(canonicalId)) legacyIds.push(canonicalId);
  if (canonicalUrl && !legacyIds.includes(canonicalUrl)) legacyIds.push(canonicalUrl);

  const publishedAt = fields.publishedAt || null;
  const ageHours = computeAgeHours(publishedAt);
  const salary = fields.salary ? sanitizeDashes(fields.salary).trim() : null;
  const currency = inferCurrency(salary, fields.currency || null);
  const levelInfo = mapGringaLevel(fields.rawLevels || []);
  const location = sanitizeDashes(fields.location || (fields.track === 'visa' ? 'Europa' : 'Remote')).trim();
  const descriptionSnippet = cleanText(fields.description || '', 380);
  const techs = Array.isArray(fields.techs) ? fields.techs.slice(0, 10) : [];

  const portalMeta = GRINGA_PORTALS.find((p) => p.id === fields.portalId);
  const portalName = portalMeta ? portalMeta.name : fields.portalId;

  let applyEmail = fields.applyEmail || null;
  let applySubject = fields.applySubject || null;
  let isCorporateEmail = Boolean(fields.isCorporateEmail);
  try {
    const parser = require('./directChannelParser');
    const extracted = parser.extractDirectEmailAndSubject(
      `${fields.applyContact || ''} ${fields.description || ''}`
    );
    if (!applyEmail && extracted.applyEmail) applyEmail = extracted.applyEmail;
    if (!applySubject && extracted.applySubject) applySubject = extracted.applySubject;
    if (applyEmail) isCorporateEmail = parser.isCorporateEmailDomain(applyEmail);
  } catch {
    // Safe fallback if parser not loaded
  }
  const applyContact = applyEmail || (fields.applyContact ? sanitizeDashes(fields.applyContact) : null);

  const jobBase = {
    id,
    canonicalId,
    canonicalUrl,
    legacyIds,
    title,
    company,
    portalId: fields.portalId,
    portalName,
    source: fields.portalId,
    sourceLabel: portalName,
    track: fields.track,
    geoEligible: fields.track === 'remote',
    visaEligible: fields.track === 'visa' && Boolean(fields.signals?.explicitVisaRelocation),
    eligibilityLabel:
      fields.eligibilityLabel ||
      (fields.track === 'visa'
        ? 'Visto/Relocacao UE'
        : fields.signals?.explicitBrazilLatam
        ? 'Remoto Brasil/LATAM'
        : 'Remoto Global'),
    location,
    salary,
    currency,
    url,
    link_vaga: url,
    applyEmail,
    applySubject: applySubject ? sanitizeDashes(applySubject) : null,
    applyContact,
    hasDirectEmail: Boolean(applyEmail),
    isCorporateEmail,
    publishedAt,
    createdAt: publishedAt,
    dateFromUpdatedOnly: Boolean(fields.signals?.dateFromUpdatedOnly),
    ageHours,
    level: levelInfo.level,
    levels: levelInfo.levels,
    techs,
    descriptionSnippet,
    workMode: fields.track === 'visa' && !fields.isRemote ? 'presencial' : 'remoto',
    isRemote: fields.track === 'remote' || Boolean(fields.isRemote),
    language: 'en'
  };

  const { hotScore, hotReasons } = scoreGringaJob(jobBase, fields.signals || {});
  return {
    ...jobBase,
    hotScore,
    hotReasons
  };
}

async function cachedPortalGet(cacheKey, ttlMs, fn) {
  const hit = portalCache.get(cacheKey);
  if (hit) return hit;
  const val = await fn();
  portalCache.set(cacheKey, val, ttlMs);
  return val;
}

async function mapBounded(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

function titleCaseSlug(slug) {
  return String(slug || '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function parseRelativeAgeToIso(relStr) {
  if (!relStr) return null;
  const s = normalizeText(relStr);
  const now = Date.now();
  if (s.includes('just now') || s.includes('today')) return new Date(now).toISOString();
  if (s.includes('yesterday')) return new Date(now - 86400000).toISOString();

  const m = s.match(/(\d+)\s*(minute|hour|day|week|month|year)/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2];
  const multMap = {
    minute: 60 * 1000,
    hour: 3600 * 1000,
    day: 86400 * 1000,
    week: 7 * 86400 * 1000,
    month: 30 * 86400 * 1000,
    year: 365 * 86400 * 1000
  };
  let ms = n * (multMap[unit] || 86400 * 1000);
  if (s.includes('over ') && unit === 'year') ms += 30 * 86400 * 1000;
  return new Date(now - ms).toISOString();
}

// =========================================================================
// Track 1 Connectors (Remote from Brazil in USD/EUR)
// =========================================================================

async function fetchHiringCafeAtsJobs(statsTracker) {
  const { fetchAtsBucket } = require('./sources/atsBoards');
  const items = await fetchAtsBucket('remote', { withGreenhouseContent: true });
  const candidates = [];

  for (const j of items) {
    if (!j || !j.id || !j.url) continue;
    statsTracker.raw += 1;
    const { company, title, location, descriptionPlain } = j;
    if (isBlocklistedCompany(company, title, j.url)) {
      statsTracker.rejectedBlocklist += 1;
      continue;
    }
    if (isNonTechRole(title, j.department || '')) {
      statsTracker.rejectedNonTech += 1;
      continue;
    }
    if (!j.isRemote && !/remote/i.test(`${location} ${title}`)) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    const geo = evaluateRemoteGeoEligibility({
      location: location || 'Remote',
      title,
      description: descriptionPlain || ''
    });
    if (!geo.eligible) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    candidates.push(
      buildGringaJob({
        portalId: 'hiringcafe',
        sourceId: `${j.provider}:${j.org}:${j.id}`,
        track: 'remote',
        title,
        company,
        location: location || 'Remote (Global)',
        salary: j.salary || null,
        url: j.url,
        publishedAt: parseDateSafe(j.publishedAt),
        rawLevels: inferLevels(title, [j.department || ''], descriptionPlain || ''),
        techs: extractTechs([j.department || ''], [title, descriptionPlain || '']),
        description: descriptionPlain || `${company} - ${title} (${location})`,
        signals: {
          explicitBrazilLatam: geo.explicitBrazilLatam,
          dateFromUpdatedOnly: Boolean(j.dateFromUpdatedOnly)
        }
      })
    );
  }

  return candidates;
}

async function fetchEuAtsVisaJobs(statsTracker) {
  const { fetchAtsBucket } = require('./sources/atsBoards');
  const items = await fetchAtsBucket('visa', { withGreenhouseContent: true });
  const candidates = [];

  for (const j of items) {
    if (!j || !j.id || !j.url) continue;
    statsTracker.raw += 1;
    const { company, title, location, descriptionPlain } = j;
    if (isBlocklistedCompany(company, title, j.url)) {
      statsTracker.rejectedBlocklist += 1;
      continue;
    }
    if (isNonTechRole(title, j.department || '')) {
      statsTracker.rejectedNonTech += 1;
      continue;
    }

    const locNorm = normalizeText(location || '');
    const isEuroLoc = [...EUROPEAN_COUNTRIES].some((c) => locNorm.includes(c)) || /\b(berlin|amsterdam|london|dublin|stockholm|tallinn|lisbon|porto|madrid|barcelona|paris|munich|warsaw|vienna|europe)\b/i.test(location || '');
    if (!isEuroLoc) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    const text = `${title} ${descriptionPlain || ''}`;
    const mentionsVisa = /\b(visa sponsorship|visa support|relocation|blue card|work permit|sponsor visas?)\b/i.test(text);
    const rejectsVisa = /\b(no visa sponsorship|without visa sponsorship|cannot sponsor|do not sponsor|no relocation)\b/i.test(text);
    if (!mentionsVisa || rejectsVisa) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    candidates.push(
      buildGringaJob({
        portalId: 'eu_ats',
        sourceId: `${j.provider}:${j.org}:${j.id}`,
        track: 'visa',
        title,
        company,
        location: location || 'Europe',
        salary: j.salary || null,
        url: j.url,
        publishedAt: parseDateSafe(j.publishedAt),
        rawLevels: inferLevels(title, [j.department || ''], descriptionPlain || ''),
        techs: extractTechs([j.department || ''], [title, descriptionPlain || '']),
        description: descriptionPlain || '',
        isRemote: Boolean(j.isRemote),
        signals: {
          explicitVisaRelocation: true,
          dateFromUpdatedOnly: Boolean(j.dateFromUpdatedOnly)
        }
      })
    );
  }

  return candidates;
}

async function fetchYCombinatorJobs(statsTracker) {
  const urls = [
    'https://www.ycombinator.com/jobs/role/software-engineer',
    'https://www.ycombinator.com/jobs'
  ];
  const seenIds = new Set();
  const candidates = [];

  for (const pageUrl of urls) {
    try {
      const postings = await cachedPortalGet(`yc:${pageUrl}`, PORTAL_CACHE_TTL_MS, async () => {
        const res = await axios.get(pageUrl, {
          timeout: 9000,
          validateStatus: () => true,
          headers: { 'User-Agent': USER_AGENT }
        });
        if (res.status !== 200 || typeof res.data !== 'string') return [];
        const m = res.data.match(/data-page="([^"]+)"/);
        if (!m) return [];
        const decoded = decodeHtmlEntities(m[1]);
        const json = JSON.parse(decoded);
        return Array.isArray(json?.props?.jobPostings) ? json.props.jobPostings : [];
      });

      for (const j of postings) {
        if (!j || !j.id || seenIds.has(j.id)) continue;
        seenIds.add(j.id);
        statsTracker.raw += 1;

        const company = j.companyName || 'YC Startup';
        const title = j.title || '';
        const jobUrl = j.url?.startsWith('http') ? j.url : `https://www.ycombinator.com${j.url || ''}`;
        if (isBlocklistedCompany(company, title, jobUrl)) {
          statsTracker.rejectedBlocklist += 1;
          continue;
        }
        if (isNonTechRole(title, `${j.prettyRole || ''} ${j.roleSpecificType || ''}`)) {
          statsTracker.rejectedNonTech += 1;
          continue;
        }

        const isRemote = /remote/i.test(`${j.location || ''} ${title} ${j.companyOneLiner || ''}`);
        if (!isRemote) {
          statsTracker.rejectedGeo += 1;
          continue;
        }

        const isPlainGlobalYcRemote =
          /^remote$/i.test(String(j.location || '').trim()) && /not required/i.test(j.visa || '');

        const geo = evaluateRemoteGeoEligibility({
          location: j.location || '',
          title,
          description: `${j.companyOneLiner || ''} ${j.visa || ''}`,
          acceptedLocations: isPlainGlobalYcRemote ? ['Worldwide'] : [],
          visaText: j.visa || ''
        });
        if (!geo.eligible) {
          statsTracker.rejectedGeo += 1;
          continue;
        }

        const publishedAt = parseRelativeAgeToIso(j.lastActive) || parseRelativeAgeToIso(j.createdAt);
        const levelHints = [j.minExperience || ''];
        candidates.push(
          buildGringaJob({
            portalId: 'workatastartup',
            sourceId: j.id,
            track: 'remote',
            title,
            company: j.companyBatchName ? `${company} (YC ${j.companyBatchName})` : company,
            location: isPlainGlobalYcRemote ? 'Remote (Worldwide)' : j.location || 'Remote',
            salary: j.salaryRange || null,
            currency: j.salaryRange ? 'USD' : null,
            url: jobUrl,
            publishedAt,
            rawLevels: inferLevels(title, levelHints, ''),
            techs: extractTechs(j.skills || [], [title, j.roleSpecificType || '', j.companyOneLiner || '']),
            description: j.companyOneLiner || '',
            signals: { explicitBrazilLatam: geo.explicitBrazilLatam }
          })
        );
      }
    } catch {
      // Ignore single page fetch failure
    }
  }

  return candidates;
}

function extractUrlsFromHtml(html) {
  const matches = String(html || '').match(/https?:\/\/[^\s"'<>()]+/gi) || [];
  return matches
    .map((u) => decodeHtmlEntities(u).replace(/[.,;!?)]+$/, ''))
    .filter((u) => !u.includes('news.ycombinator.com'));
}

async function fetchHnHiringJobs(statsTracker, targetTrack = 'all') {
  const candidates = [];
  try {
    const storyId = await cachedPortalGet('hn:latest_story', HN_STORY_CACHE_TTL_MS, async () => {
      const res = await axios.get(
        'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=Ask%20HN%20Who%20is%20hiring',
        { timeout: 8500, validateStatus: () => true }
      );
      if (res.status !== 200) return null;
      return res.data?.hits?.[0]?.objectID || null;
    });

    if (!storyId) return [];

    const comments = await cachedPortalGet(`hn:comments:${storyId}`, PORTAL_CACHE_TTL_MS, async () => {
      const res = await axios.get(
        `https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_${storyId}&hitsPerPage=500`,
        { timeout: 9000, validateStatus: () => true }
      );
      if (res.status !== 200) return [];
      const hits = Array.isArray(res.data?.hits) ? res.data.hits : [];
      return hits.filter((h) => h && String(h.parent_id) === String(storyId) && h.comment_text);
    });

    for (const c of comments) {
      statsTracker.raw += 1;
      const rawHtml = c.comment_text || '';
      const plainWithBreaks = sanitizeDashes(
        decodeHtmlEntities(rawHtml.replace(/<p>/gi, '\n').replace(/<[^>]+>/g, ' '))
      ).trim();

      const firstLine = plainWithBreaks.split('\n')[0].trim();
      if (/^(?:seeking|for hire|available for|looking for work|open to work)/i.test(firstLine)) {
        statsTracker.rejectedNonTech += 1;
        continue;
      }

      const segments = firstLine.split('|').map((s) => s.trim()).filter(Boolean);
      const company = (segments[0] || c.author || 'HN Startup').slice(0, 60);
      const title = (segments[1] || firstLine.slice(0, 80)).slice(0, 90);
      const locationSeg = segments[2] || '';
      const salarySeg = segments.find((s) => /[$€£]\s?\d+/.test(s)) || null;

      if (isBlocklistedCompany(company, firstLine, '')) {
        statsTracker.rejectedBlocklist += 1;
        continue;
      }
      if (isNonTechRole(title, plainWithBreaks.slice(0, 400))) {
        statsTracker.rejectedNonTech += 1;
        continue;
      }

      const urls = extractUrlsFromHtml(rawHtml);
      const atsUrl = urls.find((u) => /(ashbyhq|greenhouse|lever|workable|ycombinator|wellfound|jobs\.)/i.test(u)) || urls[0];
      const hnItemUrl = `https://news.ycombinator.com/item?id=${c.objectID}`;

      const isVisaEurope =
        /\b(visa sponsorship|visa sponsor|relocation|eu blue card)\b/i.test(plainWithBreaks) &&
        /\b(europe|germany|berlin|munich|netherlands|amsterdam|portugal|lisbon|spain|madrid|barcelona|estonia|uk|london|ireland|dublin|sweden|france|paris|switzerland|zurich)\b/i.test(
          plainWithBreaks
        );

      const isRemotePost = /\bremote\b/i.test(`${locationSeg} ${firstLine}`);
      const geo = isRemotePost
        ? evaluateRemoteGeoEligibility({
            location: locationSeg || firstLine,
            title,
            description: plainWithBreaks
          })
        : { eligible: false, explicitBrazilLatam: false };

      if (targetTrack === 'visa' && !isVisaEurope) {
        statsTracker.rejectedGeo += 1;
        continue;
      }
      if (targetTrack === 'remote' && !geo.eligible) {
        statsTracker.rejectedGeo += 1;
        continue;
      }
      if (targetTrack === 'all' && !geo.eligible && !isVisaEurope) {
        statsTracker.rejectedGeo += 1;
        continue;
      }

      const assignedTrack = geo.eligible && targetTrack !== 'visa' ? 'remote' : 'visa';
      candidates.push(
        buildGringaJob({
          portalId: 'hnhiring',
          sourceId: c.objectID,
          track: assignedTrack,
          title,
          company,
          location: locationSeg || (assignedTrack === 'visa' ? 'Europe (Visa)' : 'Remote'),
          salary: salarySeg,
          url: atsUrl || hnItemUrl,
          applyUrl: atsUrl || null,
          sourceUrl: hnItemUrl,
          publishedAt: parseDateSafe(c.created_at),
          rawLevels: inferLevels(title, [], plainWithBreaks),
          techs: extractTechs([], [title, plainWithBreaks]),
          description: plainWithBreaks,
          isRemote: assignedTrack === 'remote',
          signals: {
            explicitBrazilLatam: geo.explicitBrazilLatam,
            explicitVisaRelocation: assignedTrack === 'visa'
          }
        })
      );
    }
  } catch {
    // Isolate HN API errors
  }
  return candidates;
}

async function fetchGetOnBoardJobs(statsTracker) {
  const categories = ['programming', 'machine-learning-ai', 'sysadmin-devops-qa', 'data-science-analytics'];
  const seenIds = new Set();
  const candidates = [];

  const pages = await mapBounded(categories, 3, async (cat) => {
    try {
      return await cachedPortalGet(`gob:${cat}`, PORTAL_CACHE_TTL_MS, async () => {
        const res = await axios.get(
          `https://www.getonbrd.com/api/v0/categories/${cat}/jobs?per_page=30&expand=["company"]`,
          { timeout: 8500, validateStatus: () => true, headers: { 'User-Agent': USER_AGENT } }
        );
        if (res.status !== 200) return [];
        return Array.isArray(res.data?.data) ? res.data.data : [];
      });
    } catch {
      return [];
    }
  });

  for (const list of pages) {
    for (const item of list) {
      if (!item || !item.id || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      statsTracker.raw += 1;

      const attr = item.attributes || {};
      const title = attr.title || '';
      const company = attr.company?.data?.attributes?.name || 'Tech Company LATAM';
      const url = item.links?.public_url || `https://www.getonbrd.com/jobs/${item.id}`;

      if (isBlocklistedCompany(company, title, url)) {
        statsTracker.rejectedBlocklist += 1;
        continue;
      }
      if (isNonTechRole(title)) {
        statsTracker.rejectedNonTech += 1;
        continue;
      }

      const countries = Array.isArray(attr.countries) ? attr.countries : [];
      const modality = attr.remote_modality || '';
      if (!attr.remote || modality === 'no_remote' || modality === 'hybrid') {
        statsTracker.rejectedGeo += 1;
        continue;
      }

      const allowsBrazil =
        modality === 'fully_remote' ||
        countries.length === 0 ||
        countries.some((c) => /^(br|brazil|brasil|latam|worldwide|global)$/i.test(String(c))) ||
        /\b(brazil|brasil|latam|worldwide|anywhere|americas|south america)\b/i.test(attr.remote_zone || '');

      if (!allowsBrazil) {
        statsTracker.rejectedGeo += 1;
        continue;
      }

      if (US_GEO_TRAP_REGEX.test(`${title} ${attr.remote_zone || ''} ${attr.description || ''}`)) {
        statsTracker.rejectedGeo += 1;
        continue;
      }

      let salary = null;
      if (attr.min_salary || attr.max_salary) {
        const range = [attr.min_salary, attr.max_salary].filter((v) => Number(v) > 0);
        if (range.length > 0) salary = `USD ${range.join('-')}/mo`;
      }

      const seniorityId = attr.seniority?.data?.id || '';
      const levelHintMap = { 1: 'junior', 2: 'junior', 3: 'pleno', 4: 'senior', 5: 'senior' };
      const levelHints = levelHintMap[seniorityId] ? [levelHintMap[seniorityId]] : [];

      const tagNames = Array.isArray(attr.tags?.data)
        ? attr.tags.data.map((t) => t?.attributes?.name).filter(Boolean)
        : [];

      candidates.push(
        buildGringaJob({
          portalId: 'getonbrd',
          sourceId: item.id,
          track: 'remote',
          title,
          company,
          location: attr.remote_zone || 'Remote (LATAM)',
          salary,
          currency: salary ? 'USD' : null,
          url,
          publishedAt: parseDateSafe(attr.published_at),
          rawLevels: inferLevels(title, levelHints, attr.description || ''),
          techs: extractTechs(tagNames, [title, attr.description || '']),
          description: `${attr.description_headline || ''} ${attr.description || ''}`,
          signals: { explicitBrazilLatam: true }
        })
      );
    }
  }

  return candidates;
}

async function fetchHimalayasGringaJobs(statsTracker) {
  const { fetchHimalayasRawItems } = require('./sources/sharedFeeds');
  const items = await fetchHimalayasRawItems(2);
  const candidates = [];

  for (const j of items) {
    if (!j || !j.url) continue;
    statsTracker.raw += 1;

    const title = j.title || '';
    const company = j.company || 'Remote Company';
    const url = j.url;
    if (isBlocklistedCompany(company, title, url)) {
      statsTracker.rejectedBlocklist += 1;
      continue;
    }
    if (isNonTechRole(title, (j.categories || []).join(' '))) {
      statsTracker.rejectedNonTech += 1;
      continue;
    }

    const locs = Array.isArray(j.locationRestrictions) ? j.locationRestrictions : [];
    const tzs = Array.isArray(j.timezoneRestrictions) ? j.timezoneRestrictions : [];
    const geo =
      locs.length === 0 && tzs.length === 0
        ? { eligible: !US_GEO_TRAP_REGEX.test(`${title} ${j.descriptionPlain || ''}`), explicitBrazilLatam: false }
        : evaluateRemoteGeoEligibility({
            location: locs.join(', '),
            title,
            description: j.descriptionPlain || '',
            acceptedLocations: locs,
            timezones: tzs
          });

    if (!geo.eligible) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    let salary = null;
    if (j.minSalary || j.maxSalary) {
      const cur = j.currency || 'USD';
      salary = `${cur} ${[j.minSalary, j.maxSalary].filter(Boolean).join('-')}`;
    }

    candidates.push(
      buildGringaJob({
        portalId: 'himalayas',
        sourceId: j.guid || url,
        track: 'remote',
        title,
        company,
        location: locs.length > 0 ? locs.join(', ') : 'Remote (Worldwide)',
        salary,
        currency: j.currency || (salary ? 'USD' : null),
        url,
        publishedAt: parseDateSafe(j.pubDate),
        rawLevels: inferLevels(title, j.seniority || [], j.descriptionPlain || ''),
        techs: extractTechs(j.categories || [], [title, j.descriptionPlain || '']),
        description: j.descriptionPlain || '',
        signals: { explicitBrazilLatam: geo.explicitBrazilLatam }
      })
    );
  }

  return candidates;
}

async function fetchRemotiveGringaJobs(statsTracker) {
  const { fetchRemotiveRawItems } = require('./sources/sharedFeeds');
  const items = await fetchRemotiveRawItems();
  const candidates = [];

  for (const j of items) {
    if (!j || !j.id) continue;
    statsTracker.raw += 1;

    const title = j.title || '';
    const company = j.company || 'Remote Company';
    if (isBlocklistedCompany(company, title, j.url)) {
      statsTracker.rejectedBlocklist += 1;
      continue;
    }
    if (isNonTechRole(title)) {
      statsTracker.rejectedNonTech += 1;
      continue;
    }

    const loc = j.location || '';
    const geo = evaluateRemoteGeoEligibility({
      location: loc,
      title,
      description: j.descriptionPlain || loc
    });
    if (!geo.eligible) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    candidates.push(
      buildGringaJob({
        portalId: 'remotive',
        sourceId: j.id,
        track: 'remote',
        title,
        company,
        location: loc || 'Remote (Worldwide)',
        salary: j.salary || null,
        url: j.url,
        publishedAt: parseDateSafe(j.pubDate),
        rawLevels: inferLevels(title, j.tags || [], j.descriptionPlain || ''),
        techs: extractTechs(j.tags || [], [title, j.descriptionPlain || '']),
        description: j.descriptionPlain || '',
        signals: { explicitBrazilLatam: geo.explicitBrazilLatam }
      })
    );
  }

  return candidates;
}

// =========================================================================
// Track 2 Connectors (Relocation & Visa Sponsorship in Europe)
// =========================================================================

async function fetchWorkInEstoniaJobs(statsTracker) {
  const urls = ['https://workinestonia.com/job/', 'https://workinestonia.com/job/?job-s=developer'];
  const seenUrls = new Set();
  const candidates = [];

  for (const pageUrl of urls) {
    try {
      const parsedCards = await cachedPortalGet(`estonia:parsed:${pageUrl}`, PORTAL_CACHE_TTL_MS, async () => {
        const res = await axios.get(pageUrl, {
          timeout: 8500,
          validateStatus: () => true,
          headers: { 'User-Agent': USER_AGENT }
        });
        const html = res.status === 200 && typeof res.data === 'string' ? res.data : '';
        const out = [];
        for (const card of html.split('card-job--grid').slice(1)) {
          const linkMatch =
            card.match(/href="(https?:\/\/[^"]+)"[^>]*class="card-job__link"/i) ||
            card.match(/class="card-job__link"[^>]*href="(https?:\/\/[^"]+)"/i) ||
            card.match(/href="(https?:\/\/[^"]+)"/i);
          const titleMatch = card.match(/card-job__slide-title[^>]*>([\s\S]*?)<\/div>/i);
          if (!linkMatch || !titleMatch) continue;
          const cityMatch = card.match(/card-job__city[^>]*>([\s\S]*?)<\/div>/i);
          const compMatch = card.match(/card-job__company[^>]*>([\s\S]*?)<\/div>/i);
          out.push({
            url: decodeHtmlEntities(linkMatch[1]).trim(),
            title: cleanText(titleMatch[1], 140),
            company: cleanText(compMatch?.[1] || 'Estonia Tech Company', 80),
            location: cleanText(cityMatch?.[1] || 'Estonia', 60)
          });
        }
        return out;
      });

      for (const item of parsedCards) {
        const { url, title, company, location } = item;
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        statsTracker.raw += 1;

        if (isBlocklistedCompany(company, title, url)) {
          statsTracker.rejectedBlocklist += 1;
          continue;
        }
        if (isNonTechRole(title)) {
          statsTracker.rejectedNonTech += 1;
          continue;
        }

        candidates.push(
          buildGringaJob({
            portalId: 'workinestonia',
            sourceId: canonicalizeUrl(url) || url,
            track: 'visa',
            title,
            company,
            location: `${location} (Relocacao/Visto)`,
            salary: null,
            url,
            publishedAt: null,
            rawLevels: inferLevels(title, [], ''),
            techs: extractTechs([], [title]),
            description: `${title} at ${company} in ${location} (Work in Estonia)`,
            isRemote: /remote/i.test(title),
            signals: { explicitVisaRelocation: true }
          })
        );
      }
    } catch {
      // Isolate Estonia errors
    }
  }

  return candidates;
}

async function fetchRelocateMeJobs(statsTracker) {
  const urls = ['https://relocate.me/international-jobs', 'https://relocate.me/international-jobs?query=software'];
  const seenHrefs = new Set();
  const candidates = [];

  for (const pageUrl of urls) {
    try {
      const parsedCards = await cachedPortalGet(`relocateme:parsed:${pageUrl}`, PORTAL_CACHE_TTL_MS, async () => {
        const res = await axios.get(pageUrl, {
          timeout: 8500,
          validateStatus: () => true,
          headers: { 'User-Agent': USER_AGENT }
        });
        const html = res.status === 200 && typeof res.data === 'string' ? res.data : '';
        const out = [];
        for (const card of html.split('<li class="job-slot">').slice(1)) {
          const titleBlock = card.match(/<div class="job-card__title">[\s\S]*?<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
          if (!titleBlock) continue;
          const relHref = titleBlock[1].trim();
          const facts = [...card.matchAll(/<p class="job-card__fact">[\s\S]*?<\/svg>\s*([\s\S]*?)<\/p>/gi)].map((m) =>
            cleanText(m[1], 80)
          );
          const countrySlug = relHref.split('/').filter(Boolean)[0]?.toLowerCase() || '';
          const countryLabel = facts[0] || titleCaseSlug(countrySlug);
          const company = facts[1] || 'Relocate.me Employer';
          const titleBold = titleBlock[2].match(/<b>([\s\S]*?)<\/b>/i)?.[1] || titleBlock[2];
          const title = cleanText(titleBold, 140);
          const fullTitleText = cleanText(titleBlock[2], 180);
          const cityMatch = fullTitleText.match(/\bin\s+(.+)$/i);
          const city = cityMatch ? cityMatch[1].trim() : '';
          const preview = cleanText(card.match(/<p class="job-card__preview">([\s\S]*?)<\/p>/i)?.[1] || '', 320);
          out.push({ relHref, countrySlug, countryLabel, company, title, city, preview });
        }
        return out;
      });

      for (const item of parsedCards) {
        const { relHref, countrySlug, countryLabel, company, title, city, preview } = item;
        if (seenHrefs.has(relHref)) continue;
        seenHrefs.add(relHref);
        statsTracker.raw += 1;

        if (/the-global-move|paid-option|1700-curated/i.test(relHref)) {
          statsTracker.rejectedBlocklist += 1;
          continue;
        }

        if (!EUROPEAN_COUNTRIES.has(countrySlug) && !EUROPEAN_COUNTRIES.has(normalizeText(countryLabel))) {
          statsTracker.rejectedGeo += 1;
          continue;
        }

        const url = `https://relocate.me${relHref}`;

        if (isBlocklistedCompany(company, title, url)) {
          statsTracker.rejectedBlocklist += 1;
          continue;
        }
        if (isNonTechRole(title, preview)) {
          statsTracker.rejectedNonTech += 1;
          continue;
        }

        const idMatch = relHref.match(/-(\d+)$/);
        candidates.push(
          buildGringaJob({
            portalId: 'relocateme',
            sourceId: idMatch ? idMatch[1] : relHref,
            track: 'visa',
            title,
            company,
            location: city ? `${city}, ${countryLabel}` : countryLabel,
            salary: null,
            url,
            publishedAt: null,
            rawLevels: inferLevels(title, [], preview),
            techs: extractTechs([], [title, preview]),
            description: preview,
            isRemote: false,
            signals: { explicitVisaRelocation: true }
          })
        );
      }
    } catch {
      // Isolate Relocate.me errors
    }
  }

  return candidates;
}

async function fetchLandingJobs(statsTracker) {
  const candidates = [];
  const offsets = [0, 50];
  const seenIds = new Set();

  for (const offset of offsets) {
    try {
      const items = await cachedPortalGet(`landing:${offset}`, PORTAL_CACHE_TTL_MS, async () => {
        const res = await axios.get(`https://landing.jobs/api/v1/jobs.json?limit=50&offset=${offset}`, {
          timeout: 8500,
          validateStatus: () => true,
          headers: { 'User-Agent': USER_AGENT }
        });
        if (res.status !== 200 || !Array.isArray(res.data)) return [];
        return res.data;
      });

      const nowMs = Date.now();
      for (const j of items) {
        if (!j || !j.id || seenIds.has(j.id)) continue;
        seenIds.add(j.id);
        statsTracker.raw += 1;

        if (j.expires_at) {
          const expMs = new Date(j.expires_at).getTime();
          if (!Number.isNaN(expMs) && expMs < nowMs) continue;
        }

        const url = j.url || '';
        const compSlugMatch = url.match(/\/at\/([^/]+)\//i);
        const company = compSlugMatch ? titleCaseSlug(compSlugMatch[1]) : 'European Tech Company';
        const title = j.title || '';

        if (isBlocklistedCompany(company, title, url)) {
          statsTracker.rejectedBlocklist += 1;
          continue;
        }
        if (isNonTechRole(title, (j.tags || []).join(' '))) {
          statsTracker.rejectedNonTech += 1;
          continue;
        }

        const locs = Array.isArray(j.locations)
          ? j.locations.map((l) => [l.city, l.country_code].filter(Boolean).join(', ')).filter(Boolean)
          : [];
        const locationStr = locs.length > 0 ? locs.join(' / ') : 'Europa';

        let salary = null;
        if (j.gross_salary_low || j.gross_salary_high) {
          const cur = j.currency_code || 'EUR';
          const range = [j.gross_salary_low, j.gross_salary_high].filter((n) => Number(n) > 0);
          if (range.length > 0) salary = `${cur} ${range.join('-')}/yr`;
        }

        const descPlain = stripHtmlToText(`${j.role_description || ''} ${j.main_requirements || ''} ${j.perks || ''}`);
        if (NEGATIVE_VISA_REGEX.test(descPlain)) {
          statsTracker.rejectedGeo += 1;
          continue;
        }
        const hasVisaPerk =
          Boolean(j.relocation_paid) ||
          /\b(visa sponsorship|visa support|relocation package|relocation support|blue card|work permit)\b/i.test(descPlain);
        if (!hasVisaPerk) {
          statsTracker.rejectedGeo += 1;
          continue;
        }

        candidates.push(
          buildGringaJob({
            portalId: 'landingjobs',
            sourceId: j.id,
            track: 'visa',
            title,
            company,
            location: j.relocation_paid ? `${locationStr} (Relocacao Paga)` : locationStr,
            salary,
            currency: j.currency_code || (salary ? 'EUR' : null),
            url,
            publishedAt: parseDateSafe(j.published_at || j.updated_at),
            rawLevels: inferLevels(title, [], descPlain),
            techs: extractTechs(j.tags || [], [title, descPlain]),
            description: descPlain,
            isRemote: Boolean(j.remote),
            signals: {
              explicitVisaRelocation: hasVisaPerk,
              dateFromUpdatedOnly: !j.published_at && Boolean(j.updated_at)
            }
          })
        );
      }
    } catch {
      // Isolate Landing.jobs errors
    }
  }

  return candidates;
}

async function fetchArbeitnowVisaJobs(statsTracker) {
  const { fetchArbeitnowRawItems } = require('./sources/sharedFeeds');
  const items = await fetchArbeitnowRawItems();
  const candidates = [];

  for (const j of items) {
    if (!j || !j.slug || !j.url) continue;
    statsTracker.raw += 1;

    const title = j.title || '';
    const company = j.company || 'EU Tech Company';
    if (isBlocklistedCompany(company, title, j.url)) {
      statsTracker.rejectedBlocklist += 1;
      continue;
    }
    if (isNonTechRole(title, (j.tags || []).join(' '))) {
      statsTracker.rejectedNonTech += 1;
      continue;
    }

    if (/\b(werkstudent|praktikum|ausbildung|entwickler|fachinformatiker)\b/i.test(title)) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    const descPlain = j.descriptionPlain || '';
    const mentionsVisa = /\b(visa sponsorship|visa support|relocation|blue card|work permit)\b/i.test(
      `${title} ${descPlain}`
    );
    const rejectsVisa = /\b(no visa sponsorship|without visa sponsorship|not provide visa|no relocation)\b/i.test(
      descPlain
    );
    if (!mentionsVisa || rejectsVisa) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    candidates.push(
      buildGringaJob({
        portalId: 'arbeitnow_visa',
        sourceId: j.slug,
        track: 'visa',
        title,
        company,
        location: j.location || 'Germany / EU',
        salary: null,
        url: j.url,
        publishedAt: parseDateSafe(j.createdAt),
        rawLevels: inferLevels(title, [...(j.tags || []), ...(j.jobTypes || [])], descPlain),
        techs: extractTechs(j.tags || [], [title, descPlain]),
        description: descPlain,
        isRemote: Boolean(j.remote),
        signals: { explicitVisaRelocation: true }
      })
    );
  }

  return candidates;
}

async function fetchWeWorkRemotelyJobs(statsTracker) {
  const { fetchWwrRawItems } = require('./sources/sharedFeeds');
  const items = await fetchWwrRawItems();
  const candidates = [];

  for (const item of items) {
    const { link, title, company, region, category, pubDate, descriptionPlain } = item;
    if (!link || !title) continue;
    statsTracker.raw += 1;

    if (isBlocklistedCompany(company, title, link)) {
      statsTracker.rejectedBlocklist += 1;
      continue;
    }
    if (isNonTechRole(title, `${category} ${(descriptionPlain || '').slice(0, 400)}`)) {
      statsTracker.rejectedNonTech += 1;
      continue;
    }

    const geo = evaluateRemoteGeoEligibility({
      location: `Remote - ${region}`,
      title,
      description: descriptionPlain || ''
    });
    if (!geo.eligible) {
      statsTracker.rejectedGeo += 1;
      continue;
    }

    candidates.push(
      buildGringaJob({
        portalId: 'weworkremotely',
        sourceId: canonicalizeUrl(link) || link,
        track: 'remote',
        title,
        company,
        location: `Remote (${region})`,
        salary: null,
        url: link,
        publishedAt: parseDateSafe(pubDate),
        rawLevels: inferLevels(title, [category], descriptionPlain || ''),
        techs: extractTechs([category], [title, descriptionPlain || '']),
        description: descriptionPlain || '',
        signals: { explicitBrazilLatam: geo.explicitBrazilLatam }
      })
    );
  }

  return candidates;
}

async function fetchNoFluffJobsPortal(statsTracker) {
  const { fetchNoFluffJobsRaw } = require('./sources/extraFeeds');
  const items = await fetchNoFluffJobsRaw();
  const candidates = [];
  for (const j of items) {
    if (!j || !j.url || !j.title) continue;
    statsTracker.raw += 1;
    if (isBlocklistedCompany(j.company, j.title, j.url)) {
      statsTracker.rejectedBlocklist += 1;
      continue;
    }
    if (isNonTechRole(j.title, `${j.category || ''} ${j.technology || ''}`)) {
      statsTracker.rejectedNonTech += 1;
      continue;
    }
    const visaEvidenceText = `${j.title || ''} ${j.location || ''} ${j.category || ''} ${j.technology || ''} ${(j.perks || []).join(' ')}`;
    const hasVisaSignal =
      /\b(visa\s+sponsor|visa\s+support|relocation|work\s+permit|blue\s+card|sponsorship)\b/i.test(visaEvidenceText) &&
      !/\b(no\s+visa|without\s+visa|no\s+relocation|eu\s+work\s+permit\s+required)\b/i.test(visaEvidenceText);
    if (!hasVisaSignal) {
      statsTracker.rejectedGeo += 1;
      continue;
    }
    candidates.push(
      buildGringaJob({
        portalId: 'nofluffjobs',
        sourceId: String(j.id),
        track: 'visa',
        title: j.title,
        company: j.company,
        location: j.location || 'Europe',
        salary: j.salary || null,
        currency: j.currency || 'EUR',
        url: j.url,
        publishedAt: parseDateSafe(j.posted),
        rawLevels: inferLevels(j.title, j.seniority || [], ''),
        techs: extractTechs([j.technology || '', j.category || ''], [j.title]),
        description: `${j.title} at ${j.company} (${j.location})`,
        isRemote: Boolean(j.fullyRemote),
        signals: { explicitVisaRelocation: true }
      })
    );
  }
  return candidates;
}

const PORTAL_FETCHERS = {
  hiringcafe: fetchHiringCafeAtsJobs,
  workatastartup: fetchYCombinatorJobs,
  hnhiring: fetchHnHiringJobs,
  getonbrd: fetchGetOnBoardJobs,
  himalayas: fetchHimalayasGringaJobs,
  remotive: fetchRemotiveGringaJobs,
  weworkremotely: fetchWeWorkRemotelyJobs,
  eu_ats: fetchEuAtsVisaJobs,
  relocateme: fetchRelocateMeJobs,
  landingjobs: fetchLandingJobs,
  nofluffjobs: fetchNoFluffJobsPortal,
  arbeitnow_visa: fetchArbeitnowVisaJobs
};

function normalizeTrackInput(raw) {
  const norm = normalizeText(raw);
  if (!norm || norm === 'all' || norm === 'todos' || norm === 'ambos') return 'all';
  if (['remote', 'remoto', 'usd', 'eur', 'latam', 'brasil'].includes(norm)) return 'remote';
  if (['visa', 'visto', 'relocacao', 'relocation', 'europa', 'eu'].includes(norm)) return 'visa';
  return 'all';
}

function resolvePortalFilter(portalInput, track = 'all') {
  const accessible = GRINGA_PORTALS.filter((p) => p.accessible && (track === 'all' || p.track === track));
  if (!portalInput) {
    return accessible.map((p) => p.id);
  }

  const tokens = Array.isArray(portalInput)
    ? portalInput
    : String(portalInput)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  if (tokens.length === 0) {
    return accessible.map((p) => p.id);
  }

  const selected = new Set();
  for (const rawTok of tokens) {
    const tok = normalizeText(rawTok);
    for (const p of GRINGA_PORTALS) {
      if (p.id === tok || (p.aliases || []).includes(tok)) {
        if (p.accessible) selected.add(p.id);
      }
    }
  }
  return [...selected];
}

function normalizeGringaLevelFilter(rawLevel) {
  const norm = normalizeText(rawLevel);
  if (!norm || norm === 'all' || norm === 'todos' || norm === 'any') return null;
  if (['junior', 'jr', 'estagio', 'intern'].includes(norm)) return 'junior';
  if (['pleno', 'pl', 'mid', 'mid-level', 'middle'].includes(norm)) return 'pleno';
  if (['senior', 'sr', 'staff', 'lead', 'principal'].includes(norm)) return 'senior';
  return null;
}

function matchesGringaQuery(job, tech, query) {
  const qList = [];
  if (tech) qList.push(...String(tech).split(/[,;]+/));
  if (query) qList.push(...String(query).split(/[,;]+/));
  const terms = qList.map((s) => s.trim()).filter(Boolean);
  if (terms.length === 0) return true;

  const haystack = normalizeText(
    `${job.title} ${job.company} ${(job.techs || []).join(' ')} ${job.location} ${job.descriptionSnippet || ''}`
  );
  return terms.some((term) => {
    const tokens = normalizeText(term).split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    return tokens.every((tok) => {
      if (tok.length <= 2) {
        const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`).test(haystack);
      }
      return haystack.includes(tok);
    });
  });
}

function deduplicateGringaJobs(jobs) {
  const out = [];
  const seen = new Map();
  for (const j of jobs) {
    const keys = [j.canonicalId, j.canonicalUrl, j.url].filter(Boolean);
    let idx = -1;
    for (const k of keys) {
      if (seen.has(k)) {
        idx = seen.get(k);
        break;
      }
    }
    if (idx === -1) {
      const nextIdx = out.length;
      out.push(j);
      for (const k of keys) seen.set(k, nextIdx);
    } else if (j.hotScore > out[idx].hotScore) {
      out[idx] = j;
    }
  }
  return out;
}

async function fetchHotGringaJobs(options = {}) {
  const startedAt = Date.now();
  const track = normalizeTrackInput(options.track);
  const limit = Math.max(1, Math.min(Number(options.limit) || 10, 30));
  const maxAgeDays = options.maxAgeDays !== undefined ? Number(options.maxAgeDays) : 14;
  const minScore = options.minScore !== undefined ? Number(options.minScore) : 40;
  const validateLinks = options.validateLinks ?? options.enableLinkCheck ?? true;
  const techFilter = options.tech || '';
  const queryFilter = options.query || options.q || '';
  const levelFilter = normalizeGringaLevelFilter(options.level);
  const excludeSet =
    options.excludeIds instanceof Set
      ? options.excludeIds
      : new Set(Array.isArray(options.excludeIds) ? options.excludeIds : []);

  const portalIds = resolvePortalFilter(options.portal, track);
  const portalsStatus = {};
  const rawCollected = [];

  await mapBounded(portalIds, 4, async (portalId) => {
    const tracker = { raw: 0, rejectedBlocklist: 0, rejectedGeo: 0, rejectedNonTech: 0, error: null };
    const fetcher = PORTAL_FETCHERS[portalId];
    if (!fetcher) {
      portalsStatus[portalId] = { ...tracker, eligible: 0 };
      return;
    }

    try {
      const jobs =
        portalId === 'hnhiring' ? await fetcher(tracker, track) : await fetcher(tracker);
      portalsStatus[portalId] = { ...tracker, eligible: jobs.length };
      rawCollected.push(...jobs);
    } catch (err) {
      tracker.error = err.message;
      portalsStatus[portalId] = { ...tracker, eligible: 0 };
    }
  });

  let rejectedBlocklist = 0;
  let rejectedGeo = 0;
  let rejectedNonTech = 0;
  let totalRaw = 0;
  for (const st of Object.values(portalsStatus)) {
    totalRaw += st.raw;
    rejectedBlocklist += st.rejectedBlocklist;
    rejectedGeo += st.rejectedGeo;
    rejectedNonTech += st.rejectedNonTech;
  }

  const deduped = deduplicateGringaJobs(rawCollected);
  let rejectedStale = 0;
  const filtered = [];

  const customBlocklist = Array.isArray(options.companyBlocklist) ? options.companyBlocklist : [];
  for (const job of deduped) {
    if (customBlocklist.length > 0 && isBlocklistedCompany(job.company, job.title, job.url, customBlocklist)) {
      rejectedBlocklist += 1;
      continue;
    }
    if (excludeSet.size > 0 && job.legacyIds.some((k) => excludeSet.has(k))) {
      continue;
    }
    if (track !== 'all' && job.track !== track) {
      continue;
    }
    if (maxAgeDays > 0 && job.ageHours !== null && job.ageHours > maxAgeDays * 24) {
      rejectedStale += 1;
      continue;
    }
    if (levelFilter) {
      const matchesLvl =
        job.level === levelFilter ||
        (Array.isArray(job.levels) && job.levels.includes(levelFilter)) ||
        (job.level === 'any' && levelFilter === 'pleno');
      if (!matchesLvl) continue;
    }
    if (!matchesGringaQuery(job, techFilter, queryFilter)) {
      continue;
    }
    if (job.hotScore < minScore) {
      continue;
    }
    if (options.directOnly && !job.hasDirectEmail) {
      continue;
    }
    filtered.push(job);
  }

  filtered.sort((a, b) => {
    if (b.hotScore !== a.hotScore) return b.hotScore - a.hotScore;
    const ageA = a.ageHours === null ? 9999 : a.ageHours;
    const ageB = b.ageHours === null ? 9999 : b.ageHours;
    return ageA - ageB;
  });

  let finalJobs = filtered;
  let validationStats = { checked: 0, open: 0, closed: 0, inconclusive: 0 };

  if (validateLinks && filtered.length > 0) {
    const cap = Math.min(filtered.length, Math.max(limit * 2, limit + 8), 35);
    const candidates = filtered.slice(0, cap);

    const cacheSig = JSON.stringify({
      ids: candidates.map((c) => c.canonicalId),
      limit
    });
    const cachedValidation = queryResultCache.get(cacheSig);
    if (cachedValidation) {
      finalJobs = cachedValidation.validJobs;
      validationStats = cachedValidation.stats;
    } else {
      const valRes = await validateJobs(candidates, {
        concurrency: 4,
        timeoutMs: 6000,
        limitValid: limit + 2
      });
      finalJobs = valRes.validJobs;
      validationStats = valRes.stats;
      queryResultCache.set(cacheSig, { validJobs: finalJobs, stats: validationStats }, VALIDATED_RESULT_TTL_MS);
    }
  }

  const sliced = finalJobs.slice(0, limit);

  return {
    jobs: sliced,
    stats: {
      timestamp: new Date().toISOString(),
      track,
      portalsQueried: portalIds,
      portalsStatus,
      totalRaw,
      afterDedup: deduped.length,
      afterFilter: filtered.length,
      rejectedBlocklist,
      rejectedGeo,
      rejectedNonTech,
      rejectedStale,
      validation: validationStats,
      filteredClosed: validationStats.closed,
      returned: sliced.length,
      durationMs: Date.now() - startedAt
    }
  };
}

function getGringaPortals() {
  return GRINGA_PORTALS.map((p) => ({
    ...p,
    aliases: [...(p.aliases || [])]
  }));
}

function formatAgeBadge(ageHours) {
  if (ageHours === null || ageHours === undefined) return 'Ativa';
  if (ageHours < 1) return 'Agora';
  if (ageHours < 24) return `${Math.round(ageHours)}h atras`;
  const days = Math.round(ageHours / 24);
  return `${days}d atras`;
}

function formatGringaJobMessage(job, opts = {}) {
  if (!job) return '';
  const trackTag = job.track === 'visa' ? 'VISTO / RELOCACAO UE' : 'REMOTO USD/EUR';
  const salaryLine = job.salary ? `💰 *Salario:* ${sanitizeDashes(job.salary)}\n` : '';
  const techsLine =
    Array.isArray(job.techs) && job.techs.length > 0
      ? `🛠️ *Stack:* ${job.techs.slice(0, 6).join(', ')}\n`
      : '';
  const reasonsLine =
    opts.showReasons !== false && Array.isArray(job.hotReasons) && job.hotReasons.length > 0
      ? `✨ *Destaques:* ${job.hotReasons.slice(0, 3).join(' | ')}\n`
      : '';
  const directEmail = job.applyEmail || job.applyContact;
  const contactLine = directEmail ? `📧 *Email direto:* ${sanitizeDashes(directEmail)}\n` : '';
  const subjectLine = job.applySubject ? `✉️ *Assunto:* ${sanitizeDashes(job.applySubject)}\n` : '';

  return sanitizeDashes(
    `🔥 *HOT ${job.hotScore}/100 | ${trackTag}*\n` +
      `🚀 *${job.title}*\n\n` +
      `🏢 *Empresa:* ${job.company} (${job.portalName})\n` +
      `🌎 *Elegibilidade:* ${job.eligibilityLabel}\n` +
      `📍 *Local:* ${job.location} | 🎯 *Nivel:* ${job.level}\n` +
      salaryLine +
      techsLine +
      `⏱️ *Publicacao:* ${formatAgeBadge(job.ageHours)}\n` +
      reasonsLine +
      `\n👉 *Candidatar-se:* ${job.url}\n` +
      contactLine +
      subjectLine +
      `───────────────`
  );
}

function formatGringaPortalsSummary(portalsStatus = null) {
  const portals = getGringaPortals();
  const remotePortals = portals.filter((p) => p.track === 'remote');
  const visaPortals = portals.filter((p) => p.track === 'visa');

  const formatLine = (p) => {
    const icon = p.accessible ? '✅' : '⚠️';
    const aliasText = p.aliases && p.aliases.length > 0 ? ` (!gringa ${p.aliases[0]})` : ` (!gringa ${p.id})`;
    const count = portalsStatus && portalsStatus[p.id] ? portalsStatus[p.id].eligible : null;
    const runtimeCount =
      count !== null ? ` [${count} ${count === 1 ? 'elegivel' : 'elegiveis'}]` : '';
    const extra = p.accessible ? aliasText + runtimeCount : ` (${p.status})`;
    return `${icon} *${p.name}*${extra}`;
  };

  return sanitizeDashes(
    `🌎 *Portais Gringa Conectados*\n\n` +
      `*Track 1: Remoto do Brasil (USD/EUR)*\n` +
      remotePortals.map(formatLine).join('\n') +
      `\n\n*Track 2: Visto e Relocacao (Europa)*\n` +
      visaPortals.map(formatLine).join('\n') +
      `\n\n💡 Use *!gringa remoto*, *!gringa visto*, *!gringa yc*, *!gringa hn*, *!gringa getonbrd*, *!gringa ats*, *!gringa landingjobs* ou *!gringa python 5*`
  );
}

function clearGringaCaches() {
  portalCache.clear();
  queryResultCache.clear();
  try {
    require('./sources/sharedFeeds').clearSharedFeedsCache();
    require('./sources/atsBoards').clearAtsCache();
    require('./sources/extraFeeds').clearExtraFeedsCache();
  } catch {
    // ignore
  }
}

module.exports = {
  GRINGA_PORTALS,
  COMPANY_BLOCKLIST,
  fetchHotGringaJobs,
  getGringaPortals,
  formatGringaJobMessage,
  formatGringaPortalsSummary,
  isBlocklistedCompany,
  evaluateRemoteGeoEligibility,
  scoreGringaJob,
  resolvePortalFilter,
  sanitizeDashes,
  clearGringaCaches
};
