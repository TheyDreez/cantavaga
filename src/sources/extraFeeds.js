'use strict';

const axios = require('axios');
const { USER_AGENT, toIsoDate, sanitizeDashes } = require('./sharedFeeds');

const EXTRA_TTL_MS = 15 * 60 * 1000;
const extraCache = new Map();

function getCached(key) {
  const entry = extraCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    extraCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  if (extraCache.size >= 30) {
    const oldest = extraCache.keys().next().value;
    if (oldest !== undefined) extraCache.delete(oldest);
  }
  extraCache.set(key, { value, expiresAt: Date.now() + EXTRA_TTL_MS });
}

async function fetchNoFluffJobsRaw() {
  const key = 'extra:nofluffjobs';
  const hit = getCached(key);
  if (hit) return hit;

  try {
    const res = await axios.get('https://nofluffjobs.com/api/posting', {
      timeout: 9000,
      validateStatus: () => true,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }
    });
    if (res.status !== 200 || !Array.isArray(res.data?.postings)) return [];
    const list = res.data.postings;
    const parsed = list.slice(0, 120).map((j) => {
      const places = Array.isArray(j.location?.places)
        ? j.location.places.map((p) => [p.city, p.country?.name].filter(Boolean).join(', ')).filter(Boolean)
        : [];
      let salary = null;
      if (j.salary?.from || j.salary?.to) {
        const cur = j.salary.currency || 'EUR';
        salary = `${cur} ${[j.salary.from, j.salary.to].filter(Boolean).join('-')}`;
      }
      return {
        id: j.id || j.url,
        title: sanitizeDashes(j.title || ''),
        company: sanitizeDashes(j.name || 'EU Tech Company'),
        category: sanitizeDashes(j.category || ''),
        technology: sanitizeDashes(j.technology || ''),
        seniority: Array.isArray(j.seniority) ? j.seniority : [],
        fullyRemote: Boolean(j.fullyRemote),
        location: sanitizeDashes(places.join(' / ') || 'Europe'),
        salary,
        currency: j.salary?.currency || 'EUR',
        url: j.url ? `https://nofluffjobs.com/job/${j.url}` : '',
        posted: toIsoDate(j.posted || j.renewed)
      };
    });
    setCached(key, parsed);
    return parsed;
  } catch {
    return [];
  }
}

function clearExtraFeedsCache() {
  extraCache.clear();
}

module.exports = {
  fetchNoFluffJobsRaw,
  clearExtraFeedsCache
};
