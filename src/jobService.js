const {
  validateUrl,
  validateJobs,
  clearCache: clearValidatorCache,
  canonicalizeUrl,
  buildCanonicalId,
  normalizeText
} = require('./jobValidator');
const {
  SOURCES,
  TELEGRAM_CHANNELS,
  getAvailableSources,
  getEnabledSourceList,
  fetchAllSources,
  fetchMeuPadrinhoDetail,
  normalizeMeuPadrinhoItem,
  clearSourceCaches
} = require('./jobSources');
const {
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
} = require('./gringaEngine');
const {
  MAX_CHANNEL_JOBS,
  parseChannelJobPost,
  analyzeChannelJobPost,
  ingestWhatsAppChannelMessage,
  getWhatsAppChannelJobs,
  getChannelIngestionStats,
  exportChannelJobs,
  hydrateChannelJobs,
  clearChannelJobs,
  extractDirectEmailAndSubject,
  isCorporateEmailDomain,
  isValidDirectRecruiterEmail
} = require('./directChannelParser');

const DEFAULT_MAX_AGE_DAYS = 14;
const DEFAULT_MAX_VALIDATE_BATCH = 35;

let lastFetchStats = null;

function isJobAlreadySeen(job, seenSet) {
  if (!seenSet || typeof seenSet.has !== 'function') return false;
  if (job.canonicalId && seenSet.has(job.canonicalId)) return true;
  if (job.nano_id && seenSet.has(job.nano_id)) return true;
  if (job.id && seenSet.has(job.id)) return true;
  if (job.canonicalUrl) {
    if (seenSet.has(job.canonicalUrl)) return true;
    const withoutWww = job.canonicalUrl.replace('://www.', '://');
    if (withoutWww !== job.canonicalUrl && seenSet.has(withoutWww)) return true;
  }
  if (job.url && seenSet.has(job.url)) return true;
  if (job.link_vaga && seenSet.has(job.link_vaga)) return true;
  if (Array.isArray(job.legacyIds)) {
    for (const lid of job.legacyIds) {
      if (lid && seenSet.has(lid)) return true;
    }
  }
  return false;
}

function getJobDedupKeys(job) {
  const keys = new Set();
  if (job.canonicalId) keys.add(job.canonicalId);
  if (job.canonicalUrl) keys.add(job.canonicalUrl);
  if (job.nano_id) keys.add(job.nano_id);
  if (job.id) keys.add(job.id);
  if (Array.isArray(job.legacyIds)) {
    for (const lid of job.legacyIds) {
      if (lid) keys.add(lid);
    }
  }
  return [...keys];
}

function scoreJobRichness(job) {
  let score = 0;
  if (job.publishedAt) score += 3;
  if (job.salary) score += 2;
  if (Array.isArray(job.techs)) score += Math.min(job.techs.length, 5);
  if (job.descriptionSnippet) score += 2;
  if (job.source === 'meupadrinho' && job.link_vaga && !job.link_vaga.includes('meupadrinho.com.br/vagas/')) {
    score += 1;
  }
  return score;
}

function deduplicateJobs(jobs = []) {
  const deduped = [];
  const keyToIndex = new Map();

  for (const job of jobs) {
    if (!job) continue;
    const keys = getJobDedupKeys(job);
    let existingIndex = -1;
    for (const k of keys) {
      if (keyToIndex.has(k)) {
        existingIndex = keyToIndex.get(k);
        break;
      }
    }

    if (existingIndex === -1) {
      const idx = deduped.length;
      deduped.push(job);
      for (const k of keys) {
        keyToIndex.set(k, idx);
      }
    } else if (scoreJobRichness(job) > scoreJobRichness(deduped[existingIndex])) {
      deduped[existingIndex] = job;
      for (const k of keys) {
        keyToIndex.set(k, existingIndex);
      }
    }
  }

  return deduped;
}

