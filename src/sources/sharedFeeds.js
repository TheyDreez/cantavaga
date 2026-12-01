'use strict';

const axios = require('axios');
const { stripHtmlToText } = require('../jobValidator');

const USER_AGENT = 'CantaVaga/1.0 (+https://github.com/TheyDreez/cantavaga)';

const FEED_TTL_MS = 12 * 60 * 1000;
const feedCache = new Map();

function getCached(key) {
  const entry = feedCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    feedCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value, ttlMs = FEED_TTL_MS) {
  if (feedCache.size >= 40) {
    const oldest = feedCache.keys().next().value;
    if (oldest !== undefined) feedCache.delete(oldest);
  }
  feedCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function toIsoDate(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const d = new Date(raw < 1e12 ? raw * 1000 : raw);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const str = String(raw).trim();
  if (/^\d{10,13}$/.test(str)) {
    const n = Number(str);
    const d = new Date(n < 1e12 ? n * 1000 : n);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#x2F;/gi, '/')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/gi, '&');
}

function sanitizeDashes(str) {
  return String(str || '').replace(/[\u2013\u2014\u2015\u2212]/g, '-');
}

function extractXmlTag(block, tag) {
  const m = String(block || '').match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  if (!m) return '';
  return decodeEntities(m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1')).trim();
}

async function fetchWwrRawItems() {
  const key = 'shared:wwr';
  const hit = getCached(key);
  if (hit) return hit;

  const feeds = [
    'https://weworkremotely.com/categories/remote-programming-jobs.rss',
    'https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss'
  ];
  const seen = new Set();
  const parsed = [];
  let okResponses = 0;

  for (const feedUrl of feeds) {
    try {
      const res = await axios.get(feedUrl, {
        timeout: 8500,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      if (res.status !== 200 || typeof res.data !== 'string') continue;
      okResponses += 1;

      const items = res.data.split(/<item>/i).slice(1);
      for (const rawItem of items) {
        const block = rawItem.split(/<\/item>/i)[0] || '';
        const link = extractXmlTag(block, 'link') || extractXmlTag(block, 'guid');
        if (!link || seen.has(link)) continue;
        seen.add(link);

        const rawTitle = sanitizeDashes(extractXmlTag(block, 'title'));
        if (!rawTitle) continue;

        let company = 'Remote Tech Company';
        let title = rawTitle;
        const colonIdx = rawTitle.indexOf(':');
        if (colonIdx > 1 && colonIdx < 60) {
          company = rawTitle.slice(0, colonIdx).trim();
          title = rawTitle.slice(colonIdx + 1).trim();
        }

        parsed.push({
          link,
          title,
          company,
          region: sanitizeDashes(extractXmlTag(block, 'region') || 'Worldwide'),
          category: sanitizeDashes(extractXmlTag(block, 'category') || ''),
          pubDate: toIsoDate(extractXmlTag(block, 'pubDate')),
          descriptionPlain: sanitizeDashes(stripHtmlToText(extractXmlTag(block, 'description'))).slice(0, 1800)
        });
      }
    } catch {
      // Isola erro de um feed RSS
    }
  }

  if (okResponses > 0) {
    setCached(key, parsed);
  }
  return parsed;
}

async function fetchRemotiveRawItems() {
  const key = 'shared:remotive';
  const hit = getCached(key);
  if (hit) return hit;

  try {
    const res = await axios.get('https://remotive.com/api/remote-jobs?category=software-dev', {
      timeout: 8500,
      validateStatus: () => true,
      headers: { 'User-Agent': USER_AGENT }
    });
    if (res.status !== 200 || !Array.isArray(res.data?.jobs)) return [];

    const parsed = res.data.jobs.map((j) => ({
      id: j.id,
      title: sanitizeDashes(j.title || ''),
      company: sanitizeDashes(j.company_name || 'Remote Company'),
      location: sanitizeDashes(j.candidate_required_location || ''),
      salary: j.salary ? sanitizeDashes(j.salary) : null,
      url: j.url,
      tags: Array.isArray(j.tags) ? j.tags : [],
      pubDate: toIsoDate(j.publication_date),
      descriptionPlain: sanitizeDashes(stripHtmlToText(j.description || '')).slice(0, 1800)
    }));

    setCached(key, parsed);
    return parsed;
  } catch {
    return [];
  }
}

async function fetchHimalayasRawItems(pages = 2) {
  const key = `shared:himalayas:${pages}`;
  const hit = getCached(key);
  if (hit) return hit;

  const parsed = [];
  const seen = new Set();
  let okResponses = 0;

  for (let p = 0; p < pages; p += 1) {
    const offset = p * 20;
    try {
      const res = await axios.get(`https://himalayas.app/jobs/api?limit=20&offset=${offset}`, {
        timeout: 8500,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      if (res.status !== 200 || !Array.isArray(res.data?.jobs)) continue;
      okResponses += 1;

      for (const j of res.data.jobs) {
        const uid = j?.guid || j?.applicationLink;
        if (!uid || seen.has(uid)) continue;
        seen.add(uid);

        parsed.push({
          guid: j.guid || null,
          url: j.applicationLink || j.guid,
          title: sanitizeDashes(j.title || ''),
          company: sanitizeDashes(j.companyName || 'Remote Company'),
          categories: Array.isArray(j.categories) ? j.categories : [],
          seniority: Array.isArray(j.seniority) ? j.seniority : [],
          locationRestrictions: Array.isArray(j.locationRestrictions) ? j.locationRestrictions : [],
          timezoneRestrictions: Array.isArray(j.timezoneRestrictions) ? j.timezoneRestrictions : [],
          minSalary: j.minSalary || null,
          maxSalary: j.maxSalary || null,
          currency: j.currency || 'USD',
          pubDate: toIsoDate(j.pubDate),
          expiryDate: toIsoDate(j.expiryDate),
          descriptionPlain: sanitizeDashes(stripHtmlToText(j.excerpt || j.description || '')).slice(0, 1800)
        });
      }
    } catch {
      // Isola erro por pagina
    }
  }

  if (okResponses > 0) {
    setCached(key, parsed);
  }
  return parsed;
}

async function fetchArbeitnowRawItems() {
  const key = 'shared:arbeitnow';
  const hit = getCached(key);
  if (hit) return hit;

  try {
    const res = await axios.get('https://www.arbeitnow.com/api/job-board-api?page=1', {
      timeout: 8500,
      validateStatus: () => true,
      headers: { 'User-Agent': USER_AGENT }
    });
    if (res.status !== 200 || !Array.isArray(res.data?.data)) return [];

    const parsed = res.data.data.map((j) => ({
      slug: j.slug,
      url: j.url,
      title: sanitizeDashes(j.title || ''),
      company: sanitizeDashes(j.company_name || 'EU Tech Company'),
      location: sanitizeDashes(j.location || ''),
      remote: Boolean(j.remote),
      tags: Array.isArray(j.tags) ? j.tags : [],
      jobTypes: Array.isArray(j.job_types) ? j.job_types : [],
      createdAt: toIsoDate(j.created_at),
      descriptionPlain: sanitizeDashes(stripHtmlToText(j.description || '')).slice(0, 2000)
    }));

    setCached(key, parsed);
    return parsed;
  } catch {
    return [];
  }
}

function clearSharedFeedsCache() {
  feedCache.clear();
}

module.exports = {
  USER_AGENT,
  toIsoDate,
  decodeEntities,
  sanitizeDashes,
  fetchWwrRawItems,
  fetchRemotiveRawItems,
  fetchHimalayasRawItems,
  fetchArbeitnowRawItems,
  clearSharedFeedsCache
};
