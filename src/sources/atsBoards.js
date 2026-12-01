'use strict';

const axios = require('axios');
const { stripHtmlToText } = require('../jobValidator');
const { USER_AGENT, toIsoDate, sanitizeDashes } = require('./sharedFeeds');

const ATS_CACHE_TTL_MS = 15 * 60 * 1000;
const atsCache = new Map();

const ORG_DISPLAY_NAMES = {
  vtex: 'VTEX',
  nubank: 'Nubank',
  gympass: 'Wellhub (Gympass)',
  mercadolibre: 'Mercado Livre',
  quintoandar: 'QuintoAndar',
  olxbrasil: 'OLX Brasil',
  ciandt: 'CI&T',
  gitlab: 'GitLab',
  n8n: 'n8n',
  n26: 'N26',
  elevenlabs: 'ElevenLabs',
  ubiminds: 'Ubiminds',
  tryjeeves: 'Jeeves',
  posthog: 'PostHog',
  datadog: 'Datadog',
  cloudflare: 'Cloudflare',
  mongodb: 'MongoDB'
};

const ATS_CATALOG = {
  br: {
    greenhouse: ['vtex', 'gympass', 'brex', 'quintoandar', 'stone'],
    lever: ['ciandt', 'loadsmart', 'neon'],
    ashby: []
  },
  remote: {
    ashby: [
      'linear',
      'resend',
      'plane',
      'railway',
      'n8n',
      'lovable',
      'elevenlabs',
      'vanta'
    ],
    greenhouse: [
      'gitlab',
      'vercel',
      'discord',
      'cloudflare',
      'elastic',
      'mongodb',
      'vtex',
      'brex',
      'airtable'
    ],
    lever: ['neon', 'ciandt', 'tryjeeves', 'loadsmart']
  },
  visa: {
    greenhouse: ['adyen', 'datadog', 'stripe', 'wise', 'n26'],
    ashby: ['n8n', 'elevenlabs', 'linear'],
    lever: ['spotify', 'palantir']
  }
};

function getCached(key) {
  const entry = atsCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    atsCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  if (atsCache.size >= 160) {
    const oldest = atsCache.keys().next().value;
    if (oldest !== undefined) atsCache.delete(oldest);
  }
  atsCache.set(key, { value, expiresAt: Date.now() + ATS_CACHE_TTL_MS });
}