function isWithinMaxAge(job, maxAgeDays = DEFAULT_MAX_AGE_DAYS, { allowUnknownDate = true } = {}) {
  if (job.expiresAt) {
    const expMs = new Date(job.expiresAt).getTime();
    if (!Number.isNaN(expMs) && expMs < Date.now()) {
      return false;
    }
  }

  const days = Number(maxAgeDays);
  if (!days || days <= 0) return true;

  const dateStr = job.publishedAt || job.createdAt;
  if (!dateStr) {
    return allowUnknownDate;
  }

  const ts = new Date(dateStr).getTime();
  if (Number.isNaN(ts)) {
    return allowUnknownDate;
  }

  const maxAgeMs = days * 24 * 60 * 60 * 1000;
  return Date.now() - ts <= maxAgeMs;
}

function normalizeFilterArray(input) {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.map((v) => String(v || '').trim()).filter(Boolean);
  }
  return String(input)
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function matchesLevelFilter(job, levels, { includeUnspecifiedLevel } = {}) {
  const wanted = normalizeFilterArray(levels).map((l) => normalizeText(l));
  if (wanted.length === 0 || wanted.includes('todos') || wanted.includes('all')) {
    return true;
  }

  const jobLevels = Array.isArray(job.levels) && job.levels.length > 0 ? job.levels : ['geral'];
  if (jobLevels.length === 1 && jobLevels[0] === 'geral') {
    const allowUnspecified =
      includeUnspecifiedLevel !== undefined
        ? Boolean(includeUnspecifiedLevel)
        : wanted.includes('pleno');
    return allowUnspecified;
  }

  return jobLevels.some((lvl) => wanted.includes(normalizeText(lvl)));
}

