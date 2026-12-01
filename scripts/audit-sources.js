'use strict';

const axios = require('axios');
const {
  SOURCES,
  GITHUB_REPOS,
  TELEGRAM_CHANNELS,
  fetchFromSource
} = require('../src/jobSources');
const {
  GRINGA_PORTALS,
  fetchHotGringaJobs
} = require('../src/gringaEngine');
const {
  ATS_CATALOG,
  fetchAshbyOrg,
  fetchGreenhouseOrg,
  fetchLeverOrg
} = require('../src/sources/atsBoards');
const {
  fetchNoFluffJobsRaw
} = require('../src/sources/extraFeeds');
const { USER_AGENT, toIsoDate } = require('../src/sources/sharedFeeds');

const NOW = Date.now();
const DAY_MS = 24 * 60 * 60 * 1000;

function countFresh(jobs) {
  let fresh7d = 0;
  let fresh14d = 0;
  let updatedOnly = 0;
  let withoutDate = 0;

  for (const job of jobs || []) {
    if (job?.dateFromUpdatedOnly) {
      updatedOnly += 1;
      continue;
    }
    const iso = toIsoDate(job?.publishedAt || job?.createdAt || job?.posted || job?.pubDate);
    if (!iso) {
      withoutDate += 1;
      continue;
    }
    const ts = new Date(iso).getTime();
    if (Number.isNaN(ts)) {
      withoutDate += 1;
      continue;
    }
    const age = NOW - ts;
    if (age <= 7 * DAY_MS) fresh7d += 1;
    if (age <= 14 * DAY_MS) fresh14d += 1;
  }

  return { fresh7d, fresh14d, updatedOnly, withoutDate };
}

function classify(total, fresh14d, updatedOnly = 0) {
  if (total === 0) return 'REMOVER (0 vagas)';
  if (fresh14d === 0 && updatedOnly > 0) return 'REVISAR (so updated_at)';
  if (fresh14d === 0) return 'REVISAR (sem <=14d)';
  if (fresh14d >= 5) return 'MANTER (forte)';
  return 'REVISAR (baixo volume)';
}

async function auditSources() {
  const rows = [];
  for (const id of Object.keys(SOURCES)) {
    const started = Date.now();
    try {
      const jobs = await fetchFromSource(id, { resolveDetails: false, includeRemoteEn: true, maxAgeDays: 30 });
      const d = countFresh(jobs);
      rows.push({
        source: id,
        lang: SOURCES[id].language,
        total: jobs.length,
        fresh7d: d.fresh7d,
        fresh14d: d.fresh14d,
        updatedOnly: d.updatedOnly,
        noDate: d.withoutDate,
        emails: jobs.filter((j) => Boolean(j.applyEmail)).length,
        ms: Date.now() - started,
        status: classify(jobs.length, d.fresh14d, d.updatedOnly)
      });
    } catch (err) {
      rows.push({
        source: id,
        lang: SOURCES[id].language,
        total: 0,
        fresh7d: 0,
        fresh14d: 0,
        updatedOnly: 0,
        noDate: 0,
        emails: 0,
        ms: Date.now() - started,
        status: `ERRO (${err.message})`
      });
    }
  }
  return rows;
}

async function auditAtsCatalog() {
  const rows = [];
  for (const [bucket, providers] of Object.entries(ATS_CATALOG)) {
    for (const [provider, orgs] of Object.entries(providers)) {
      for (const org of orgs) {
        const started = Date.now();
        let items = [];
        if (provider === 'ashby') items = await fetchAshbyOrg(org);
        else if (provider === 'greenhouse') items = await fetchGreenhouseOrg(org, { withContent: false });
        else if (provider === 'lever') items = await fetchLeverOrg(org);
        const d = countFresh(items);
        rows.push({
          bucket,
          provider,
          org,
          jobs: items.length,
          fresh14d: d.fresh14d,
          updatedOnly: d.updatedOnly,
          ms: Date.now() - started,
          status: items.length > 0 ? 'MANTER' : 'REVISAR (0/erro)'
        });
      }
    }
  }
  return rows;
}

async function auditExtraFeeds() {
  const checks = [
    { name: 'nofluffjobs', fn: fetchNoFluffJobsRaw }
  ];
  const rows = [];
  for (const c of checks) {
    const started = Date.now();
    const items = await c.fn();
    const d = countFresh(items);
    rows.push({
      feed: c.name,
      items: items.length,
      fresh14d: d.fresh14d,
      ms: Date.now() - started,
      status: items.length > 0 ? 'MANTER' : 'REVISAR (0/bloqueado)'
    });
  }
  return rows;
}