function titleCaseSlug(slug) {
  return String(slug || '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function displayCompanyName(org) {
  const key = String(org || '').trim().toLowerCase();
  return ORG_DISPLAY_NAMES[key] || titleCaseSlug(org);
}

async function fetchAshbyOrg(org) {
  const normOrg = String(org || '').trim();
  const key = `ats:ashby:${normOrg.toLowerCase()}`;
  const hit = getCached(key);
  if (hit) return hit;

  try {
    const res = await axios.get(
      `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(normOrg)}?includeCompensation=true`,
      { timeout: 7500, validateStatus: () => true, headers: { 'User-Agent': USER_AGENT } }
    );
    if (res.status === 429 || res.status >= 500) {
      return [];
    }
    if (res.status !== 200 || !Array.isArray(res.data?.jobs)) {
      setCached(key, []);
      return [];
    }

    const parsed = res.data.jobs
      .filter((j) => j && j.isListed !== false)
      .map((j) => ({
        provider: 'ashby',
        org: normOrg,
        id: String(j.id),
        company: displayCompanyName(normOrg),
        title: sanitizeDashes(j.title || ''),
        department: sanitizeDashes([j.department, j.team].filter(Boolean).join(' ')),
        location: sanitizeDashes(
          [j.location, ...(j.secondaryLocations || []).map((s) => s.location || s)]
            .filter(Boolean)
            .join(', ')
        ),
        isRemote: Boolean(j.isRemote || /remote/i.test(j.workplaceType || '')),
        salary:
          j.compensation?.compensationTierSummary ||
          j.compensation?.scrapeableCompensationSalarySummary ||
          null,
        url: j.jobUrl || j.applyUrl || '',
        publishedAt: toIsoDate(j.publishedAt),
        dateFromUpdatedOnly: false,
        descriptionPlain: sanitizeDashes(String(j.descriptionPlain || '')).slice(0, 2000)
      }));

    setCached(key, parsed);
    return parsed;
  } catch {
    return [];
  }
}

async function fetchGreenhouseOrg(org, { withContent = true } = {}) {
  const normOrg = String(org || '').trim();
  const key = `ats:gh:${normOrg.toLowerCase()}:${withContent ? 'full' : 'lite'}`;
  const hit = getCached(key);
  if (hit) return hit;

  try {
    const suffix = withContent ? '?content=true' : '';
    const res = await axios.get(
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(normOrg)}/jobs${suffix}`,
      { timeout: 7500, validateStatus: () => true, headers: { 'User-Agent': USER_AGENT } }
    );
    if (res.status === 429 || res.status >= 500) {
      return [];
    }
    if (res.status !== 200 || !Array.isArray(res.data?.jobs)) {
      setCached(key, []);
      return [];
    }

    const parsed = res.data.jobs
      .filter((j) => j && j.id && j.absolute_url)
      .map((j) => {
        const deptNames = Array.isArray(j.departments)
          ? j.departments.map((d) => d?.name || '').filter(Boolean).join(' ')
          : '';
        const loc = sanitizeDashes(j.location?.name || '');
        const desc = withContent && j.content ? stripHtmlToText(j.content).slice(0, 2000) : loc;
        return {
          provider: 'greenhouse',
          org: normOrg,
          id: String(j.id),
          company: displayCompanyName(normOrg),
          title: sanitizeDashes(j.title || ''),
          department: sanitizeDashes(deptNames),
          location: loc,
          isRemote: /remote|remoto/i.test(`${loc} ${j.title || ''}`),
          salary: null,
          url: j.absolute_url,
          publishedAt: toIsoDate(j.first_published || j.updated_at),
          dateFromUpdatedOnly: !j.first_published && Boolean(j.updated_at),
          descriptionPlain: sanitizeDashes(desc)
        };
      });

    setCached(key, parsed);
    return parsed;
  } catch {
    return [];
  }
}

async function fetchLeverOrg(org) {
  const normOrg = String(org || '').trim();
  const key = `ats:lever:${normOrg.toLowerCase()}`;
  const hit = getCached(key);
  if (hit) return hit;

  try {
    const res = await axios.get(
      `https://api.lever.co/v0/postings/${encodeURIComponent(normOrg)}?mode=json`,
      { timeout: 7500, validateStatus: () => true, headers: { 'User-Agent': USER_AGENT } }
    );
    if (res.status === 429 || res.status >= 500) {
      return [];
    }
    if (res.status !== 200 || !Array.isArray(res.data)) {
      setCached(key, []);
      return [];
    }

    const parsed = res.data
      .filter((j) => j && j.id && j.hostedUrl)
      .map((j) => {
        const loc = sanitizeDashes(j.categories?.location || '');
        return {
          provider: 'lever',
          org: normOrg,
          id: String(j.id),
          company: displayCompanyName(normOrg),
          title: sanitizeDashes(j.text || ''),
          department: sanitizeDashes(j.categories?.team || ''),
          location: loc,
          isRemote: j.workplaceType === 'remote' || /remote|remoto/i.test(`${loc} ${j.text || ''}`),
          salary: null,
          url: j.hostedUrl,
          publishedAt: toIsoDate(j.createdAt),
          dateFromUpdatedOnly: false,
          descriptionPlain: sanitizeDashes(String(j.descriptionPlain || '')).slice(0, 2000)
        };
      });

    setCached(key, parsed);
    return parsed;
  } catch {
    return [];
  }
}

async function mapBounded(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function fetchAtsBucket(bucketName, { withGreenhouseContent = true, concurrency = 4 } = {}) {
  const bucket = ATS_CATALOG[bucketName];
  if (!bucket) return [];

  const tasks = [
    ...(bucket.ashby || []).map((org) => () => fetchAshbyOrg(org)),
    ...(bucket.greenhouse || []).map((org) => () =>
      fetchGreenhouseOrg(org, { withContent: withGreenhouseContent })
    ),
    ...(bucket.lever || []).map((org) => () => fetchLeverOrg(org))
  ];

  const chunks = await mapBounded(tasks, concurrency, (fn) => fn());
  return chunks.flat();
}

function clearAtsCache() {
  atsCache.clear();
}

module.exports = {
  ATS_CATALOG,
  ORG_DISPLAY_NAMES,
  displayCompanyName,
  fetchAshbyOrg,
  fetchGreenhouseOrg,
  fetchLeverOrg,
  fetchAtsBucket,
  clearAtsCache
};
