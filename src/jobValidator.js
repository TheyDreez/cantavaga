const axios = require('axios');
const crypto = require('crypto');
const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const MAX_MANUAL_REDIRECTS = 5;

const DEFAULT_TIMEOUT_MS = 6500;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_CACHE_MAX = 500;
const DEFAULT_VALID_TTL_MS = 30 * 60 * 1000;
const DEFAULT_INCONCLUSIVE_TTL_MS = 5 * 60 * 1000;
const LINKEDIN_MIN_GAP_MS = 1500;
const MAX_INSPECT_BYTES = 300000;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'ref',
  'refid',
  'referrer',
  'trackingid',
  'trk',
  'trkinfo',
  'source',
  'jobboardsource',
  'origem',
  'gh_src',
  'lever-source',
  'lever-origin',
  's',
  'icid'
]);

function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function isSafeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function extractLinkedInJobId(rawUrl) {
  const str = String(rawUrl || '');
  const viewMatch =
    str.match(/linkedin\.com\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})/i) ||
    str.match(/linkedin\.com\/jobs-guest\/jobs\/api\/jobPosting\/(\d{6,})/i) ||
    str.match(/[?&]currentJobId=(\d{6,})/i);
  return viewMatch ? viewMatch[1] : null;
}

function isSolidesHost(host) {
  const h = String(host || '').toLowerCase();
  return h === 'vagas.solides.com.br' || h.endsWith('.vagas.solides.com.br') || h.endsWith('.solides.jobs');
}

function extractSolidesJobId(rawUrl) {
  const str = String(rawUrl || '');
  const m =
    str.match(/vagas\.solides\.com\.br\/vaga\/(\d+)/i) ||
    str.match(/\.solides\.jobs\/vacancies\/(\d+)/i);
  return m ? m[1] : null;
}

function extractGupyJobId(rawUrl) {
  const str = String(rawUrl || '');
  const direct = str.match(/\.gupy\.io\/jobs\/(\d+)/i);
  if (direct) return direct[1];

  const b64Match = str.match(/\.gupy\.io\/job\/([A-Za-z0-9_-]+=*)/i);
  if (b64Match) {
    try {
      const normalized = b64Match[1].replace(/-/g, '+').replace(/_/g, '/');
      const jsonStr = Buffer.from(normalized, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonStr);
      if (parsed && parsed.jobId) {
        return String(parsed.jobId);
      }
    } catch {
      return null;
    }
  }
  return null;
}