function matchesLocationFilter(job, locationFilter) {
  const raw = normalizeText(locationFilter);
  if (!raw || raw === 'todos' || raw === 'all' || raw === 'brasil' || raw === 'br') {
    return true;
  }

  if (raw === 'remoto' || raw === 'remote') {
    return Boolean(job.isRemote || job.workMode === 'remoto' || job.forma_trabalho === 'remoto');
  }

  if (raw === 'gringa' || raw === 'en' || raw === 'internacional') {
    return job.language === 'en';
  }

  if (job.isRemote || job.workMode === 'remoto' || job.forma_trabalho === 'remoto') {
    return true;
  }

  const locNorm = normalizeText(`${job.location || job.local || ''} ${job.title || job.titulo_vaga || ''}`);
  const descNorm = normalizeText(job.descriptionSnippet || job.descricao_vaga || '');

  if (raw === 'sorocaba') {
    return locNorm.includes('sorocaba') || descNorm.includes('sorocaba');
  }

  if (raw === 'sp' || raw === 'saopaulo' || raw === 'sao paulo') {
    return (
      locNorm.includes('sao paulo') ||
      /\bsp\b/.test(locNorm) ||
      locNorm.includes('sorocaba') ||
      locNorm.includes('campinas') ||
      locNorm.includes('osasco') ||
      locNorm.includes('barueri') ||
      locNorm.includes('alphaville') ||
      locNorm.includes('santo andre') ||
      locNorm.includes('sao bernardo') ||
      locNorm.includes('sao jose dos campos') ||
      locNorm.includes('jundiai')
    );
  }

  return locNorm.includes(raw) || descNorm.includes(raw);
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesSingleTerm(rawLowerHaystack, normHaystack, rawTerm) {
  const trimmed = String(rawTerm || '').trim();
  if (!trimmed) return true;

  const lowerTerm = trimmed.toLowerCase();
  if (lowerTerm === 'c#' || lowerTerm === 'c++' || lowerTerm === '.net') {
    const pattern = new RegExp(`(?:^|[\\s,;/|()])${escapeRegex(lowerTerm)}(?:$|[\\s,;/|)])`, 'i');
    return pattern.test(rawLowerHaystack);
  }

  const normTerm = normalizeText(trimmed);
  if (!normTerm) return true;

  if (normTerm.length <= 3) {
    const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(normTerm)}(?:$|[^a-z0-9])`);
    return pattern.test(normHaystack);
  }

  return normHaystack.includes(normTerm);
}

function matchesTechAndKeywordFilters(job, options = {}) {
  const techList = normalizeFilterArray(options.techFilter || options.techs);
  const keywordList = normalizeFilterArray(options.keywordFilter || options.keywords);
  const termoBusca = options.termoBusca ? String(options.termoBusca).trim() : '';

  if (techList.length === 0 && keywordList.length === 0 && !termoBusca) {
    return true;
  }

  const rawCombined = [
    job.title || job.titulo_vaga || '',
    Array.isArray(job.techs) ? job.techs.join(' ') : job.requisitos_tecnicos || '',
    job.company || job.nome_empresa || '',
    job.descriptionSnippet || job.descricao_vaga || '',
    job.sourceRepo || '',
    job.platform || ''
  ]
    .join(' ')
    .toLowerCase();
  const normCombined = normalizeText(rawCombined);

  if (techList.length > 0) {
    const anyTechMatches = techList.some((term) => matchesSingleTerm(rawCombined, normCombined, term));
    if (!anyTechMatches) return false;
  }

  if (keywordList.length > 0) {
    const anyKeywordMatches = keywordList.some((term) =>
      matchesSingleTerm(rawCombined, normCombined, term)
    );
    if (!anyKeywordMatches) return false;
  }

  if (termoBusca) {
    const stopwords = new Set(['de', 'da', 'do', 'em', 'para', 'com', 'e', 'a', 'o', 'na', 'no']);
    const tokens = termoBusca
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t && !stopwords.has(normalizeText(t)));

    if (tokens.length > 0) {
      const allTokensMatch = tokens.every((tok) => matchesSingleTerm(rawCombined, normCombined, tok));
      if (!allTokensMatch) return false;
    }
  }

  return true;
}

function matchesJobFilters(job, options = {}) {
  if (!job || job.vaga_encerrada) return false;
  const maxAgeDays = options.maxAgeDays ?? options.maxJobAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  if (!isWithinMaxAge(job, maxAgeDays, { allowUnknownDate: options.allowUnknownDate ?? true })) {
    return false;
  }
  if (!matchesLevelFilter(job, options.levels || options.level, options)) {
    return false;
  }
  if (!matchesLocationFilter(job, options.locationFilter)) {
    return false;
  }
  if (
    options.formaTrabalho &&
    ['remoto', 'hibrido', 'presencial'].includes(normalizeText(options.formaTrabalho))
  ) {
    if (normalizeText(job.workMode || job.forma_trabalho) !== normalizeText(options.formaTrabalho)) {
      return false;
    }
  }
  if (!matchesTechAndKeywordFilters(job, options)) {
    return false;
  }
  return true;
}

function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((a, b) => {
    const ta = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
    const tb = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
    if (tb !== ta) return tb - ta;
    if (a.source === 'meupadrinho' && b.source !== 'meupadrinho') return -1;
    if (b.source === 'meupadrinho' && a.source !== 'meupadrinho') return 1;
    return 0;
  });
}

async function fetchAggregatedJobs(options = {}) {
  const startedAt = Date.now();
  const rawMaxAge = options.maxAgeDays ?? options.maxJobAgeDays;
  const maxAgeDays = rawMaxAge !== undefined ? Number(rawMaxAge) : DEFAULT_MAX_AGE_DAYS;
  const enableLinkCheck = options.enableLinkCheck ?? options.validateLinks ?? true;
  const limit = Number(options.limit) > 0 ? Number(options.limit) : null;
  const seenSet = options.seenIds || options.skipSeenIds || null;

  const levelsOpt = options.levels || (options.level ? [options.level] : undefined);
  const sourceResult = await fetchAllSources({
    ...options,
    levels: levelsOpt,
    maxAgeDays,
    skipSeenIds: seenSet
  });

  const rawJobs = sourceResult.jobs;
  let skippedSeen = 0;
  const unseenJobs = [];

  for (const job of rawJobs) {
    if (seenSet && isJobAlreadySeen(job, seenSet)) {
      skippedSeen += 1;
      continue;
    }
    unseenJobs.push(job);
  }

  const deduped = deduplicateJobs(unseenJobs);

  const allowUnknownDate = options.allowUnknownDate ?? true;
  let filteredStale = 0;
  const matched = [];

  for (const job of deduped) {
    if (!isWithinMaxAge(job, maxAgeDays, { allowUnknownDate })) {
      filteredStale += 1;
      continue;
    }
    if (matchesJobFilters(job, { ...options, levels: levelsOpt, maxAgeDays, allowUnknownDate })) {
      matched.push(job);
    }
  }

  const sorted = sortJobsNewestFirst(matched);

  let finalJobs = sorted;
  let validationStats = { checked: 0, open: 0, closed: 0, inconclusive: 0 };

  if (enableLinkCheck && sorted.length > 0) {
    const configuredCap = Math.max(
      1,
      Math.min(100, Math.floor(Number(options.maxCandidatesToValidate) || DEFAULT_MAX_VALIDATE_BATCH))
    );
    const candidateCap = Math.min(
      sorted.length,
      configuredCap,
      limit ? Math.max(limit * 3, limit + 10) : configuredCap
    );

    const candidates = sorted.slice(0, candidateCap);
    const valRes = await validateJobs(candidates, {
      concurrency: options.validationConcurrency || 4,
      timeoutMs: options.validationTimeoutMs || 6500,
      limitValid: limit ? limit + 4 : undefined
    });

    validationStats = valRes.stats;
    finalJobs = [];

    for (const vj of valRes.validJobs) {
      if (!isWithinMaxAge(vj, maxAgeDays, { allowUnknownDate })) {
        filteredStale += 1;
        continue;
      }
      finalJobs.push(vj);
    }
  }

  const limitedJobs = limit ? finalJobs.slice(0, limit) : finalJobs;
  const perSourceMatched = {};
  for (const j of limitedJobs) {
    perSourceMatched[j.source] = (perSourceMatched[j.source] || 0) + 1;
  }

  const stats = {
    timestamp: new Date().toISOString(),
    enabledSources: sourceResult.enabledSources,
    perSourceRaw: sourceResult.perSourceCounts,
    perSourceMatched,
    totalRaw: rawJobs.length,
    skippedSeen,
    afterDedup: deduped.length,
    afterFilters: matched.length,
    filteredStale,
    validation: validationStats,
    filteredClosed: validationStats.closed,
    returned: limitedJobs.length,
    durationMs: Date.now() - startedAt
  };

  lastFetchStats = stats;
  return { jobs: limitedJobs, stats };
}

/**
 * Backward-compatible wrapper returning normalized job arrays.
 */
async function fetchLatestJobs(options = {}) {
  const page = Number(options.page) || 0;
  if (page > 0) {
    return [];
  }

  const levels = options.levels || (options.level ? [options.level] : undefined);
  const { jobs } = await fetchAggregatedJobs({
    ...options,
    levels
  });
  return jobs;
}

/**
 * Backward-compatible wrapper returning up to `count` validated matching jobs.
 */
async function fetchJobsWithPaging(filterOptions = {}, count = 5) {
  const limit = Math.max(1, Math.min(Number(count) || 5, 20));
  const { jobs } = await fetchAggregatedJobs({
    ...filterOptions,
    limit
  });
  return jobs;
}

/**
 * Resolves details for a Meu Padrinho nano_id or validates an already-normalized job.
 */
async function fetchJobDetails(nanoIdOrJob) {
  if (!nanoIdOrJob) return null;

  if (typeof nanoIdOrJob === 'object') {
    if (nanoIdOrJob.vaga_encerrada) return null;
    if (nanoIdOrJob.source && nanoIdOrJob.source !== 'meupadrinho') {
      return nanoIdOrJob;
    }
    const id = nanoIdOrJob.nano_id || nanoIdOrJob.sourceId;
    if (!id) return nanoIdOrJob;
    const detail = await fetchMeuPadrinhoDetail(id);
    return detail ? normalizeMeuPadrinhoItem(nanoIdOrJob, detail) : nanoIdOrJob;
  }

  const idStr = String(nanoIdOrJob);
  if (/^(li|solides|gupy|gh|lever|vagas|url):/.test(idStr) || idStr.includes('#')) {
    return null;
  }

  const detail = await fetchMeuPadrinhoDetail(idStr);
  if (!detail) return null;
  return normalizeMeuPadrinhoItem(detail, detail);
}

function formatPublishedDate(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function formatJobMessage(job) {
  if (!job) return '';

  const title = job.title || job.titulo_vaga || 'Vaga em Tecnologia';
  const company = job.company || job.nome_empresa || job.empresa_nome || 'Empresa Confidencial';
  const level = job.nivel_vaga || job.nivel || job.level || 'Geral';
  const role = job.cargo || '';
  const rawMode = job.workMode || job.forma_trabalho || 'nao_informado';
  const mode = rawMode === 'nao_informado' ? 'NÃO INFORMADO' : String(rawMode).toUpperCase();
  const location = job.location || job.local || 'Brasil';
  const salaryVal = job.salary || job.salario;
  const salary = salaryVal ? `💰 *Salário:* ${salaryVal}\n` : '';
  const platformVal = job.platform || job.plataforma;
  const platform = platformVal ? ` (${platformVal})` : '';
  const link =
    job.link_vaga ||
    job.applyUrl ||
    job.url ||
    job.link_plataforma_publicado ||
    `https://meupadrinho.com.br/vagas/${job.slug || job.nano_id}`;

  const highDemand =
    job.highDemand || job.alto_indice_candidaturas
      ? `⚠️ *Alerta:* Alta concorrência (+100 candidaturas). Candidate-se rápido!\n`
      : '';

  const langBadge =
    job.language === 'en' ? `🌎 *Idioma:* Inglês (Remoto Internacional)\n` : '';

  let techText = '';
  const techsArr =
    Array.isArray(job.techs) && job.techs.length > 0
      ? job.techs
      : job.requisitos_tecnicos
      ? String(job.requisitos_tecnicos)
          .split(';')
          .map((t) => t.trim())
          .filter(Boolean)
      : [];

  if (techsArr.length > 0) {
    techText = `🛠️ *Techs:* ${techsArr.slice(0, 6).join(', ')}\n`;
  }

  const pubDate = formatPublishedDate(job.publishedAt || job.createdAt);
  const dateLine = pubDate ? `📅 *Publicada:* ${pubDate}\n` : '';
  const sourceLine = job.sourceLabel ? `📌 *Fonte:* ${job.sourceLabel}\n` : '';
  const originLine =
    job.sourceUrl && job.sourceUrl !== link ? `🔎 *Post original:* ${job.sourceUrl}\n` : '';
  const directEmail = job.applyEmail || (job.applyContact && String(job.applyContact).includes('@') ? job.applyContact : null);
  const emailLine = directEmail ? `📧 *Email direto:* ${directEmail}\n` : '';
  const subjectLine = job.applySubject ? `✉️ *Assunto:* ${job.applySubject}\n` : '';

  return sanitizeDashes(
    `🚀 *VAGA: ${title}*\n\n` +
      `🏢 *Empresa:* ${company}${platform}\n` +
      `🎯 *Nível / Área:* ${level}${role ? ` (${role})` : ''}\n` +
      `📍 *Local:* ${location} (${mode})\n` +
      langBadge +
      salary +
      techText +
      dateLine +
      highDemand +
      `\n👉 *Candidatar-se:* ${link}\n` +
      emailLine +
      subjectLine +
      originLine +
      sourceLine +
      `───────────────`
  );
}

const DIRECT_STACK_BONUS_REGEXES = [
  { label: 'AI/LLM', regex: /\b(ai|llm|agents|machine learning|deep learning|ia|openai|rag|langchain)\b/i },
  { label: 'Python', regex: /\bpython\b/i },
  { label: 'TypeScript/Node/React', regex: /\b(typescript|node\.?js|react|next\.?js)\b/i },
  { label: 'Go', regex: /\b(golang|\bgo\b)\b/i },
  { label: 'Cloud/Docker/K8s', regex: /\b(aws|gcp|azure|docker|kubernetes|k8s|terraform)\b/i },
  { label: 'PostgreSQL/SQL', regex: /\b(postgresql|postgres|sql)\b/i }
];

function scoreDirectJob(job) {
  let score = 0;
  const reasons = [];

  const pubStr = job.publishedAt || job.createdAt;
  if (pubStr) {
    const ms = new Date(pubStr).getTime();
    if (!Number.isNaN(ms)) {
      const ageHours = Math.max(0, (Date.now() - ms) / 3600000);
      if (ageHours <= 24) {
        score += 30;
        reasons.push('Publicada <24h');
      } else if (ageHours <= 48) {
        score += 24;
        reasons.push('Publicada <48h');
      } else if (ageHours <= 72) {
        score += 18;
        reasons.push('Publicada <72h');
      } else if (ageHours <= 168) {
        score += 12;
        reasons.push('Recente (<=7d)');
      } else if (ageHours <= 336) {
        score += 7;
        reasons.push('Ativa (<=14d)');
      } else {
        score += 4;
        reasons.push('Ativa este mes');
      }
    }
  } else {
    score += 14;
    reasons.push('Post ativo de canal');
  }

  const email = job.applyEmail || job.applyContact || '';
  if (isCorporateEmailDomain(email)) {
    score += 20;
    reasons.push('Email corporativo direto');
  } else {
    score += 8;
    reasons.push('Email direto do recrutador');
  }

  if (job.applySubject) {
    score += 10;
    reasons.push('Assunto especificado');
  }

  const stackText = `${job.title || ''} ${(job.techs || []).join(' ')} ${job.descriptionSnippet || ''}`;
  let stackPoints = 0;
  const matched = [];
  for (const s of DIRECT_STACK_BONUS_REGEXES) {
    if (s.regex.test(stackText)) {
      stackPoints += 5;
      matched.push(s.label);
      if (stackPoints >= 15) break;
    }
  }
  if (stackPoints > 0) {
    score += stackPoints;
    reasons.push(`Stack: ${matched.join(', ')}`);
  }

  if (job.salary) {
    score += 15;
    reasons.push('Salário divulgado');
  }

  if (job.isRemote || job.workMode === 'remoto' || job.language === 'pt') {
    score += 10;
    reasons.push(job.isRemote || job.workMode === 'remoto' ? 'Remoto' : 'Brasil');
  }

  return {
    directHotScore: Math.min(100, Math.max(0, score)),
    directHotReasons: reasons
  };
}

function normalizeDirectScope(raw) {
  const s = normalizeText(raw);
  if (!s || s === 'all' || s === 'todos') return 'all';
  if (['br', 'brasil', 'pt', 'nacional'].includes(s)) return 'br';
  if (['gringa', 'en', 'intl', 'internacional', 'global', 'usd', 'eur'].includes(s)) return 'gringa';
  return 'all';
}

async function fetchDirectContactJobs(options = {}) {
  const startedAt = Date.now();
  const scope = normalizeDirectScope(options.scope);
  const limit = Math.max(1, Math.min(Number(options.limit) || 10, 30));
  const rawMaxAge = options.maxAgeDays ?? options.maxJobAgeDays;
  const maxAgeDays = rawMaxAge !== undefined ? Number(rawMaxAge) : 30;
  const validateLinks = options.validateLinks ?? options.enableLinkCheck ?? true;
  const tech = options.tech || options.techFilter || '';
  const query = options.query || options.q || options.termoBusca || '';
  const level = options.level || options.levels || '';
  const includeSap = Boolean(options.includeSap || /\bsap\b/i.test(`${tech} ${query}`));
  const excludeSet =
    options.excludeIds instanceof Set
      ? options.excludeIds
      : new Set(Array.isArray(options.excludeIds) ? options.excludeIds : []);

  const pool = [];
  const tasks = [];

  // 1) Ingested WhatsApp Channel jobs
  const waJobs = getWhatsAppChannelJobs({ maxAgeDays, includeSap });
  for (const wj of waJobs) {
    pool.push(wj);
  }

  // 2) BR & Channel sources that actually contain direct recruiter emails
  if (scope === 'all' || scope === 'br') {
    tasks.push(
      fetchAllSources({
        sources: ['github', 'telegram', 'apinfo', 'devvagas'],
        includeRemoteEn: false,
        maxAgeDays,
        resolveDetails: false,
        termoBusca: typeof query === 'string' ? query : ''
      }).then((res) => {
        for (const j of res.jobs || []) pool.push(j);
      })
    );
  }

  // 3) International / Gringa direct-email source (HN Who is Hiring)
  if (scope === 'all' || scope === 'gringa') {
    tasks.push(
      fetchHotGringaJobs({
        track: 'all',
        portal: 'hnhiring',
        directOnly: true,
        limit: 30,
        maxAgeDays: Math.max(maxAgeDays, 35),
        minScore: 0,
        validateLinks: false
      }).then((res) => {
        for (const j of res.jobs || []) pool.push(j);
      })
    );
  }

  await Promise.allSettled(tasks);

  // Filter strictly to jobs with a valid direct recruiter/founder email
  const directCandidates = [];
  for (const job of pool) {
    if (!job) continue;
    const rawEmail = job.applyEmail || (job.applyContact && String(job.applyContact).includes('@') ? job.applyContact : null);
    if (!rawEmail || !isValidDirectRecruiterEmail(rawEmail)) continue;

    if (isBlocklistedCompany(job.company || '', job.title || '', job.url || '')) continue;
    if (job.isSapOnly && !includeSap) continue;
    if (!isWithinMaxAge(job, maxAgeDays, { allowUnknownDate: true })) continue;

    const jobLang = job.language || 'pt';
    if (scope === 'br' && jobLang !== 'pt' && !['whatsapp_channel', 'github', 'devvagas', 'apinfo'].includes(job.source)) {
      continue;
    }
    if (scope === 'gringa' && jobLang !== 'en' && !['hnhiring', 'workatastartup', 'getonbrd', 'hiringcafe', 'wellfound', 'remotive', 'himalayas', 'landingjobs', 'workinestonia', 'relocateme', 'arbeitnow_visa'].includes(job.source)) {
      continue;
    }

    if (level && !matchesLevelFilter(job, level, { includeUnspecifiedLevel: true })) continue;
    if (!matchesTechAndKeywordFilters(job, { techFilter: tech, termoBusca: query })) continue;

    const cleanEmail = rawEmail.trim().toLowerCase();
    const isCorp = isCorporateEmailDomain(cleanEmail);
    const enriched = {
      ...job,
      applyEmail: cleanEmail,
      applyContact: cleanEmail,
      hasDirectEmail: true,
      isCorporateEmail: isCorp
    };

    const { directHotScore, directHotReasons } = scoreDirectJob(enriched);
    directCandidates.push({
      ...enriched,
      directHotScore,
      directHotReasons
    });
  }

  // Deduplicate by email+title AND canonical keys
  const deduped = [];
  const seenKeys = new Map();
  for (const job of directCandidates) {
    const emailTitleKey = `em:${job.applyEmail}:${normalizeText(job.title).slice(0, 50)}`;
    const keys = [emailTitleKey, ...getJobDedupKeys(job)];
    if (excludeSet.size > 0 && keys.some((k) => excludeSet.has(k))) continue;

    let existingIdx = -1;
    for (const k of keys) {
      if (seenKeys.has(k)) {
        existingIdx = seenKeys.get(k);
        break;
      }
    }
    if (existingIdx === -1) {
      const idx = deduped.length;
      deduped.push(job);
      for (const k of keys) seenKeys.set(k, idx);
    } else if (job.directHotScore > deduped[existingIdx].directHotScore) {
      deduped[existingIdx] = job;
    }
  }

  deduped.sort((a, b) => {
    if (b.directHotScore !== a.directHotScore) return b.directHotScore - a.directHotScore;
    const ta = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
    const tb = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
    return tb - ta;
  });

  let finalJobs = deduped;
  let filteredClosed = 0;

  if (validateLinks && deduped.length > 0) {
    const candidates = deduped.slice(0, Math.min(deduped.length, limit + 8));
    const valRes = await validateJobs(candidates, {
      concurrency: 4,
      timeoutMs: 6000,
      limitValid: limit + 2
    });
    finalJobs = valRes.validJobs;
    filteredClosed = valRes.stats.closed;
  }

  const sliced = finalJobs.slice(0, limit);
  const sourcesBreakdown = {};
  for (const j of sliced) {
    const src = j.source || j.portalId || 'unknown';
    sourcesBreakdown[src] = (sourcesBreakdown[src] || 0) + 1;
  }

  return {
    jobs: sliced,
    stats: {
      timestamp: new Date().toISOString(),
      scope,
      totalDirectFound: directCandidates.length,
      afterDedup: deduped.length,
      afterFilter: deduped.length,
      filteredClosed,
      sourcesBreakdown,
      channelJobsCount: waJobs.length,
      returned: sliced.length,
      durationMs: Date.now() - startedAt
    }
  };
}

function formatDirectJobMessage(job) {
  if (!job) return '';
  const score = job.directHotScore ?? 70;
  const email = job.applyEmail || job.applyContact || '';
  const subjectLine = job.applySubject ? `✉️ *Assunto sugerido:* ${job.applySubject}\n` : '';
  const salaryLine = job.salary ? `💰 *Salário:* ${job.salary}\n` : '';
  const techsArr = Array.isArray(job.techs) ? job.techs : [];
  const techsLine = techsArr.length > 0 ? `🛠️ *Techs:* ${techsArr.slice(0, 6).join(', ')}\n` : '';
  const level = job.nivel_vaga || job.nivel || job.level || 'Geral';
  const rawMode = job.workMode || job.forma_trabalho || 'nao_informado';
  const mode = rawMode === 'nao_informado' ? 'NÃO INFORMADO' : String(rawMode).toUpperCase();
  const location = job.location || job.local || 'Brasil';
  const pubDate = formatPublishedDate(job.publishedAt || job.createdAt);
  const dateLine = pubDate ? `📅 *Publicada:* ${pubDate}\n` : '';
  const reasonsLine =
    Array.isArray(job.directHotReasons) && job.directHotReasons.length > 0
      ? `✨ *Destaques:* ${job.directHotReasons.slice(0, 3).join(' | ')}\n`
      : '';
  const refUrl = job.applyUrl || job.url || job.sourceUrl;
  const refLine = refUrl && !String(refUrl).startsWith('mailto:') ? `🔗 *Referência:* ${refUrl}\n` : '';
  const sourceLabel = job.sourceLabel || job.portalName || job.source || 'Canal Direto';

  return sanitizeDashes(
    `📩 *VAGA DIRETA ${score}/100*\n` +
      `🚀 *${job.title}*\n\n` +
      `🏢 *Empresa:* ${job.company} (${sourceLabel})\n` +
      `📧 *Enviar CV para:* ${email}\n` +
      subjectLine +
      `🎯 *Nível:* ${level} | 📍 *Local:* ${location} (${mode})\n` +
      salaryLine +
      techsLine +
      dateLine +
      reasonsLine +
      `\n` +
      refLine +
      `───────────────`
  );
}

function getLastFetchStats() {
  return lastFetchStats;
}

module.exports = {
  // Backward-compatible exports
  fetchLatestJobs,
  fetchJobsWithPaging,
  fetchJobDetails,
  formatJobMessage,

  // New multi-source & validation exports
  fetchAggregatedJobs,
  validateJobUrl: validateUrl,
  validateJobs,
  getAvailableSources,
  getEnabledSourceList,
  getLastFetchStats,
  canonicalizeJobUrl: canonicalizeUrl,
  buildCanonicalId,
  deduplicateJobs,
  isJobAlreadySeen,
  getJobDedupKeys,
  isWithinMaxAge,
  matchesLevelFilter,
  matchesLocationFilter,
  matchesTechAndKeywordFilters,
  matchesJobFilters,
  clearCaches: () => {
    clearSourceCaches();
    clearValidatorCache();
    clearGringaCaches();
  },
  SOURCES,
  TELEGRAM_CHANNELS,

  // Phase 2 Gringa engine exports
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

  // Phase 3 Channel & Direct-Email exports
  MAX_CHANNEL_JOBS,
  parseChannelJobPost,
  analyzeChannelJobPost,
  ingestWhatsAppChannelMessage,
  getWhatsAppChannelJobs,
  getChannelIngestionStats,
  exportChannelJobs,
  hydrateChannelJobs,
  clearChannelJobs,
  extractDirectEmailAndSubject,
  isCorporateEmailDomain,
  isValidDirectRecruiterEmail,
  fetchDirectContactJobs,
  formatDirectJobMessage,
  scoreDirectJob
};