async function auditGitHubRepos() {
  const rows = [];
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  for (const repo of GITHUB_REPOS) {
    const started = Date.now();
    try {
      const res = await axios.get(
        `https://api.github.com/repos/${repo}/issues?state=open&per_page=20&sort=created&direction=desc`,
        {
          timeout: 8000,
          validateStatus: () => true,
          headers
        }
      );
      if (res.status !== 200 || !Array.isArray(res.data)) {
        rows.push({
          repo,
          http: res.status,
          fresh14d: 0,
          fresh30d: 0,
          ms: Date.now() - started,
          status: `REVISAR (HTTP ${res.status})`
        });
        continue;
      }
      const issues = res.data.filter((i) => i && !i.pull_request);
      const fresh14d = issues.filter((i) => NOW - new Date(i.created_at).getTime() <= 14 * DAY_MS).length;
      const fresh30d = issues.filter((i) => NOW - new Date(i.created_at).getTime() <= 30 * DAY_MS).length;
      rows.push({
        repo,
        http: res.status,
        fresh14d,
        fresh30d,
        ms: Date.now() - started,
        status: fresh14d >= 3 ? 'MANTER' : fresh30d >= 2 ? 'REVISAR' : 'INATIVO (>30d)'
      });
    } catch (err) {
      rows.push({
        repo,
        http: 'ERR',
        fresh14d: 0,
        fresh30d: 0,
        ms: Date.now() - started,
        status: `ERRO (${err.message})`
      });
    }
  }
  return rows;
}

async function auditTelegramChannels() {
  const rows = [];
  for (const ch of TELEGRAM_CHANNELS) {
    const started = Date.now();
    try {
      const res = await axios.get(`https://t.me/s/${ch.username}`, {
        timeout: 8000,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
      });
      const html = typeof res.data === 'string' ? res.data : '';
      const dates = [...html.matchAll(/<time[^>]+datetime="([^"]+)"/gi)].map((m) => m[1]);
      const fresh14d = dates.filter((d) => NOW - new Date(d).getTime() <= 14 * DAY_MS).length;
      rows.push({
        channel: `@${ch.username}`,
        http: res.status,
        posts: dates.length,
        fresh14d,
        ms: Date.now() - started,
        status:
          res.status !== 200 || dates.length === 0
            ? `REVISAR (HTTP ${res.status})`
            : fresh14d >= 3
            ? 'MANTER'
            : 'INATIVO (<3 em 14d)'
      });
    } catch (err) {
      rows.push({
        channel: `@${ch.username}`,
        http: 'ERR',
        posts: 0,
        fresh14d: 0,
        ms: Date.now() - started,
        status: `ERRO (${err.message})`
      });
    }
  }
  return rows;
}

async function auditGringaPortals() {
  const rows = [];
  for (const portal of GRINGA_PORTALS) {
    const started = Date.now();
    try {
      const res = await fetchHotGringaJobs({
        track: portal.track,
        portal: portal.id,
        limit: 30,
        maxAgeDays: 14,
        minScore: 0,
        validateLinks: false
      });
      const st = res.stats?.portalsStatus?.[portal.id] || {};
      const d = countFresh(res.jobs);
      rows.push({
        portal: portal.id,
        track: portal.track,
        raw: st.raw || 0,
        eligible: st.eligible || 0,
        returned: res.jobs.length,
        fresh14d: d.fresh14d,
        updatedOnly: d.updatedOnly,
        ms: Date.now() - started,
        status: classify(st.eligible || 0, d.fresh14d, d.updatedOnly)
      });
    } catch (err) {
      rows.push({
        portal: portal.id,
        track: portal.track,
        raw: 0,
        eligible: 0,
        returned: 0,
        fresh14d: 0,
        updatedOnly: 0,
        ms: Date.now() - started,
        status: `ERRO (${err.message})`
      });
    }
  }
  return rows;
}

async function main() {
  console.log('=== 1. FONTES BR E REMOTO GERAL ===');
  console.table(await auditSources());
  console.log('\n=== 2. ATS CATALOG (POR ORG) ===');
  console.table(await auditAtsCatalog());
  console.log('\n=== 3. EXTRA FEEDS ===');
  console.table(await auditExtraFeeds());
  console.log('\n=== 4. REPOSITORIOS GITHUB BR ===');
  console.table(await auditGitHubRepos());
  console.log('\n=== 5. CANAIS TELEGRAM WEB ===');
  console.table(await auditTelegramChannels());
  console.log('\n=== 6. PORTAIS GRINGA ===');
  console.table(await auditGringaPortals());
}

main().catch((err) => {
  console.error('Falha na auditoria:', err);
  process.exit(1);
});