function extractGreenhouseIds(rawUrl) {
  const m = String(rawUrl || '').match(
    /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/([^/?#]+)\/jobs\/(\d+)/i
  );
  if (!m) return null;
  return { board: m[1], jobId: m[2], isEu: /\.eu\.greenhouse\.io/i.test(rawUrl) };
}

function extractLeverIds(rawUrl) {
  const m = String(rawUrl || '').match(
    /jobs(?:\.eu)?\.lever\.co\/([^/?#]+)\/([a-f0-9-]{8,})/i
  );
  if (!m) return null;
  return { board: m[1], jobId: m[2], isEu: /\.eu\.lever\.co/i.test(rawUrl) };
}

function extractVagasComId(rawUrl) {
  const m = String(rawUrl || '').match(/vagas\.com\.br\/vagas\/(v\d+)/i);
  return m ? m[1].toLowerCase() : null;
}

function extractAshbyIds(rawUrl) {
  const m = String(rawUrl || '').match(
    /jobs\.ashbyhq\.com\/([^/?#]+)\/([a-f0-9-]{8,})(?:\/application)?/i
  );
  if (!m) return null;
  return { org: m[1].toLowerCase(), jobId: m[2].toLowerCase() };
}

function extractGetOnBoardSlug(rawUrl) {
  const m = String(rawUrl || '').match(/getonbrd\.com\/jobs\/([^/?#]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function extractLandingJobsSlug(rawUrl) {
  const m = String(rawUrl || '').match(/landing\.jobs\/at\/([^/?#]+)\/([^/?#]+)/i);
  return m ? `${m[1].toLowerCase()}:${m[2].toLowerCase()}` : null;
}

function extractRelocateMeId(rawUrl) {
  const m = String(rawUrl || '').match(/relocate\.me\/[^?#]+-(\d+)(?:\/|\?|$)/i);
  return m ? m[1] : null;
}

function extractWellfoundId(rawUrl) {
  const m = String(rawUrl || '').match(/wellfound\.com\/jobs\/(\d+)/i);
  return m ? m[1] : null;
}

function extractYcIds(rawUrl) {
  const m = String(rawUrl || '').match(/ycombinator\.com\/companies\/([^/?#]+)\/jobs\/([^/?#]+)/i);
  return m ? `${m[1].toLowerCase()}:${m[2].toLowerCase()}` : null;
}

function canonicalizeUrl(rawUrl) {
  if (!isSafeHttpUrl(rawUrl)) return null;

  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();

    const liId = host.includes('linkedin.com') ? extractLinkedInJobId(parsed.href) : null;
    if (liId) {
      return `https://www.linkedin.com/jobs/view/${liId}`;
    }

    const solidesId = isSolidesHost(host) ? extractSolidesJobId(parsed.href) : null;
    if (solidesId) {
      return `https://vagas.solides.com.br/vaga/${solidesId}`;
    }

    if (host.endsWith('.gupy.io')) {
      const gupyId = extractGupyJobId(parsed.href);
      if (gupyId) {
        return `https://${host}/jobs/${gupyId}`;
      }
    }

    if (host === 'jobs.ashbyhq.com') {
      const ashby = extractAshbyIds(parsed.href);
      if (ashby) {
        return `https://jobs.ashbyhq.com/${ashby.org}/${ashby.jobId}`;
      }
    }

    parsed.hash = '';
    parsed.hostname = host;
    if ((parsed.protocol === 'https:' && parsed.port === '443') || (parsed.protocol === 'http:' && parsed.port === '80')) {
      parsed.port = '';
    }

    const keptParams = [];
    for (const [key, val] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) {
        continue;
      }
      keptParams.push([key, val]);
    }
    keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    parsed.search = '';
    for (const [k, v] of keptParams) {
      parsed.searchParams.append(k, v);
    }

    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.slice(0, -1);
    }

    return parsed.toString();
  } catch {
    return null;
  }
}

function buildCanonicalId(jobOrUrl) {
  const rawUrl =
    typeof jobOrUrl === 'string'
      ? jobOrUrl
      : jobOrUrl?.canonicalUrl || jobOrUrl?.url || jobOrUrl?.link_vaga || jobOrUrl?.sourceUrl || '';

  const canonicalUrl = canonicalizeUrl(rawUrl);
  if (canonicalUrl) {
    const liId = extractLinkedInJobId(canonicalUrl);
    if (liId) return `li:${liId}`;

    const solidesId = extractSolidesJobId(canonicalUrl);
    if (solidesId) return `solides:${solidesId}`;

    const gupyId = canonicalUrl.includes('.gupy.io') ? extractGupyJobId(canonicalUrl) : null;
    if (gupyId) return `gupy:${gupyId}`;

    const gh = extractGreenhouseIds(canonicalUrl);
    if (gh) return `gh:${gh.board.toLowerCase()}:${gh.jobId}`;

    const lever = extractLeverIds(canonicalUrl);
    if (lever) return `lever:${lever.board.toLowerCase()}:${lever.jobId.toLowerCase()}`;

    const vagasId = extractVagasComId(canonicalUrl);
    if (vagasId) return `vagas:${vagasId}`;

    const ashby = extractAshbyIds(canonicalUrl);
    if (ashby) return `ashby:${ashby.org}:${ashby.jobId}`;

    const gobSlug = extractGetOnBoardSlug(canonicalUrl);
    if (gobSlug) return `gob:${gobSlug}`;

    const landingSlug = extractLandingJobsSlug(canonicalUrl);
    if (landingSlug) return `landing:${landingSlug}`;

    const relocateId = extractRelocateMeId(canonicalUrl);
    if (relocateId) return `relocate:${relocateId}`;

    const wellfoundId = extractWellfoundId(canonicalUrl);
    if (wellfoundId) return `wellfound:${wellfoundId}`;

    const ycId = extractYcIds(canonicalUrl);
    if (ycId) return `yc:${ycId}`;

    const hash = crypto.createHash('sha1').update(canonicalUrl).digest('hex').slice(0, 16);
    return `url:${hash}`;
  }

  if (jobOrUrl && typeof jobOrUrl === 'object') {
    if (jobOrUrl.nano_id) return String(jobOrUrl.nano_id);
    if (jobOrUrl.source && jobOrUrl.sourceId) return `${jobOrUrl.source}:${jobOrUrl.sourceId}`;
    if (jobOrUrl.id) return String(jobOrUrl.id);
  }

  return null;
}

class LruTtlCache {
  constructor(maxEntries = DEFAULT_CACHE_MAX) {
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
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, {
      value,
      expiresAt: Date.now() + ttlMs
    });
  }

  clear() {
    this.map.clear();
  }

  size() {
    return this.map.size;
  }
}

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6ToGroups(ip) {
  const clean = String(ip || '').trim().toLowerCase().split('%')[0];
  if (!clean || net.isIP(clean) !== 6) return null;

  let normalized = clean;
  const lastColon = normalized.lastIndexOf(':');
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes('.') && net.isIP(tail) === 4) {
    const octets = tail.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups = full.map((g) => parseInt(g, 16));
  if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

function ipv4FromTwoGroups(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateOrReservedIp(address) {
  const ip = String(address || '').trim().toLowerCase().split('%')[0];
  const family = net.isIP(ip);
  if (family === 4) return isPrivateOrReservedIpv4(ip);
  if (family === 6) {
    const g = expandIpv6ToGroups(ip);
    if (!g) return true;

    // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and hex forms)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateOrReservedIpv4(ipv4FromTwoGroups(g[6], g[7]));
    }
    // ::/96 (deprecated IPv4-compatible, including :: and ::1)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return true;
    }
    // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local)
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      return true;
    }
    // Only Global Unicast 2000::/3 is public; everything else (ULA fc00::/7, link-local fe80::/10, multicast ff00::/8, 100::/64, etc.) is reserved
    if ((g[0] & 0xe000) !== 0x2000) return true;
    // Reserved blocks inside 2000::/3:
    // 2001:db8::/32 (documentation), 2001::/23 (IETF/Teredo/benchmark), 2002::/16 (6to4)
    if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] < 0x0200)) return true;
    if (g[0] === 0x2002) return true;
    return false;
  }
  return true;
}

async function resolvePublicHttpTarget(rawUrl, lookupFn = dns.lookup) {
  if (!isSafeHttpUrl(rawUrl)) {
    throw Object.assign(new Error('invalid_url_protocol'), { code: 'ERR_SSRF_BLOCKED' });
  }
  const parsed = new URL(rawUrl.trim());
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('blocked_url_credentials'), { code: 'ERR_SSRF_BLOCKED' });
  }
  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  const effectivePort = parsed.port || defaultPort;
  if (effectivePort !== '80' && effectivePort !== '443') {
    throw Object.assign(new Error('blocked_url_port'), { code: 'ERR_SSRF_BLOCKED' });
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw Object.assign(new Error('blocked_internal_hostname'), { code: 'ERR_SSRF_BLOCKED' });
  }

  const ipFamily = net.isIP(hostname);
  if (ipFamily) {
    if (isPrivateOrReservedIp(hostname)) {
      throw Object.assign(new Error('blocked_private_ip'), { code: 'ERR_SSRF_BLOCKED' });
    }
    return {
      url: parsed.toString(),
      hostname,
      addresses: [{ address: hostname, family: ipFamily }]
    };
  }

  const records = await lookupFn(hostname, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw Object.assign(new Error('dns_empty'), { code: 'ENOTFOUND' });
  }
  const addresses = [];
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw Object.assign(new Error('blocked_private_dns_target'), { code: 'ERR_SSRF_BLOCKED' });
    }
    const family = rec.family || net.isIP(rec.address);
    if (family === 4 || family === 6) {
      addresses.push({ address: rec.address, family });
    }
  }
  if (addresses.length === 0) {
    throw Object.assign(new Error('dns_empty'), { code: 'ENOTFOUND' });
  }
  return { url: parsed.toString(), hostname, addresses };
}

async function assertPublicHttpUrl(rawUrl, lookupFn = dns.lookup) {
  const target = await resolvePublicHttpTarget(rawUrl, lookupFn);
  return target.url;
}

function createPinnedAgents(expectedHostname, pinnedAddresses) {
  const safeHost = String(expectedHostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const list = Array.isArray(pinnedAddresses) ? pinnedAddresses : [];
  const pinnedLookup = (hostname, opts, callback) => {
    const cb = typeof opts === 'function' ? opts : callback;
    const optionsObj = typeof opts === 'object' && opts ? opts : {};
    const requested = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (requested !== safeHost || list.length === 0) {
      return cb(Object.assign(new Error('ssrf_pinned_host_mismatch'), { code: 'ERR_SSRF_BLOCKED' }));
    }
    const filtered =
      optionsObj.family === 4 || optionsObj.family === 6
        ? list.filter((r) => r.family === optionsObj.family)
        : list;
    const chosen = filtered.length > 0 ? filtered : list;
    if (optionsObj.all) {
      return cb(null, chosen.map((r) => ({ address: r.address, family: r.family })));
    }
    return cb(null, chosen[0].address, chosen[0].family);
  };
  return {
    httpAgent: new http.Agent({ keepAlive: false, lookup: pinnedLookup }),
    httpsAgent: new https.Agent({ keepAlive: false, lookup: pinnedLookup })
  };
}

async function fetchHttpText(url, timeoutMs, lookupFn = dns.lookup) {
  let target = await resolvePublicHttpTarget(url, lookupFn);

  for (let hop = 0; hop <= MAX_MANUAL_REDIRECTS; hop += 1) {
    const { httpAgent, httpsAgent } = createPinnedAgents(target.hostname, target.addresses);
    let res;
    try {
      res = await axios.get(target.url, {
        timeout: timeoutMs,
        maxRedirects: 0,
        maxContentLength: 1024 * 1024,
        maxBodyLength: 1024 * 1024,
        httpAgent,
        httpsAgent,
        responseType: 'text',
        transformResponse: [(data) => (typeof data === 'string' ? data.slice(0, MAX_INSPECT_BYTES) : data)],
        validateStatus: () => true,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7'
        }
      });
    } finally {
      httpAgent.destroy();
      httpsAgent.destroy();
    }

    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers?.location) {
      if (hop === MAX_MANUAL_REDIRECTS) {
        throw Object.assign(new Error('too_many_redirects'), { code: 'ERR_TOO_MANY_REDIRECTS' });
      }
      const nextUrl = new URL(res.headers.location, target.url).toString();
      target = await resolvePublicHttpTarget(nextUrl, lookupFn);
      continue;
    }

    const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
    return { statusCode: res.status, finalUrl: target.url, body };
  }

  throw Object.assign(new Error('too_many_redirects'), { code: 'ERR_TOO_MANY_REDIRECTS' });
}

function makeResult(base, patch) {
  return {
    url: base.url,
    canonicalUrl: base.canonicalUrl,
    finalUrl: patch.finalUrl || base.url,
    valid: patch.valid,
    closed: !patch.valid,
    uncertain: Boolean(patch.uncertain),
    status: patch.status,
    statusCode: patch.statusCode ?? null,
    reason: patch.reason,
    detector: patch.detector,
    cached: Boolean(patch.cached),
    publishedAt: patch.publishedAt || null
  };
}

function hasExpiredSingleJob(body, now) {
  const jobs = [];
  const visit = (node, depth = 0) => {
    if (!node || depth > 4 || jobs.length > 1) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if ([node['@type']].flat().includes('JobPosting')) jobs.push(node);
    if (node['@graph']) visit(node['@graph'], depth + 1);
  };
  for (const match of String(body || '').matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      visit(JSON.parse(match[1]));
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }
  if (jobs.length !== 1) return false;
  const expires = jobs[0].validThrough;
  if (
    typeof expires !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(expires.trim())
  ) {
    return false;
  }
  const trimmedExpires = expires.trim();
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmedExpires);
  const normalizedExpires = trimmedExpires.includes('T')
    ? hasTz
      ? trimmedExpires
      : `${trimmedExpires}Z`
    : `${trimmedExpires}T23:59:59Z`;
  const at = Date.parse(normalizedExpires);
  return Number.isFinite(at) && at <= now;
}

function createValidator(options = {}) {
  const requestText = options.requestText || fetchHttpText;
  const clock = options.now || Date.now;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const defaultConcurrency =
    Number(options.concurrency) > 0 ? Number(options.concurrency) : DEFAULT_CONCURRENCY;
  const validTtlMs = Number(options.validTtlMs) > 0 ? Number(options.validTtlMs) : DEFAULT_VALID_TTL_MS;
  const inconclusiveTtlMs =
    Number(options.inconclusiveTtlMs) > 0
      ? Number(options.inconclusiveTtlMs)
      : DEFAULT_INCONCLUSIVE_TTL_MS;

  const cache = new LruTtlCache(options.cacheMaxEntries || DEFAULT_CACHE_MAX);
  const inFlight = new Map();
  let linkedInNextAllowedAt = 0;

  async function paceLinkedIn() {
    const now = Date.now();
    const waitMs = linkedInNextAllowedAt - now;
    linkedInNextAllowedAt = Math.max(now, linkedInNextAllowedAt) + LINKEDIN_MIN_GAP_MS;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  async function inspectLinkedIn(base, reqTimeout) {
    const jobId = extractLinkedInJobId(base.url);
    const targetUrl = jobId
      ? `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${jobId}`
      : base.url;

    await paceLinkedIn();
    const { statusCode, finalUrl, body } = await requestText(targetUrl, reqTimeout);
    const lowerFinal = finalUrl.toLowerCase();

    if (statusCode === 404 || statusCode === 410) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: `linkedin_http_${statusCode}`,
        detector: 'linkedin'
      });
    }

    if (
      statusCode === 429 ||
      statusCode === 403 ||
      statusCode >= 500 ||
      lowerFinal.includes('/authwall') ||
      lowerFinal.includes('/uas/login') ||
      lowerFinal.includes('/checkpoint')
    ) {
      return makeResult(base, {
        finalUrl,
        valid: true,
        uncertain: true,
        status: 'inconclusive',
        statusCode,
        reason: 'linkedin_rate_limited_or_authwall',
        detector: 'linkedin'
      });
    }

    const rawLower = body.toLowerCase();
    const norm = normalizeText(stripHtmlToText(body));
    const isClosed =
      rawLower.includes('closed-job__flavor--closed') ||
      rawLower.includes('class="closed-job') ||
      rawLower.includes("class='closed-job") ||
      norm.includes('no longer accepting applications') ||
      norm.includes('nao aceita mais candidaturas') ||
      norm.includes('this job is no longer available') ||
      norm.includes('esta vaga nao esta mais disponivel');

    if (isClosed) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: 'linkedin_closed_marker',
        detector: 'linkedin'
      });
    }

    if (statusCode >= 200 && statusCode < 300) {
      return makeResult(base, {
        finalUrl,
        valid: true,
        status: 'open',
        statusCode,
        reason: 'linkedin_open',
        detector: 'linkedin'
      });
    }

    return makeResult(base, {
      finalUrl,
      valid: true,
      uncertain: true,
      status: 'inconclusive',
      statusCode,
      reason: `linkedin_http_${statusCode}`,
      detector: 'linkedin'
    });
  }

  async function inspectSolides(base, reqTimeout) {
    const solidesId = extractSolidesJobId(base.url);
    let isLegacyJobsHost = false;
    try {
      isLegacyJobsHost = new URL(base.url).hostname.toLowerCase().endsWith('.solides.jobs');
    } catch {
      isLegacyJobsHost = false;
    }
    const targetUrl = isLegacyJobsHost && solidesId ? `https://vagas.solides.com.br/vaga/${solidesId}` : base.url;
    const { statusCode, finalUrl, body } = await requestText(targetUrl, reqTimeout);

    if (statusCode === 404 || statusCode === 410) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: `solides_http_${statusCode}`,
        detector: 'solides'
      });
    }

    if (statusCode === 429 || statusCode === 403 || statusCode >= 500) {
      return makeResult(base, {
        finalUrl,
        valid: true,
        uncertain: true,
        status: 'inconclusive',
        statusCode,
        reason: `solides_http_${statusCode}`,
        detector: 'solides'
      });
    }

    const disabledMatch = /\\?"isDisabled\\?"\s*:\s*true/i.test(body);
    const stateMatch = body.match(/\\?"currentState\\?"\s*:\s*\\?"([^"\\]+)\\?"/);
    const currentState = stateMatch ? stateMatch[1].toLowerCase() : null;
    const norm = normalizeText(stripHtmlToText(body));

    if (
      disabledMatch ||
      (currentState && currentState !== 'em_andamento') ||
      norm.includes('esta vaga nao aceita mais candidaturas') ||
      norm.includes('vaga nao encontrada')
    ) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: disabledMatch
          ? 'solides_disabled'
          : currentState && currentState !== 'em_andamento'
          ? `solides_state_${currentState}`
          : 'solides_closed_text',
        detector: 'solides'
      });
    }

    return makeResult(base, {
      finalUrl,
      valid: true,
      status: 'open',
      statusCode,
      reason: 'solides_open',
      detector: 'solides'
    });
  }

  async function inspectGupy(base, reqTimeout) {
    const { statusCode, finalUrl, body } = await requestText(base.url, reqTimeout);
    const lowerFinal = finalUrl.toLowerCase();

    if (statusCode === 404 || statusCode === 410) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: `gupy_http_${statusCode}`,
        detector: 'gupy'
      });
    }

    if (lowerFinal.includes('/candidates/signin') || statusCode === 429 || statusCode === 403 || statusCode >= 500) {
      return makeResult(base, {
        finalUrl,
        valid: true,
        uncertain: true,
        status: 'inconclusive',
        statusCode,
        reason: lowerFinal.includes('/candidates/signin') ? 'gupy_signin_redirect' : `gupy_http_${statusCode}`,
        detector: 'gupy'
      });
    }

    const nextMatch = body.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (nextMatch) {
      try {
        const nextJson = JSON.parse(nextMatch[1]);
        const pageProps = nextJson?.props?.pageProps;
        if (pageProps) {
          const job = pageProps.job;
          const status = String(job?.status || '').toLowerCase();
          if (['closed', 'finished', 'unpublished', 'archived', 'canceled', 'cancelled', 'expired'].includes(status)) {
            return makeResult(base, {
              finalUrl,
              valid: false,
              status: 'closed',
              statusCode,
              reason: `gupy_status_${job?.status || 'closed'}`,
              detector: 'gupy'
            });
          }
          if (status === 'published' && statusCode === 200) {
            return makeResult(base, {
              finalUrl,
              valid: true,
              status: 'open',
              statusCode,
              reason: 'gupy_published',
              detector: 'gupy'
            });
          }
        }
      } catch {
        // Missing or truncated structured data is inconclusive, not closed
      }
    }

    return makeResult(base, {
      finalUrl,
      valid: true,
      uncertain: true,
      status: 'inconclusive',
      statusCode,
      reason: statusCode === 200 ? 'gupy_unverified' : `gupy_http_${statusCode}`,
      detector: 'gupy'
    });
  }

  async function probeJsonApiEndpoint(apiUrl, detector, base, reqTimeout) {
    try {
      const apiRes = await requestText(apiUrl, reqTimeout);
      if (apiRes.statusCode === 404 || apiRes.statusCode === 410) {
        return makeResult(base, {
          finalUrl: base.url,
          valid: false,
          status: 'closed',
          statusCode: apiRes.statusCode,
          reason: `${detector}_api_${apiRes.statusCode}`,
          detector
        });
      }
      if (apiRes.statusCode === 200) {
        const data = JSON.parse(apiRes.body);
        if (!data || (typeof data.title !== 'string' && typeof data.text !== 'string')) return null;
        return makeResult(base, {
          finalUrl: base.url,
          valid: true,
          status: 'open',
          statusCode: 200,
          reason: `${detector}_api_open`,
          detector
        });
      }
    } catch {
      // Fall through to HTML check on network or JSON parse failure
    }
    return null;
  }

  async function inspectGreenhouse(base, reqTimeout) {
    const ids = extractGreenhouseIds(base.url);
    if (ids && !ids.isEu) {
      const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(ids.board)}/jobs/${ids.jobId}`;
      const apiResult = await probeJsonApiEndpoint(apiUrl, 'greenhouse', base, reqTimeout);
      if (apiResult) return apiResult;
    }

    const { statusCode, finalUrl, body } = await requestText(base.url, reqTimeout);
    if (statusCode === 404 || statusCode === 410 || finalUrl.includes('error=true')) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: finalUrl.includes('error=true') ? 'greenhouse_error_redirect' : `greenhouse_http_${statusCode}`,
        detector: 'greenhouse'
      });
    }

    const norm = normalizeText(stripHtmlToText(body));
    if (norm.includes('the job you are looking for is no longer available')) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: 'greenhouse_closed_text',
        detector: 'greenhouse'
      });
    }

    return makeResult(base, {
      finalUrl,
      valid: true,
      uncertain: statusCode >= 400,
      status: statusCode >= 200 && statusCode < 300 ? 'open' : 'inconclusive',
      statusCode,
      reason: `greenhouse_http_${statusCode}`,
      detector: 'greenhouse'
    });
  }

  async function inspectLever(base, reqTimeout) {
    const ids = extractLeverIds(base.url);
    if (ids && !ids.isEu) {
      const apiUrl = `https://api.lever.co/v0/postings/${encodeURIComponent(ids.board)}/${encodeURIComponent(ids.jobId)}`;
      const apiResult = await probeJsonApiEndpoint(apiUrl, 'lever', base, reqTimeout);
      if (apiResult) return apiResult;
    }

    const { statusCode, finalUrl, body } = await requestText(base.url, reqTimeout);
    if (statusCode === 404 || statusCode === 410) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: `lever_http_${statusCode}`,
        detector: 'lever'
      });
    }

    const norm = normalizeText(stripHtmlToText(body));
    if (norm.includes("we couldn't find anything here") || norm.includes('no longer open')) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: 'lever_closed_text',
        detector: 'lever'
      });
    }

    return makeResult(base, {
      finalUrl,
      valid: true,
      uncertain: statusCode >= 400,
      status: statusCode >= 200 && statusCode < 300 ? 'open' : 'inconclusive',
      statusCode,
      reason: `lever_http_${statusCode}`,
      detector: 'lever'
    });
  }

  async function inspectAshby(base, reqTimeout) {
    const ids = extractAshbyIds(base.url);
    const targetUrl = ids ? `https://jobs.ashbyhq.com/${ids.org}/${ids.jobId}` : base.url;
    const { statusCode, finalUrl, body } = await requestText(targetUrl, reqTimeout);

    if (statusCode === 404 || statusCode === 410) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: `ashby_http_${statusCode}`,
        detector: 'ashby'
      });
    }

    if (statusCode === 429 || statusCode === 403 || statusCode >= 500) {
      return makeResult(base, {
        finalUrl,
        valid: true,
        uncertain: true,
        status: 'inconclusive',
        statusCode,
        reason: `ashby_http_${statusCode}`,
        detector: 'ashby'
      });
    }

    const norm = normalizeText(stripHtmlToText(body));
    if (/"posting"\s*:\s*null/i.test(body) || norm.includes('job not found')) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: 'ashby_posting_null',
        detector: 'ashby'
      });
    }

    return makeResult(base, {
      finalUrl,
      valid: true,
      uncertain: statusCode >= 400,
      status: statusCode >= 200 && statusCode < 300 ? 'open' : 'inconclusive',
      statusCode,
      reason: /"posting"\s*:\s*\{/i.test(body) ? 'ashby_open' : `ashby_http_${statusCode}`,
      detector: 'ashby'
    });
  }

  function extractApInfoCodvaga(rawUrl) {
    const str = String(rawUrl || '');
    const bridgeMatch = str.match(/\/vaga\/apinfo\/(\d{3,10})(?:$|[/?#])/i);
    if (bridgeMatch) return bridgeMatch[1];
    if (/apinfo\.com/i.test(str)) {
      const codMatch = str.match(/[?&]codvaga=(\d{3,10})/i);
      if (codMatch) return codMatch[1];
    }
    return null;
  }

  async function inspectApInfo(base, codvaga, reqTimeout) {
    let statusCode = 0;
    let body = '';
    if (options.requestText) {
      const res = await requestText(`https://www.apinfo.com/apinfo/inc/list4.cfm?codvaga=${codvaga}`, reqTimeout);
      statusCode = res.statusCode;
      body = res.body || '';
    } else {
      const target = await resolvePublicHttpTarget('https://www.apinfo.com/apinfo/inc/list4.cfm');
      const { httpAgent, httpsAgent } = createPinnedAgents(target.hostname, target.addresses);
      let res;
      try {
        res = await axios.post(
          target.url,
          `tcv=1&pag=1&keyw=${encodeURIComponent(codvaga)}&onde=1&andor=1`,
          {
            timeout: reqTimeout,
            maxRedirects: 0,
            httpAgent,
            httpsAgent,
            responseType: 'arraybuffer',
            maxContentLength: MAX_INSPECT_BYTES,
            maxBodyLength: MAX_INSPECT_BYTES,
            validateStatus: () => true,
            headers: {
              'User-Agent': USER_AGENT,
              'Content-Type': 'application/x-www-form-urlencoded'
            }
          }
        );
      } finally {
        httpAgent.destroy();
        httpsAgent.destroy();
      }
      statusCode = res.status;
      body = Buffer.from(res.data || '').toString('latin1');
    }

    if (statusCode === 404 || statusCode === 410) {
      return makeResult(base, {
        finalUrl: base.url,
        valid: false,
        status: 'closed',
        statusCode,
        reason: `apinfo_http_${statusCode}`,
        detector: 'apinfo'
      });
    }

    if (statusCode === 429 || statusCode === 403 || statusCode >= 500) {
      return makeResult(base, {
        finalUrl: base.url,
        valid: true,
        uncertain: true,
        status: 'inconclusive',
        statusCode,
        reason: `apinfo_http_${statusCode}`,
        detector: 'apinfo'
      });
    }

    const exactCodeRe = new RegExp(`c(?:o|ó)digo\\s*[:#-]?\\s*0*${codvaga}\\b`, 'i');
    if (/box-vagas/i.test(body) && exactCodeRe.test(body)) {
      return makeResult(base, {
        finalUrl: base.url,
        valid: true,
        status: 'open',
        statusCode,
        reason: 'apinfo_open',
        detector: 'apinfo'
      });
    }

    return makeResult(base, {
      finalUrl: base.url,
      valid: false,
      status: 'closed',
      statusCode,
      reason: 'apinfo_not_found',
      detector: 'apinfo'
    });
  }

  function isSpecializedAtsHost(host) {
    return (
      host.includes('linkedin.com') ||
      isSolidesHost(host) ||
      host.endsWith('.gupy.io') ||
      host.includes('greenhouse.io') ||
      host.includes('lever.co') ||
      host === 'jobs.ashbyhq.com' ||
      host.includes('apinfo.com')
    );
  }

  async function dispatchByHost(base, host, reqTimeout, allowRedirectReinspect = true) {
    const apinfoCode = extractApInfoCodvaga(base.url);
    if (apinfoCode) {
      return inspectApInfo(base, apinfoCode, reqTimeout);
    }
    if (host.includes('linkedin.com')) {
      return inspectLinkedIn(base, reqTimeout);
    }
    if (isSolidesHost(host)) {
      return inspectSolides(base, reqTimeout);
    }
    if (host.endsWith('.gupy.io')) {
      return inspectGupy(base, reqTimeout);
    }
    if (host.includes('greenhouse.io') || host === 'grnh.se') {
      return inspectGreenhouse(base, reqTimeout);
    }
    if (host.includes('lever.co')) {
      return inspectLever(base, reqTimeout);
    }
    if (host === 'jobs.ashbyhq.com') {
      return inspectAshby(base, reqTimeout);
    }
    return inspectStandardHtml(base, host, reqTimeout, allowRedirectReinspect);
  }

  async function inspectStandardHtml(base, host, reqTimeout, allowRedirectReinspect = true) {
    const { statusCode, finalUrl, body } = await requestText(base.url, reqTimeout);

    if (allowRedirectReinspect && finalUrl && finalUrl !== base.url) {
      try {
        const finalHost = new URL(finalUrl).hostname.toLowerCase();
        if (finalHost !== host && isSpecializedAtsHost(finalHost)) {
          return dispatchByHost({ url: finalUrl, canonicalUrl: base.canonicalUrl }, finalHost, reqTimeout, false);
        }
      } catch {
        // Ignore malformed redirect URL
      }
    }

    if (statusCode === 404 || statusCode === 410) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: `http_${statusCode}`,
        detector: host
      });
    }

    if (statusCode === 429 || statusCode === 403 || statusCode >= 500) {
      return makeResult(base, {
        finalUrl,
        valid: true,
        uncertain: true,
        status: 'inconclusive',
        statusCode,
        reason: `http_${statusCode}`,
        detector: host
      });
    }

    if (statusCode === 200 && hasExpiredSingleJob(body, clock())) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: 'valid_through_expired',
        detector: 'jobposting_jsonld'
      });
    }

    const norm = normalizeText(stripHtmlToText(body));
    let closedReason = null;
    let detector = 'generic';
    let publishedAt = null;

    if (host.includes('vagas.com.br')) {
      detector = 'vagas';
      if (
        norm.includes('esta vaga esta indisponivel') ||
        norm.includes('as inscricoes estao encerradas') ||
        norm.includes('nao encontramos resultados para a sua busca')
      ) {
        closedReason = 'vagas_closed_text';
      }
    } else if (host.includes('infojobs.com.br')) {
      detector = 'infojobs';
      if (
        body.includes('js_VacancyNotFound') ||
        norm.includes('esta vaga nao esta mais disponivel') ||
        norm.includes('vaga nao esta mais disponivel')
      ) {
        closedReason = 'infojobs_closed';
      }
    } else if (host.includes('indeed.com')) {
      detector = 'indeed';
      if (norm.includes('this job has expired') || norm.includes('esta vaga expirou')) {
        closedReason = 'indeed_expired';
      }
    } else if (host.includes('programathor.com.br')) {
      detector = 'programathor';
      const timeMatch = body.match(/<time[^>]+datetime="(\d{4}-\d{2}-\d{2})"/i);
      if (timeMatch) {
        publishedAt = `${timeMatch[1]}T12:00:00.000Z`;
      }
      if (norm.includes('vaga vencida') || norm.includes('vaga encerrada')) {
        closedReason = 'programathor_closed';
      }
    } else if (host.includes('remotar.com.br')) {
      detector = 'remotar';
      if (norm.includes('vaga encerrada') || norm.includes('vaga expirada')) {
        closedReason = 'remotar_closed';
      }
    } else if (host.includes('trampos.co')) {
      detector = 'trampos';
      if (norm.includes('oportunidade encerrada') || norm.includes('vaga encerrada')) {
        closedReason = 'trampos_closed';
      }
    } else if (host === 'github.com' && /\/issues\/\d+/i.test(base.url)) {
      detector = 'github';
      if (
        /"state"\s*:\s*"CLOSED"\s*,\s*"stateReason"/i.test(body) ||
        /data-status="issueClosed"/i.test(body) ||
        /title="Status:\s*Closed"/i.test(body)
      ) {
        closedReason = 'github_issue_closed';
      }
    } else if (host.includes('getonbrd.com')) {
      detector = 'getonbrd';
      if (
        norm.includes('this job is no longer available') ||
        norm.includes('esta oferta ya no esta disponible') ||
        norm.includes('no longer accepting applications')
      ) {
        closedReason = 'getonbrd_closed_text';
      }
    } else if (host.includes('landing.jobs')) {
      detector = 'landingjobs';
      if (
        norm.includes("page doesn't exist or is unavailable") ||
        norm.includes('this job is no longer available') ||
        norm.includes('offer has expired')
      ) {
        closedReason = 'landingjobs_closed_text';
      }
    } else if (host.includes('relocate.me')) {
      detector = 'relocateme';
      if (
        norm.includes('this job has expired') ||
        norm.includes('position is closed') ||
        norm.includes('no longer available')
      ) {
        closedReason = 'relocateme_closed_text';
      }
    } else if (host.includes('ycombinator.com')) {
      detector = 'ycombinator';
      if (
        norm.includes('y combinator | page not found') ||
        norm.includes('page not found') ||
        norm.includes('this job is no longer accepting applications') ||
        norm.includes('job not found')
      ) {
        closedReason = 'yc_closed_text';
      }
    } else if (host.includes('wellfound.com')) {
      detector = 'wellfound';
      if (
        norm.includes('404: page not found') ||
        norm.includes('job not found') ||
        norm.includes('this job is no longer available')
      ) {
        closedReason = 'wellfound_closed_text';
      }
    } else if (host.includes('cv.ee')) {
      detector = 'cv_ee';
      if (
        norm.includes('vacancy not found') ||
        norm.includes('toopakkumine on aegunud') ||
        norm.includes('offer has expired')
      ) {
        closedReason = 'cvee_closed_text';
      }
    } else if (
      host.includes('germantechjobs.de') ||
      host.includes('devitjobs.nl') ||
      host.includes('jobcopilot.com')
    ) {
      return makeResult(base, {
        finalUrl,
        valid: true,
        uncertain: true,
        status: 'inconclusive',
        statusCode,
        reason: 'portal_wall_inconclusive',
        detector: host
      });
    }

    let finalHost = '';
    try {
      finalHost = new URL(finalUrl).hostname.toLowerCase();
    } catch {
      finalHost = '';
    }
    if (finalHost.includes('jobcopilot.com')) {
      return makeResult(base, {
        finalUrl,
        valid: true,
        uncertain: true,
        status: 'inconclusive',
        statusCode,
        reason: 'portal_wall_inconclusive',
        detector: finalHost
      });
    }

    if (closedReason) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: closedReason,
        detector,
        publishedAt
      });
    }

    const lowerFinal = finalUrl.toLowerCase();
    if (/\/(404|not-found|expired)(\/|\?|$)/.test(lowerFinal)) {
      return makeResult(base, {
        finalUrl,
        valid: false,
        status: 'closed',
        statusCode,
        reason: 'redirect_not_found',
        detector,
        publishedAt
      });
    }

    return makeResult(base, {
      finalUrl,
      valid: true,
      uncertain: statusCode >= 400,
      status: statusCode >= 200 && statusCode < 300 ? 'open' : 'inconclusive',
      statusCode,
      reason: statusCode >= 200 && statusCode < 300 ? 'http_200' : `http_${statusCode}`,
      detector,
      publishedAt
    });
  }

  async function runValidation(rawUrl, reqTimeout) {
    if (typeof rawUrl === 'string' && rawUrl.trim().toLowerCase().startsWith('mailto:')) {
      return {
        url: rawUrl,
        canonicalUrl: null,
        finalUrl: rawUrl.trim(),
        valid: true,
        closed: false,
        uncertain: false,
        status: 'open',
        statusCode: null,
        reason: 'mailto_direct',
        detector: 'direct_email',
        cached: false,
        publishedAt: null
      };
    }

    const canonicalUrl = canonicalizeUrl(rawUrl);
    if (!canonicalUrl) {
      return {
        url: rawUrl,
        canonicalUrl: null,
        finalUrl: rawUrl || null,
        valid: false,
        closed: true,
        uncertain: false,
        status: 'invalid_url',
        statusCode: null,
        reason: 'invalid_url',
        detector: 'url',
        cached: false,
        publishedAt: null
      };
    }

    const cached = cache.get(canonicalUrl);
    if (cached) {
      return { ...cached, url: rawUrl, cached: true };
    }

    if (inFlight.has(canonicalUrl)) {
      const shared = await inFlight.get(canonicalUrl);
      return { ...shared, url: rawUrl, cached: true };
    }

    const promise = (async () => {
      const base = { url: rawUrl, canonicalUrl };
      try {
        const host = new URL(canonicalUrl).hostname.toLowerCase();
        const result = await dispatchByHost(base, host, reqTimeout, true);

        const ttl = result.uncertain ? inconclusiveTtlMs : validTtlMs;
        cache.set(canonicalUrl, result, ttl);
        return result;
      } catch (err) {
        if (err && err.code === 'ERR_SSRF_BLOCKED') {
          const blocked = makeResult(base, {
            finalUrl: canonicalUrl,
            valid: false,
            status: 'invalid_url',
            statusCode: null,
            reason: 'ssrf_blocked',
            detector: 'ssrf_guard'
          });
          cache.set(canonicalUrl, blocked, validTtlMs);
          return blocked;
        }
        const failOpenResult = makeResult(base, {
          finalUrl: canonicalUrl,
          valid: true,
          uncertain: true,
          status: 'inconclusive',
          statusCode: null,
          reason: `network_error:${err.code || err.message || 'unknown'}`,
          detector: 'network'
        });
        cache.set(canonicalUrl, failOpenResult, inconclusiveTtlMs);
        return failOpenResult;
      } finally {
        inFlight.delete(canonicalUrl);
      }
    })();

    inFlight.set(canonicalUrl, promise);
    return promise;
  }

  async function validateUrl(rawUrl, opts = {}) {
    const reqTimeout = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : timeoutMs;
    return runValidation(rawUrl, reqTimeout);
  }

  function isDirectEmailPermalink(job, targetUrl) {
    const hasEmail = Boolean(job && (job.applyEmail || (job.applyContact && String(job.applyContact).includes('@'))));
    if (!hasEmail) return false;
    if (!targetUrl || String(targetUrl).trim().toLowerCase().startsWith('mailto:')) return true;
    if (job.applyUrl && /^https?:\/\//i.test(job.applyUrl) && targetUrl === job.applyUrl) {
      return false;
    }
    try {
      const host = new URL(targetUrl).hostname.toLowerCase();
      return (
        host === 't.me' ||
        host.endsWith('.t.me') ||
        host === 'news.ycombinator.com' ||
        host.includes('apinfo.com') ||
        host.includes('whatsapp.com') ||
        host === 'devvagas.com.br' ||
        host === 'www.devvagas.com.br'
      );
    } catch {
      return false;
    }
  }

  async function validateJobs(jobs = [], opts = {}) {
    if (!Array.isArray(jobs) || jobs.length === 0) {
      return { validJobs: [], closedJobs: [], stats: { checked: 0, open: 0, closed: 0, inconclusive: 0 } };
    }

    const requestedConcurrency = Number(opts.concurrency) > 0 ? Number(opts.concurrency) : defaultConcurrency;
    const concurrency = Math.min(4, Math.max(1, requestedConcurrency));
    const limitValid = Number(opts.limitValid) > 0 ? Number(opts.limitValid) : Infinity;
    const reqTimeout = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : timeoutMs;

    const results = new Array(jobs.length);
    let nextIndex = 0;
    let validCount = 0;

    async function worker() {
      while (true) {
        if (validCount >= limitValid) return;
        const idx = nextIndex++;
        if (idx >= jobs.length) return;

        const job = jobs[idx];
        const targetUrl = job.applyUrl || job.url || job.link_vaga || job.sourceUrl;
        if (isDirectEmailPermalink(job, targetUrl)) {
          results[idx] = {
            job,
            check: makeResult(
              { url: targetUrl || `mailto:${job.applyEmail || job.applyContact}`, canonicalUrl: null },
              {
                finalUrl: targetUrl || `mailto:${job.applyEmail || job.applyContact}`,
                valid: true,
                status: 'open',
                reason: 'direct_email_listing',
                detector: 'direct_email'
              }
            )
          };
          validCount += 1;
          continue;
        }
        if (!targetUrl) {
          results[idx] = { job, check: makeResult({ url: '', canonicalUrl: null }, { valid: false, status: 'invalid_url', reason: 'missing_url', detector: 'url' }) };
          continue;
        }

        const check = await runValidation(targetUrl, reqTimeout);
        results[idx] = { job, check };
        if (check.valid) {
          validCount += 1;
        }
      }
    }

    const workerCount = Math.min(concurrency, jobs.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const validJobs = [];
    const closedJobs = [];
    let open = 0;
    let closed = 0;
    let inconclusive = 0;

    for (const item of results) {
      if (!item) continue;
      const { job, check } = item;
      const enriched = {
        ...job,
        publishedAt: job.publishedAt || check.publishedAt || null,
        createdAt: job.createdAt || check.publishedAt || null,
        validation: {
          checked: true,
          valid: check.valid,
          status: check.status,
          statusCode: check.statusCode,
          reason: check.reason,
          detector: check.detector,
          finalUrl: check.finalUrl,
          cached: check.cached
        }
      };

      if (check.valid) {
        validJobs.push(enriched);
        if (check.uncertain) inconclusive += 1;
        else open += 1;
      } else {
        closed += 1;
        closedJobs.push(enriched);
      }
    }

    return {
      validJobs,
      closedJobs,
      stats: {
        checked: open + closed + inconclusive,
        open,
        closed,
        inconclusive
      }
    };
  }

  return {
    validateUrl,
    validateJobs,
    clearCache: () => cache.clear(),
    getCacheStats: () => ({ size: cache.size(), maxEntries: cache.maxEntries })
  };
}

const defaultValidator = createValidator();

module.exports = {
  createValidator,
  validateUrl: (url, opts) => defaultValidator.validateUrl(url, opts),
  validateJobs: (jobs, opts) => defaultValidator.validateJobs(jobs, opts),
  clearCache: () => defaultValidator.clearCache(),
  getCacheStats: () => defaultValidator.getCacheStats(),
  canonicalizeUrl,
  buildCanonicalId,
  normalizeText,
  stripHtmlToText,
  isPrivateOrReservedIp,
  assertPublicHttpUrl,
  resolvePublicHttpTarget,
  createPinnedAgents
};
