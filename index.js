const pino = require('pino');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const { createTrafficGuard } = require('./src/trafficGuard');
const { parseCommand, help: publicHelp } = require('./src/commandTree');
const { rememberCard, personalCommand, matchesTerms, eligibleInternational } = require('./src/commandStore');
const { createOutbox, deliverOne } = require('./src/outbox');
const { buildCanonicalId, validateUrl } = require('./src/jobValidator');

const {
  fetchAggregatedJobs,
  fetchJobDetails,
  formatJobMessage,
  getAvailableSources,
  getEnabledSourceList,
  SOURCES,
  fetchHotGringaJobs,
  getGringaPortals,
  formatGringaJobMessage,
  formatGringaPortalsSummary,
  GRINGA_PORTALS,
  sanitizeDashes,
  fetchDirectContactJobs,
  formatDirectJobMessage,
  ingestWhatsAppChannelMessage,
  getWhatsAppChannelJobs,
  getChannelIngestionStats,
  exportChannelJobs,
  hydrateChannelJobs,
  matchesJobFilters,
  TELEGRAM_CHANNELS
} = require('./src/jobService');
const {
  DEFAULT_CONFIG,
  DEFAULT_ENABLED_SOURCES,
  initStorage,
  loadConfig,
  saveConfig,
  loadSeenJobs,
  saveSeenJobs,
  isJobSeen,
  normalizeLevel,
  normalizeStringList,
  extractChannelCode,
  loadChannelSnapshot,
  saveChannelSnapshot
} = require('./src/storage');
const { usePostgresAuthState } = require('./src/pgAuthState');
const { getPool, resetPool } = require('./src/db');
const { BRAND } = require('./src/shared/brand');
const {
  createTelegramTransport,
  parseTgDestination
} = require('./src/transports/telegram');
const {
  parseEnabledTransports,
  createTransportRegistry
} = require('./src/transports/registry');
const {
  escapeHtml,
  timingSafeStringEqual,
  getClientIp,
  createIpRateLimiter,
  createConcurrencyLimiter,
  parseCookies,
  readFormBody
} = require('./src/httpGuard');

const transportRegistry = createTransportRegistry();

function isApprovedBroadcastTarget(dest) {
  if (!dest) return false;
  if (parseTgDestination(dest)) return true;
  return traffic.isApprovedGroup(dest);
}

function getTelegramAdminSet() {
  return new Set(
    String(process.env.TELEGRAM_ADMIN_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => (id.startsWith('tg:') ? id : `tg:${id}`))
  );
}

const AUTH_DIR = path.join(__dirname, 'auth_info');
const runtimeToken = process.env.QR_TOKEN || crypto.randomBytes(16).toString('hex');
const qrSessionToken = crypto.createHmac('sha256', runtimeToken).update('cantavaga-qr-session').digest('hex');
const isQrWebEnabled = () => process.env.WA_QR_WEB_ENABLED === 'true';
const groupBroadcastEnabled = () => process.env.WA_AUTO_BROADCAST_ENABLED !== 'false';
const privateAlertsEnabled = () => process.env.WA_PRIVATE_ALERTS_ENABLED !== 'false';
const newsletterEnabled = () => process.env.WA_NEWSLETTER_ENABLED !== 'false';
const traffic = createTrafficGuard(process.env, Date.now, {
  getApprovedGroups: () => loadConfig().targetGroups || []
});
const apiLimiter = createConcurrencyLimiter(process.env.API_MAX_CONCURRENT || 2);
const allowApiIp = createIpRateLimiter({
  windowMs: 60000,
  maxRequests: Number(process.env.API_RATE_LIMIT_PER_MIN) || 20
});
const allowQrAuthIp = createIpRateLimiter({
  windowMs: 60000,
  maxRequests: 5
});
let drainingOutbox = false;
let outboxTimer = null;

const MAX_BROADCAST_PER_CYCLE = 2;
const AUTO_BROADCAST_MAX_AGE_DAYS = 3 / 24; // Apenas vagas publicadas nas ultimas 3h entram no disparo automatico
function nextSendDelayMs() {
  return 2500 + Math.floor(Math.random() * 3500);
}
const GRINGA_CARD_DELAY_MS = 700;
const ALLOWED_LEVELS = new Set(['estagio', 'junior', 'pleno', 'senior', 'todos']);

const PORTAL_LOOKUP = new Map();
for (const portal of GRINGA_PORTALS) {
  PORTAL_LOOKUP.set(portal.id.toLowerCase(), portal);
  for (const alias of portal.aliases || []) {
    PORTAL_LOOKUP.set(String(alias).toLowerCase(), portal);
  }
}

let sock = null;
let latestQr = null;
let latestPairingCode = null;
let connectionStatus = 'starting';
let storageMode = 'local';
let lastError = null;
let isChecking = false;
let hasSeededSessionBacklog = false;
let reconnectTimer = null;
let radarTimer = null;
let httpServer = null;

const runtimeStats = {
  lastCheckAt: null,
  lastCheckDurationMs: 0,
  lastRawCount: 0,
  lastSkippedSeenCount: 0,
  lastStaleFilteredCount: 0,
  lastClosedFilteredCount: 0,
  lastValidatedCount: 0,
  lastMatchedCount: 0,
  lastBroadcastCount: 0,
  lastPerSourceRaw: {},
  lastPerSourceMatched: {},
  totalClosedFiltered: 0,
  totalStaleFiltered: 0,
  totalBroadcasted: 0,
  lastCheckError: null
};

function parseCount(text, defaultCount = 5, maxCount = 15) {
  const match = String(text || '').match(/\b(\d{1,2})\b/);
  if (match) {
    const num = parseInt(match[1], 10);
    if (!Number.isNaN(num) && num > 0) {
      return Math.min(num, maxCount);
    }
  }
  return defaultCount;
}

function parseListArgs(rawArgs) {
  return String(rawArgs || '')
    .split(/[\s,;]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

function formatDateTimeBr(isoStr) {
  if (!isoStr) return 'Ainda nao executada';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function recordFetchStats(stats) {
  if (!stats) return;
  runtimeStats.totalClosedFiltered += stats.filteredClosed || 0;
  runtimeStats.totalStaleFiltered += stats.filteredStale || 0;
}

function getRuntimeStats() {
  return {
    ...runtimeStats,
    whatsappStatus: connectionStatus,
    storageMode,
    isChecking,
    lastError
  };
}

function normalizeGringaTrack(rawTrack) {
  const norm = String(rawTrack || '').trim().toLowerCase();
  if (['remote', 'remoto'].includes(norm)) return 'remote';
  if (['visa', 'visto', 'relocacao', 'relocation', 'europa', 'eu'].includes(norm)) return 'visa';
  return 'all';
}

function clampInt(rawVal, fallback, min, max) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return fallback;
  const parsed = parseInt(String(rawVal), 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseGringaApiParams(searchParams, cfg = loadConfig()) {
  const track = normalizeGringaTrack(searchParams.get('track'));
  const limit = clampInt(searchParams.get('limit'), 10, 1, 30);
  const tech = (searchParams.get('tech') || '').trim();
  const q = (searchParams.get('q') || searchParams.get('query') || '').trim();
  const level = (searchParams.get('level') || '').trim();
  const portal = (searchParams.get('portal') || '').trim();
  const maxAgeDays = clampInt(searchParams.get('maxAgeDays'), cfg.gringaMaxAgeDays || 10, 1, 30);
  const minScore = clampInt(searchParams.get('minScore'), 50, 0, 100);
  const validateParam = (searchParams.get('validate') || 'true').trim().toLowerCase();
  const validate = validateParam !== 'false' && validateParam !== '0';

  return {
    track,
    limit,
    tech,
    q,
    level,
    portal,
    maxAgeDays,
    minScore,
    validate
  };
}

async function fetchGringaForApi(searchParams, cfg = loadConfig()) {
  const params = parseGringaApiParams(searchParams, cfg);
  const hasExplicitMaxAge = Boolean((searchParams.get('maxAgeDays') || '').trim());
  const hasExplicitMinScore = Boolean((searchParams.get('minScore') || '').trim());
  const hasFilter = Boolean(params.tech || params.q || params.level || params.portal);

  let result = await fetchHotGringaJobs({
    track: params.track,
    limit: params.limit,
    tech: params.tech,
    q: params.q,
    level: params.level,
    portal: params.portal,
    maxAgeDays: params.maxAgeDays,
    minScore: params.minScore,
    validateLinks: params.validate,
    companyBlocklist: cfg.companyBlocklist
  });

  if (result.jobs.length === 0 && hasFilter && (!hasExplicitMaxAge || !hasExplicitMinScore)) {
    const fallbackMaxAge = hasExplicitMaxAge ? params.maxAgeDays : Math.max(params.maxAgeDays, 14);
    const fallbackMinScore = hasExplicitMinScore ? params.minScore : Math.min(params.minScore, 25);

    if (fallbackMaxAge !== params.maxAgeDays || fallbackMinScore !== params.minScore) {
      result = await fetchHotGringaJobs({
        track: params.track,
        limit: params.limit,
        tech: params.tech,
        q: params.q,
        level: params.level,
        portal: params.portal,
        maxAgeDays: fallbackMaxAge,
        minScore: fallbackMinScore,
        validateLinks: params.validate
      });
      params.maxAgeDays = fallbackMaxAge;
      params.minScore = fallbackMinScore;
      params.fallbackApplied = true;
    }
  }

  return { params, jobs: result.jobs, stats: result.stats };
}

function parseGringaCommandArgs(rawArgs) {
  const trimmed = String(rawArgs || '').trim();
  if (!trimmed) {
    return {
      mode: 'search',
      track: 'all',
      limit: 5,
      portal: '',
      inaccessiblePortals: [],
      level: '',
      query: ''
    };
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const firstLower = tokens[0].toLowerCase();

  if (['portais', 'portal', 'fontes', 'sites'].includes(firstLower) && tokens.length === 1) {
    return { mode: 'portals' };
  }

  if (['help', 'ajuda', '?'].includes(firstLower)) {
    return { mode: 'help' };
  }

  let limit = 5;
  const lastTok = tokens[tokens.length - 1];
  if (/^\d{1,2}$/.test(lastTok)) {
    limit = Math.max(1, Math.min(parseInt(lastTok, 10), 10));
    tokens.pop();
  }

  let track = 'all';
  let level = '';
  const portals = [];
  const inaccessiblePortals = [];
  const queryTokens = [];

  for (const rawTok of tokens) {
    const tok = rawTok.toLowerCase();

    if (['remoto', 'remote'].includes(tok)) {
      track = 'remote';
      continue;
    }
    if (['visto', 'visa', 'europa', 'relocacao', 'relocation', 'eu'].includes(tok)) {
      track = 'visa';
      continue;
    }
    if (['all', 'todos', 'todas'].includes(tok)) {
      track = 'all';
      continue;
    }

    if (tok.includes(',')) {
      const subTokens = tok.split(',').map((s) => s.trim()).filter(Boolean);
      const matchedSubs = subTokens.filter((s) => PORTAL_LOOKUP.has(s));
      if (matchedSubs.length > 0 && matchedSubs.length === subTokens.length) {
        for (const sub of matchedSubs) {
          const p = PORTAL_LOOKUP.get(sub);
          if (p.accessible) {
            if (!portals.includes(p.id)) portals.push(p.id);
          } else if (!inaccessiblePortals.some((x) => x.id === p.id)) {
            inaccessiblePortals.push(p);
          }
        }
        continue;
      }
    }

    if (PORTAL_LOOKUP.has(tok)) {
      const p = PORTAL_LOOKUP.get(tok);
      if (p.accessible) {
        if (!portals.includes(p.id)) portals.push(p.id);
      } else if (!inaccessiblePortals.some((x) => x.id === p.id)) {
        inaccessiblePortals.push(p);
      }
      continue;
    }

    if (['junior', 'jr', 'estagio', 'intern'].includes(tok)) {
      level = 'junior';
      continue;
    }
    if (['pleno', 'pl', 'mid', 'middle', 'mid-level'].includes(tok)) {
      level = 'pleno';
      continue;
    }
    if (['senior', 'sr', 'staff', 'lead', 'principal'].includes(tok)) {
      level = 'senior';
      continue;
    }

    queryTokens.push(rawTok);
  }

  return {
    mode: 'search',
    track,
    limit,
    portal: portals.join(','),
    inaccessiblePortals,
    level,
    query: queryTokens.join(' ').trim()
  };
}

function scheduleRadarTimer(intervalMinutes) {
  if (radarTimer) {
    clearTimeout(radarTimer);
    radarTimer = null;
  }

  const minutes = Math.max(1, Math.min(1440, Number(intervalMinutes) || DEFAULT_CONFIG.intervalMinutes));
  const delayMs = minutes * 60 * 1000;

  radarTimer = setTimeout(async () => {
    try {
      await checkAndBroadcastJobs();
    } catch (err) {
      console.error('[Radar] Erro inesperado no ciclo agendado:', err.message);
    } finally {
      const latestCfg = loadConfig();
      scheduleRadarTimer(latestCfg.intervalMinutes);
    }
  }, delayMs);

  if (typeof radarTimer.unref === 'function') {
    radarTimer.unref();
  }
}

const channelRuntime = new Map();
let channelSyncRunning = false;
let channelSnapshotTimer = null;
const CHANNEL_SNAPSHOT_DEBOUNCE_MS = 60 * 1000;

function extractMessageText(msg) {
  const raw = msg && msg.message ? msg.message : {};
  const inner = raw.ephemeralMessage?.message || raw.viewOnceMessage?.message || raw;
  return String(
    inner.conversation ||
      inner.extendedTextMessage?.text ||
      inner.imageMessage?.caption ||
      inner.videoMessage?.caption ||
      inner.documentMessage?.caption ||
      ''
  ).trim();
}

function readNewsletterMeta(meta) {
  return {
    jid: meta?.id || null,
    name: meta?.thread_metadata?.name?.text || meta?.name || null,
    subscribers: Number(meta?.thread_metadata?.subscribers_count ?? meta?.subscribers ?? 0) || 0,
    state: meta?.state?.type || null
  };
}

function scheduleChannelSnapshot() {
  if (channelSnapshotTimer) return;
  channelSnapshotTimer = setTimeout(async () => {
    channelSnapshotTimer = null;
    try {
      await saveChannelSnapshot(exportChannelJobs());
    } catch (err) {
      console.error('[Canais] Erro ao salvar snapshot:', err.message);
    }
  }, CHANNEL_SNAPSHOT_DEBOUNCE_MS);
  if (typeof channelSnapshotTimer.unref === 'function') channelSnapshotTimer.unref();
}

function findChannel(config, ref) {
  const channels = config.whatsappChannels || [];
  const token = String(ref || '').trim();
  if (!token) return null;
  if (/^\d{1,2}$/.test(token)) {
    return channels[parseInt(token, 10) - 1] || null;
  }
  const code = extractChannelCode(token) || token;
  return channels.find((c) => c.code === code || c.jid === token) || null;
}

async function syncOneChannel(channel) {
  if (!newsletterEnabled()) return { ok: false, error: 'Escuta desativada no ambiente' };
  const rt = channelRuntime.get(channel.code) || {};
  if (!sock || connectionStatus !== 'open') {
    const out = { ...rt, status: 'offline', error: 'WhatsApp desconectado' };
    channelRuntime.set(channel.code, out);
    return { ok: false, error: out.error };
  }

  try {
    if (typeof sock.newsletterMetadata !== 'function') {
      throw new Error('Baileys sem suporte a newsletter');
    }
    const rawMeta = await sock.newsletterMetadata(channel.jid ? 'jid' : 'invite', channel.jid || channel.code);
    const meta = readNewsletterMeta(rawMeta);
    if (!meta.jid) throw new Error('canal nao encontrado');

    const cfg = loadConfig();
    const stored = (cfg.whatsappChannels || []).find((c) => c.code === channel.code);
    if (stored) {
      let changed = false;
      if (stored.jid !== meta.jid) {
        stored.jid = meta.jid;
        changed = true;
      }
      if (meta.name && (!stored.name || stored.name === stored.code)) {
        stored.name = meta.name.slice(0, 80);
        changed = true;
      }
      if (changed) await saveConfig(cfg);
    }

    try {
      if (typeof sock.newsletterFollow === 'function') await sock.newsletterFollow(meta.jid);
    } catch {
      // ja segue o canal ou follow indisponivel: segue para a inscricao
    }
    try {
      if (typeof sock.subscribeNewsletterUpdates === 'function') {
        await sock.subscribeNewsletterUpdates(meta.jid);
      }
    } catch (subErr) {
      console.error(`[Canais] Falha ao assinar atualizacoes de ${channel.code}:`, subErr.message);
    }

    channelRuntime.set(channel.code, {
      status: 'ativo',
      error: null,
      subscribers: meta.subscribers,
      lastSyncAt: new Date().toISOString()
    });
    return { ok: true, jid: meta.jid, name: meta.name, subscribers: meta.subscribers };
  } catch (err) {
    channelRuntime.set(channel.code, {
      ...rt,
      status: 'erro',
      error: err.message || String(err),
      lastSyncAt: new Date().toISOString()
    });
    return { ok: false, error: err.message || String(err) };
  }
}

async function syncWhatsAppChannels() {
  if (!newsletterEnabled() || channelSyncRunning) return;
  const cfg = loadConfig();
  if (cfg.listenWhatsAppChannels === false) return;

  channelSyncRunning = true;
  try {
    const channels = (cfg.whatsappChannels || []).filter((c) => c.enabled);
    for (const channel of channels) {
      if (!sock || connectionStatus !== 'open') break;
      const res = await syncOneChannel(channel);
      console.log(
        `[Canais] ${channel.code}: ${res.ok ? `ok (${res.subscribers || 0} seguidores)` : `falhou (${res.error})`}`
      );
      await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 1000)));
    }
  } catch (err) {
    console.error('[Canais] Erro na sincronizacao:', err.message);
  } finally {
    channelSyncRunning = false;
  }
}

function handleNewsletterMessage(msg) {
  const from = msg?.key?.remoteJid;
  if (!from || !from.endsWith('@newsletter')) return false;

  const cfg = loadConfig();
  if (!newsletterEnabled() || cfg.listenWhatsAppChannels === false) return true;

  const channel = (cfg.whatsappChannels || []).find((c) => c.enabled && c.jid === from);
  if (!channel) return true;

  const text = extractMessageText(msg);
  if (!text) return true;

  try {
    const result = ingestWhatsAppChannelMessage(msg, {
      code: channel.code,
      jid: channel.jid,
      name: channel.name
    });
    if (result && result.accepted) {
      console.log(`[Canais] Vaga capturada em ${channel.name}: ${result.job?.title || 'sem titulo'}`);
      scheduleChannelSnapshot();
    }
  } catch (err) {
    console.error('[Canais] Erro ao ingerir post:', err.message);
  }
  return true;
}

async function collectChannelCandidates(config, seenJobs, alreadyPicked, room) {
  if (room <= 0 || config.listenWhatsAppChannels === false) return [];
  try {
    const pool = await getWhatsAppChannelJobs({ maxAgeDays: AUTO_BROADCAST_MAX_AGE_DAYS, limit: 20 });
    const pickedIds = new Set((alreadyPicked || []).map((j) => j.canonicalId).filter(Boolean));
    const out = [];
    for (const job of pool || []) {
      if (out.length >= room) break;
      if (isJobSeen(job, seenJobs)) continue;
      if (job.canonicalId && pickedIds.has(job.canonicalId)) continue;
      const ok = matchesJobFilters(job, {
        levels: config.levels,
        locationFilter: config.locationFilter,
        techFilter: config.techFilter,
        keywordFilter: config.keywordFilter,
        maxAgeDays: config.maxJobAgeDays,
        includeUnspecifiedLevel: true
      });
      if (ok) out.push(job);
    }
    return out;
  } catch (err) {
    console.error('[Canais] Erro ao coletar vagas de canais:', err.message);
    return [];
  }
}

function formatBroadcastCard(job) {
  const emailOnly = job.applyEmail && !job.applyUrl;
  if (job.source === 'whatsapp_channel' || emailOnly) {
    return formatDirectJobMessage(job);
  }
  return formatJobMessage(job);
}

function buildChannelsListMessage(config) {
  const channels = config.whatsappChannels || [];
  const stats = getChannelIngestionStats() || { byChannel: {} };
  const sourceTelegramOn = getEnabledSourceList(config).includes('telegram');

  const waLines = channels.length
    ? channels.map((c, i) => {
        const rt = channelRuntime.get(c.code) || {};
        const captured = stats.byChannel?.[c.code]?.ingested || 0;
        const state = !c.enabled ? 'OFF' : rt.status || (connectionStatus === 'open' ? 'aguardando sync' : 'offline');
        const jidText = c.jid ? 'JID ok' : 'JID pendente';
        return `${i + 1}. *${c.name}* [${state}] (${jidText}, ${captured} vagas capturadas, codigo ${c.code})`;
      })
    : ['Nenhum canal cadastrado.'];

  const tgLines = (TELEGRAM_CHANNELS || []).map((t) => `- ${t.label} (t.me/${t.username})`);

  return sanitizeDashes(
    `*Canais de Vagas Monitorados:*\n\n` +
      `*WhatsApp Channels* (escuta ${config.listenWhatsAppChannels === false ? 'DESLIGADA' : 'ligada'}, total ${stats.storedCount || 0} vagas no cache):\n` +
      waLines.join('\n') +
      `\n\n*Feeds Telegram* (fonte telegram ${sourceTelegramOn ? 'ON' : 'OFF'}):\n` +
      (tgLines.join('\n') || '- nenhum') +
      `\n\nComandos:\n` +
      `- *!canais add <link_ou_codigo> [nome]*\n` +
      `- *!canais on|off|remover <numero_ou_codigo>*\n` +
      `- *!canais vagas [N]* -> ultimas vagas capturadas\n` +
      `- *!canais escuta on|off* -> liga/desliga a escuta de canais`
  );
}

async function handleChannelsCommand(argStr, sendReply, config = loadConfig()) {
  const tokens = String(argStr || '').trim().split(/\s+/).filter(Boolean);
  const sub = (tokens[0] || '').toLowerCase();

  if (!sub || ['listar', 'list', 'status'].includes(sub)) {
    await sendReply(buildChannelsListMessage(config));
    return true;
  }

  if (sub === 'vagas' || sub === 'jobs') {
    const count = parseCount(tokens.slice(1).join(' '), 5, 10);
    const jobs = await getWhatsAppChannelJobs({ limit: count, maxAgeDays: 30 });
    if (!jobs || jobs.length === 0) {
      await sendReply('Nenhuma vaga capturada dos canais ainda. Use *!canais* para ver o status da escuta.');
      return true;
    }
    await sendReply(`*Ultimas ${jobs.length} vagas capturadas dos canais:*`);
    for (const job of jobs) {
      await sendReply(sanitizeDashes(formatDirectJobMessage(job)));
      await new Promise((r) => setTimeout(r, 700));
    }
    return true;
  }

  if (sub === 'escuta') {
    const arg = (tokens[1] || '').toLowerCase();
    if (!['on', 'off'].includes(arg)) {
      await sendReply(`Escuta de canais: *${config.listenWhatsAppChannels === false ? 'OFF' : 'ON'}*. Use *!canais escuta on* ou *off*.`);
      return true;
    }
    config.listenWhatsAppChannels = arg === 'on';
    await saveConfig(config);
    if (arg === 'on') syncWhatsAppChannels().catch(() => {});
    await sendReply(`Escuta de canais *${arg.toUpperCase()}*.${arg === 'off' ? ' Reinicie o bot para o WhatsApp parar de entregar os posts.' : ''}`);
    return true;
  }

  if (sub === 'add' || sub === 'adicionar') {
    const code = extractChannelCode(tokens[1]);
    if (!code) {
      await sendReply('Informe o link ou codigo. Ex: *!canais add https://whatsapp.com/channel/0029Vb75qQmJ93wMozHSeI1j Vagas TI*');
      return true;
    }
    const existing = (config.whatsappChannels || []).find((c) => c.code === code);
    if (existing) {
      await sendReply(`O canal *${existing.name}* ja esta cadastrado (${existing.enabled ? 'ativo' : 'OFF'}).`);
      return true;
    }
    const name = tokens.slice(2).join(' ').trim().slice(0, 80) || code;
    config.whatsappChannels = [...(config.whatsappChannels || []), { code, jid: null, name, enabled: true }];
    await saveConfig(config);

    if (sock && connectionStatus === 'open') {
      const added = loadConfig().whatsappChannels.find((c) => c.code === code);
      const res = await syncOneChannel(added);
      if (res.ok) {
        await sendReply(
          sanitizeDashes(`Canal *${loadConfig().whatsappChannels.find((c) => c.code === code)?.name || name}* adicionado e seguido (${res.subscribers || 0} seguidores). Novas vagas serao capturadas automaticamente.`)
        );
      } else {
        await sendReply(sanitizeDashes(`Canal salvo, mas nao consegui seguir agora (${res.error}). Ele sera sincronizado na proxima conexao.`));
      }
    } else {
      await sendReply('Canal salvo. Ele sera seguido assim que o WhatsApp conectar.');
    }
    return true;
  }

  if (['on', 'off', 'remover', 'remove', 'rm'].includes(sub)) {
    const channel = findChannel(config, tokens[1]);
    if (!channel) {
      await sendReply('Canal nao encontrado. Use *!canais* para ver os numeros e codigos.');
      return true;
    }
    if (sub === 'on' || sub === 'off') {
      channel.enabled = sub === 'on';
      await saveConfig(config);
      if (channel.enabled) syncOneChannel(channel).catch(() => {});
      await sendReply(`Canal *${channel.name}* ${channel.enabled ? 'ativado' : 'desativado'}.`);
      return true;
    }

    config.whatsappChannels = config.whatsappChannels.filter((c) => c.code !== channel.code);
    await saveConfig(config);
    channelRuntime.delete(channel.code);
    try {
      if (channel.jid && sock && connectionStatus === 'open' && typeof sock.newsletterUnfollow === 'function') {
        await sock.newsletterUnfollow(channel.jid);
      }
    } catch {
      // melhor esforco
    }
    await sendReply(`Canal *${channel.name}* removido.`);
    return true;
  }

  await sendReply('Subcomando invalido. Use *!canais*, *!canais add*, *!canais on|off|remover*, *!canais vagas* ou *!canais escuta on|off*.');
  return true;
}

function parseEmailCommandArgs(rawArgs) {
  const tokens = String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
  let limit = 5;
  if (tokens.length && /^\d{1,2}$/.test(tokens[tokens.length - 1])) {
    limit = Math.max(1, Math.min(parseInt(tokens.pop(), 10), 15));
  }
  let scope = 'all';
  let level = '';
  const query = [];
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (['br', 'brasil'].includes(low)) scope = 'br';
    else if (['gringa', 'gringo', 'intl', 'internacional'].includes(low)) scope = 'gringa';
    else if (['junior', 'jr', 'estagio'].includes(low)) level = 'junior';
    else if (['pleno', 'mid'].includes(low)) level = 'pleno';
    else if (['senior', 'sr'].includes(low)) level = 'senior';
    else query.push(tok);
  }
  return { scope, level, limit, query: query.join(' ').trim() };
}

async function handleEmailCommand(argStr, sendReply, config = loadConfig()) {
  const parsed = parseEmailCommandArgs(argStr);
  await sendReply(
    `Buscando ate *${parsed.limit}* vagas com *email direto* do recrutador (${parsed.scope === 'br' ? 'Brasil' : parsed.scope === 'gringa' ? 'Gringa' : 'Brasil + Gringa'})...`
  );

  const { jobs, stats } = await fetchDirectContactJobs({
    scope: parsed.scope,
    limit: parsed.limit,
    query: parsed.query,
    level: parsed.level,
    validateLinks: config.enableLinkCheck
  });
  recordFetchStats(stats);

  if (!jobs || jobs.length === 0) {
    await sendReply(
      'Nenhuma vaga com email direto encontrada agora. Tente *!email gringa*, *!email br python* ou mais tarde.'
    );
    return true;
  }

  await sendReply(
    sanitizeDashes(`📩 *Top ${jobs.length} vagas com email direto* (${stats?.durationMs || 0}ms)`)
  );
  for (const job of jobs) {
    await new Promise((r) => setTimeout(r, 700));
    await sendReply(sanitizeDashes(formatDirectJobMessage(job)));
  }
  return true;
}

async function fetchDirectForApi(searchParams) {
  const scopeRaw = (searchParams.get('scope') || 'all').trim().toLowerCase();
  const scope = ['br', 'gringa'].includes(scopeRaw) ? scopeRaw : 'all';
  const params = {
    scope,
    limit: clampInt(searchParams.get('limit'), 10, 1, 30),
    tech: (searchParams.get('tech') || '').trim(),
    q: (searchParams.get('q') || searchParams.get('query') || '').trim(),
    level: (searchParams.get('level') || '').trim(),
    maxAgeDays: clampInt(searchParams.get('maxAgeDays'), 30, 1, 60),
    validate: !['false', '0'].includes((searchParams.get('validate') || 'true').trim().toLowerCase())
  };
  const { jobs, stats } = await fetchDirectContactJobs({
    scope: params.scope,
    limit: params.limit,
    tech: params.tech,
    query: params.q,
    level: params.level,
    maxAgeDays: params.maxAgeDays,
    validateLinks: params.validate
  });
  return { params, jobs, stats };
}

function buildChannelsPayload() {
  const cfg = loadConfig();
  const stats = getChannelIngestionStats();
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    listenWhatsAppChannels: cfg.listenWhatsAppChannels !== false,
    whatsappChannels: (cfg.whatsappChannels || []).map((c) => ({
      code: c.code,
      name: c.name,
      jid: c.jid,
      enabled: c.enabled,
      url: `https://whatsapp.com/channel/${c.code}`,
      runtime: channelRuntime.get(c.code) || { status: connectionStatus === 'open' ? 'aguardando sync' : 'offline' },
      ingestion: stats?.byChannel?.[c.code] || null
    })),
    telegramChannels: (TELEGRAM_CHANNELS || []).map((t) => ({
      username: t.username,
      label: t.label,
      language: t.language,
      url: `https://t.me/s/${t.username}`
    })),
    telegramSourceEnabled: getEnabledSourceList(cfg).includes('telegram'),
    ingestion: stats
  };
}

async function seedInitialBacklogSilently(config, seenJobs) {
  if (hasSeededSessionBacklog) return;
  try {
    const { jobs } = await fetchAggregatedJobs({
      levels: ['todos'],
      locationFilter: 'todos',
      enabledSources: config.enabledSources,
      includeRemoteEn: true,
      maxJobAgeDays: Math.max(config.maxJobAgeDays || 14, 14),
      enableLinkCheck: false,
      seenIds: seenJobs,
      limit: 800
    });
    const channelExisting = await getWhatsAppChannelJobs({ maxAgeDays: 30, limit: 400 });
    const allBacklog = [...(jobs || []), ...(channelExisting || [])];
    if (allBacklog.length > 0) {
      await saveSeenJobs(allBacklog, seenJobs);
    }
    hasSeededSessionBacklog = true;
    console.log(
      `[Radar] Aquecimento silencioso concluido: ${allBacklog.length} vagas atuais marcadas como vistas (zero spam).`
    );
  } catch (err) {
    hasSeededSessionBacklog = true;
    console.error('[Radar] Aviso no aquecimento silencioso:', err.message);
  }
}

let sharedOutboxPool = null;
let sharedOutboxInstance = null;

function getSharedOutbox(db) {
  if (!db) return null;
  if (sharedOutboxPool !== db || !sharedOutboxInstance) {
    sharedOutboxPool = db;
    sharedOutboxInstance = createOutbox(db);
  }
  return sharedOutboxInstance;
}

async function checkAndBroadcastJobs() {
  if (isChecking) return null;
  if (!groupBroadcastEnabled() && !privateAlertsEnabled()) return null;
  if (!getPool() && !transportRegistry.isAnyConnected()) return null;

  const release = traffic.acquire();
  if (!release) return null;

  isChecking = true;
  const checkTimestamp = new Date().toISOString();
  runtimeStats.lastCheckAt = checkTimestamp;
  runtimeStats.lastCheckError = null;

  try {
    const config = loadConfig();
    const seenJobs = loadSeenJobs();

    // No primeiro ciclo apos subir o servidor, absorve todo o passivo silenciosamente (zero spam!)
    if (!hasSeededSessionBacklog) {
      await seedInitialBacklogSilently(config, seenJobs);
      return { sentJobsCount: 0, seeded: true };
    }

    if (config.autoBroadcast === false) {
      return { sentJobsCount: 0, paused: true };
    }

    const db = getPool();
    const targetGroups = groupBroadcastEnabled()
      ? (config.targetGroups || []).filter((jid) => isApprovedBroadcastTarget(jid)).slice(0, 20)
      : [];
    const alerts =
      db && privateAlertsEnabled()
        ? (
            await db.query(
              `SELECT a.jid, a.terms FROM vz_alerts a
               WHERE a.enabled AND NOT EXISTS (
                 SELECT 1 FROM vz_outbox o
                 WHERE o.destination_id = a.jid
                   AND o.delivery_kind = 'alert'
                   AND o.status <> 'failed'
                   AND o.alert_day = (now() AT TIME ZONE 'America/Sao_Paulo')::date
               )
               ORDER BY a.consent_at, a.jid LIMIT 100`
            )
          ).rows
        : [];

    if (!targetGroups.length && !alerts.length) {
      return null;
    }

    const maxToSend = Math.max(1, Math.min(10, Number(config.maxPerCycle) || MAX_BROADCAST_PER_CYCLE));
    const activeSources = getEnabledSourceList(config);
    console.log(
      `[Radar] Verificando ${activeSources.length} fontes (max ${maxToSend}/ciclo, ultimas 3h) | Niveis: ${config.levels.join(', ')} | Regiao: ${config.locationFilter} | Gringa: ${config.includeRemoteEn ? 'ON' : 'OFF'}`
    );

    const { jobs, stats } = await fetchAggregatedJobs({
      levels: config.levels,
      locationFilter: config.locationFilter,
      techFilter: config.techFilter,
      keywordFilter: config.keywordFilter,
      enabledSources: config.enabledSources,
      includeRemoteEn: config.includeRemoteEn,
      maxJobAgeDays: AUTO_BROADCAST_MAX_AGE_DAYS,
      allowUnknownDate: false,
      enableLinkCheck: config.enableLinkCheck !== false,
      seenIds: seenJobs,
      limit: maxToSend * 2,
      maxCandidatesToValidate: Math.max(maxToSend * 4, 8),
      validationConcurrency: 4,
      validationTimeoutMs: 6500
    });

    recordFetchStats(stats);
    runtimeStats.lastCheckDurationMs = stats.durationMs || 0;
    runtimeStats.lastRawCount = stats.totalRaw || 0;
    runtimeStats.lastSkippedSeenCount = stats.skippedSeen || 0;
    runtimeStats.lastStaleFilteredCount = stats.filteredStale || 0;
    runtimeStats.lastClosedFilteredCount = stats.filteredClosed || 0;
    runtimeStats.lastValidatedCount = stats.validation?.checked || 0;
    runtimeStats.lastMatchedCount = stats.afterFilters || 0;
    runtimeStats.lastPerSourceRaw = stats.perSourceRaw || {};
    runtimeStats.lastPerSourceMatched = stats.perSourceMatched || {};

    const channelCandidates = newsletterEnabled()
      ? await collectChannelCandidates(config, seenJobs, jobs, maxToSend)
      : [];
    const allFreshCandidates = [...channelCandidates, ...jobs];
    const overflowToMarkSeen = allFreshCandidates.slice(maxToSend * 2);
    if (overflowToMarkSeen.length > 0) {
      await saveSeenJobs(overflowToMarkSeen, seenJobs);
    }

    if (db) {
      const outbox = getSharedOutbox(db);
      let queued = 0;
      let jobsQueued = 0;

      for (const raw of allFreshCandidates.slice(0, maxToSend * 2)) {
        if (loadConfig().autoBroadcast === false || jobsQueued >= maxToSend) break;
        const job =
          raw.source === 'meupadrinho' && !raw.link_vaga && raw.nano_id
            ? await fetchJobDetails(raw)
            : raw;
        if (!job || job.vaga_encerrada || isJobSeen(job, seenJobs)) {
          if (job) await saveSeenJobs(job, seenJobs);
          continue;
        }
        const jobKey = buildCanonicalId(job);
        const url = job.applyUrl || job.link_vaga || job.url || job.sourceUrl;
        if (!jobKey || !url) continue;

        const check = job.validation || (await validateUrl(url, { timeoutMs: 6500 }));
        if (check.status !== 'open') {
          if (check.status === 'closed') await saveSeenJobs(job, seenJobs);
          continue;
        }

        const text = sanitizeDashes(formatBroadcastCard(job)).trim().slice(0, 3000);
        if (!text) continue;

        const id = await rememberCard(db, jobKey, text);
        const payload = id ? `${text}\nID: ${id}` : text;
        const rows = targetGroups.map((destination) => ({
          destination,
          job_key: jobKey,
          kind: 'group',
          payload,
          url
        }));
        for (const alert of alerts) {
          if (matchesTerms(text, alert.terms)) {
            rows.push({
              destination: alert.jid,
              job_key: jobKey,
              kind: 'alert',
              payload,
              url
            });
          }
        }
        const inserted = await outbox.enqueue(rows);
        if (inserted > 0) {
          await saveSeenJobs(job, seenJobs);
          jobsQueued += 1;
        }
        queued += inserted;
      }

      if (queued > 0) {
        void drainOutbox();
      }
      console.log(
        `[Radar] Concluido em ${stats.durationMs}ms | Brutas: ${stats.totalRaw} | Encerradas filtradas: ${stats.filteredClosed} | Enfileiradas na Outbox: ${queued}`
      );
      return { sentJobsCount: 0, queued, stats };
    }

    // Fallback para modo local sem PostgreSQL
    let sentJobsCount = 0;
    const toDeliver = allFreshCandidates.slice(0, maxToSend);

    for (const candidate of toDeliver) {
      if (!transportRegistry.isAnyConnected()) break;
      if (sentJobsCount >= maxToSend) break;
      if (isJobSeen(candidate, seenJobs)) continue;

      let jobData = candidate;
      if (candidate.source === 'meupadrinho' && !candidate.link_vaga && candidate.nano_id) {
        const enriched = await fetchJobDetails(candidate);
        if (!enriched || enriched.vaga_encerrada) {
          await saveSeenJobs(candidate, seenJobs);
          continue;
        }
        jobData = enriched;
      }

      if (isJobSeen(jobData, seenJobs)) {
        await saveSeenJobs(jobData, seenJobs);
        continue;
      }

      const baseText = sanitizeDashes(formatBroadcastCard(jobData)).trim();
      if (!baseText) continue;
      const id = await rememberCard(null, buildCanonicalId(jobData), baseText);
      const msgText = id ? `${baseText}\nID: ${id}` : baseText;

      let deliveredToAny = false;
      for (const targetJid of targetGroups) {
        const adapter = transportRegistry.resolve(targetJid);
        if (!adapter || !adapter.isConnected()) continue;
        try {
          await transportRegistry.sendMessage(targetJid, msgText);
          deliveredToAny = true;
          await new Promise((r) => setTimeout(r, nextSendDelayMs()));
        } catch (sendErr) {
          console.error(`[Erro de envio] Nao foi possivel enviar para ${targetJid}:`, sendErr.message);
        }
      }

      if (deliveredToAny) {
        await saveSeenJobs(jobData, seenJobs);
        sentJobsCount += 1;
      }
    }

    runtimeStats.lastBroadcastCount = sentJobsCount;
    runtimeStats.totalBroadcasted += sentJobsCount;

    console.log(
      `[Radar] Concluido em ${stats.durationMs}ms | Brutas: ${stats.totalRaw} | Encerradas filtradas: ${stats.filteredClosed} | Enviadas: ${sentJobsCount}`
    );

    return { sentJobsCount, stats };
  } catch (err) {
    runtimeStats.lastCheckError = err.message || String(err);
    console.error('[Radar] Erro na verificacao de vagas:', err.message);
    return null;
  } finally {
    isChecking = false;
    release();
  }
}

async function drainOutbox() {
  if (
    drainingOutbox ||
    !transportRegistry.isAnyConnected() ||
    (!groupBroadcastEnabled() && !privateAlertsEnabled()) ||
    !getPool()
  ) {
    return 0;
  }

  drainingOutbox = true;
  let sent = 0;

  try {
    const db = getPool();
    const outbox = getSharedOutbox(db);
    await outbox.sweep();

    for (let i = 0; i < 10; i++) {
      const cfg = loadConfig();
      if (cfg.autoBroadcast === false || !transportRegistry.isAnyConnected()) break;
      const groups = groupBroadcastEnabled()
        ? (cfg.targetGroups || []).filter((jid) => isApprovedBroadcastTarget(jid)).slice(0, 20)
        : [];

      const result = await deliverOne(outbox, {
        groups,
        allowAlerts: privateAlertsEnabled(),
        prepare: async (row) => {
          const adapter = transportRegistry.resolve(row.destination_id);
          if (loadConfig().autoBroadcast === false || !adapter || !adapter.isConnected()) {
            return 'pending';
          }
          if (new Date(row.expires_at).getTime() <= Date.now()) return 'failed';
          if (row.delivery_kind === 'alert') {
            if (!privateAlertsEnabled()) return 'pending';
            const { rows } = await db.query('SELECT enabled FROM vz_alerts WHERE jid=$1', [row.destination_id]);
            if (!rows[0]?.enabled) return 'failed';
          } else if (
            !groupBroadcastEnabled() ||
            !isApprovedBroadcastTarget(row.destination_id) ||
            !(loadConfig().targetGroups || []).includes(row.destination_id)
          ) {
            return 'pending';
          }
          const isDirectMailto = String(row.vacancy_url || '').toLowerCase().startsWith('mailto:');
          if (!isDirectMailto) {
            const check = await validateUrl(row.vacancy_url, { timeoutMs: 6500 });
            if (check.status === 'closed') return 'failed';
            if (check.status !== 'open') return 'pending';
          }
          return 'send';
        },
        send: async (row) => {
          const latest = loadConfig();
          if (latest.autoBroadcast === false) {
            throw new Error('paused_before_send');
          }
          if (row.delivery_kind === 'group' && !(latest.targetGroups || []).includes(row.destination_id)) {
            throw new Error('group_removed');
          }
          return transportRegistry.sendMessage(row.destination_id, row.payload);
        }
      });

      if (result === 'deferred' || result === 'unknown') continue;
      if (result !== 'sent') break;
      sent += 1;
      await new Promise((resolve) => setTimeout(resolve, nextSendDelayMs()));
    }
  } catch (err) {
    console.error('[Outbox] Falha no worker:', err.code || err.name || err.message);
  } finally {
    if (sent > 0) {
      runtimeStats.lastBroadcastCount = sent;
      runtimeStats.totalBroadcasted += sent;
    }
    drainingOutbox = false;
  }

  return sent;
}

function preferLocalMatches(jobs, cityTerms) {
  if (!Array.isArray(jobs) || jobs.length === 0) return [];
  const terms = cityTerms.map((t) => t.toLowerCase());
  const localMatches = [];
  const remoteFallbacks = [];

  for (const job of jobs) {
    const haystack = [
      job.location || '',
      job.title || '',
      job.descriptionSnippet || ''
    ]
      .join(' ')
      .toLowerCase();

    if (terms.some((term) => haystack.includes(term))) {
      localMatches.push(job);
    } else {
      remoteFallbacks.push(job);
    }
  }

  return localMatches.length > 0 ? [...localMatches, ...remoteFallbacks] : jobs;
}

async function runManualSearch(config, searchOptions, count) {
  const { jobs, stats } = await fetchAggregatedJobs({
    enabledSources: config.enabledSources,
    includeRemoteEn: config.includeRemoteEn,
    maxJobAgeDays: config.maxJobAgeDays,
    enableLinkCheck: config.enableLinkCheck,
    levels: config.levels,
    locationFilter: 'todos',
    techFilter: [],
    keywordFilter: [],
    ...searchOptions,
    limit: count,
    seenIds: undefined,
    skipSeenIds: undefined,
    maxCandidatesToValidate: Math.max(count * 3, 18),
    validationConcurrency: 4,
    validationTimeoutMs: 6500
  });

  recordFetchStats(stats);
  return { jobs, stats };
}

async function sendJobsList(sendReply, jobs, emptyMessage) {
  if (!jobs || jobs.length === 0) {
    await sendReply(emptyMessage);
    return 0;
  }

  let sent = 0;
  for (const raw of jobs) {
    let jobData = raw;
    if (raw.source === 'meupadrinho' && !raw.link_vaga && raw.nano_id) {
      const details = await fetchJobDetails(raw);
      if (details) jobData = details;
    }
    if (!jobData || jobData.vaga_encerrada) continue;

    const text = sanitizeDashes(formatJobMessage(jobData));
    if (!text) continue;
    await sendReply(text);
    sent += 1;
    await new Promise((r) => setTimeout(r, 900));
  }

  if (sent === 0) {
    await sendReply(emptyMessage);
  }
  return sent;
}

function buildStatusMessage(config, chatId, seenSize) {
  const isGroupActive = config.targetGroups.includes(chatId);
  const activeSources = getEnabledSourceList(config);
  const techText = config.techFilter.length > 0 ? config.techFilter.join(', ') : 'Todas (sem filtro)';
  const keywordText = config.keywordFilter.length > 0 ? config.keywordFilter.join(', ') : 'Nenhuma';
  const gringaPortalsCount = getGringaPortals().filter((p) => p.accessible).length;

  return sanitizeDashes(
    `*Status do Vaguinhas:*\n\n` +
    `- Modo de banco: *${storageMode}*\n` +
    `- Disparo automatico global: *${config.autoBroadcast === false ? 'PAUSADO' : 'ATIVO'}* (max *${config.maxPerCycle || 2}* vagas a cada *${config.intervalMinutes} min*)\n` +
    `- Ativo neste chat: *${isGroupActive ? 'Sim' : 'Nao'}*\n` +
    `- Niveis monitorados: *${config.levels.join(', ')}*\n` +
    `- Filtro de regiao: *${config.locationFilter || 'todos'}*\n` +
    `- Filtro de techs: *${techText}*\n` +
    `- Palavras-chave: *${keywordText}*\n` +
    `- Vagas gringa (EN): *${config.includeRemoteEn ? 'Ativadas' : 'Desativadas'}* (${gringaPortalsCount} portais no !gringa)\n` +
    `- Validacao de link ativo: *${config.enableLinkCheck ? 'Ativada' : 'Desativada'}*\n` +
    `- Idade maxima: *${config.maxJobAgeDays} dias*\n` +
    `- Intervalo de checagem: *${config.intervalMinutes} min*\n` +
    `- Fontes ativas (${activeSources.length}): *${activeSources.join(', ') || 'nenhuma'}*\n` +
    `- Grupos cadastrados: *${config.targetGroups.length}*\n` +
    `- Canais WhatsApp: *${(config.whatsappChannels || []).filter((c) => c.enabled).length}/${(config.whatsappChannels || []).length}* ativos (escuta ${config.listenWhatsAppChannels === false ? 'OFF' : 'ON'}, ${(getChannelIngestionStats() || {}).storedCount || 0} vagas capturadas)\n` +
    `- Vagas em cache (dedup): *${seenSize}*\n\n` +
    `*Estatisticas da ultima checagem:*\n` +
    `- Horario: *${formatDateTimeBr(runtimeStats.lastCheckAt)}*\n` +
    `- Enviadas no ultimo broadcast: *${runtimeStats.lastBroadcastCount}* (Total: ${runtimeStats.totalBroadcasted})\n` +
    `- Encerradas filtradas: *${runtimeStats.lastClosedFilteredCount}* (Total: ${runtimeStats.totalClosedFiltered})\n` +
    `- Antigas filtradas: *${runtimeStats.lastStaleFilteredCount}* (Total: ${runtimeStats.totalStaleFiltered})`
  );
}

function buildGringaHelpMessage() {
  return sanitizeDashes(
    `*Radar Gringa (!gringa / !vagagringa):*\n\n` +
    `Vagas internacionais filtradas por elegibilidade geografica, lista configuravel de empresas (companyBlocklist) e validacao de links abertos.\n\n` +
    `*Comandos rapidos:*\n` +
    `- *!gringa* -> Top 5 vagas quentes (Remoto Brasil + Visto Europa)\n` +
    `- *!gringa 8* -> Top N vagas quentes (1 a 10)\n` +
    `- *!gringa remoto [termo] [N]* -> Track 1: Remoto do Brasil em USD/EUR\n` +
    `- *!gringa visto [termo] [N]* -> Track 2: Visto e relocacao na Europa (aliases: europa, relocacao)\n` +
    `- *!gringa python 5* -> Filtra por stack, cargo ou nivel (junior, pleno, senior)\n` +
    `- *!gringa portais* -> Lista os 14 portais curados e aliases\n` +
    `- *!gringa yc*, *!gringa hn*, *!gringa getonbrd*, *!gringa ats*, *!gringa landingjobs* -> Filtra por portal especifico\n\n` +
    `*API JSON:* GET /api/gringa e GET /api/gringa/portals`
  );
}

function buildHelpMessage(config) {
  return sanitizeDashes(
    `*Central de Comandos do Vaguinhas:*\n\n` +
    `*Vagas Gringa Quentes (!gringa / !vagagringa):*\n` +
    `- *!gringa* -> Top 5 vagas quentes internacionais (USD/EUR + Visto UE)\n` +
    `- *!gringa remoto [stack] [N]* -> Remoto do Brasil em USD/EUR\n` +
    `- *!gringa visto [stack] [N]* -> Relocacao e visto na Europa\n` +
    `- *!gringa python 5* -> Vagas internacionais por tech ou nivel\n` +
    `- *!gringa portais* -> Lista os 14 portais curados (YC, HN, GetOnBoard, ATS, Landing.jobs...)\n` +
    `- *!gringa help* -> Ajuda detalhada do modo gringa e API /api/gringa\n\n` +
    `*Email Direto do Recrutador (!email / !direto):*\n` +
    `- *!email* -> Top 5 vagas com email direto (Brasil + Gringa) e assunto sugerido\n` +
    `- *!email br python 5* -> So Brasil, filtrando por stack (ou *!email gringa 3*)\n\n` +
    `*Canais de Vagas (!canais):*\n` +
    `- *!canais* -> Lista canais WhatsApp e feeds Telegram monitorados\n` +
    `- *!canais vagas 5* -> Ultimas vagas capturadas dos canais\n` +
    `- *!canais add <link> [nome]* -> Segue um novo canal do WhatsApp\n` +
    `- *!canais on|off|remover <numero>* -> Gerencia canais\n\n` +
    `*Buscas Brasil e Gerais (1 a 15):*\n` +
    `- *!vagas remoto 10* -> Traz 10 vagas remotas\n` +
    `- *!vagas sorocaba 10* -> Traz 10 vagas em Sorocaba\n` +
    `- *!vagas sp 8* -> Traz 8 vagas em SP e regiao\n` +
    `- *!vagas buscar python 5* -> Busca por tecnologia ou termo\n` +
    `- *!vagas agora 6* -> Traz as 6 vagas mais novas\n\n` +
    `*Configuracoes dos alertas automaticos:*\n` +
    `- *!vagas aqui* -> Ativa alertas neste chat (max ${config.maxPerCycle || 2} a cada ${config.intervalMinutes} min)\n` +
    `- *!vagas parar* -> Desativa alertas neste chat\n` +
    `- *!vagas pausar* / *!vagas retomar* -> Pausa ou retoma todos os disparos automaticos\n` +
    `- *!vagas limite 2* -> Maximo de vagas enviadas por ciclo (1 a 10)\n` +
    `- *!vagas status* -> Mostra fontes ativas, filtros e estatisticas\n` +
    `- *!vagas filtro sorocaba* -> Filtra regiao (sorocaba, sp, remoto, todos)\n` +
    `- *!vagas nivel estagio junior pleno* -> Define niveis monitorados\n` +
    `- *!vagas techs react node* -> Filtra por stacks (ou *!vagas techs limpar*)\n` +
    `- *!vagas keywords backend api* -> Filtra palavras-chave (ou *limpar*)\n` +
    `- *!vagas gringa on/off* -> Ativa/desativa vagas internacionais nos alertas\n` +
    `- *!vagas fonte* -> Lista e gerencia fontes (*!vagas fonte gupy off*)\n` +
    `- *!vagas intervalo 15* -> Altera intervalo em minutos\n` +
    `- *!vagas idade 14* -> Define idade maxima das vagas em dias\n` +
    `- *!vagas linkcheck on/off* -> Ativa/desativa checagem de link aberto`
  );
}

function buildSourcesMessage(config) {
  const enabledSet = new Set(getEnabledSourceList({ ...config, includeRemoteEn: true }));
  const available = getAvailableSources();
  const lines = available.map((src) => {
    const isOn = enabledSet.has(src.id);
    const statusLabel = isOn ? 'ON' : 'OFF';
    const langTag = src.language === 'en' ? 'EN' : 'PT-BR';
    return `- *${src.id}* [${statusLabel}] (${src.label}, ${langTag})`;
  });

  return sanitizeDashes(
    `*Fontes de Vagas Disponiveis:*\n\n` +
    lines.join('\n') +
    `\n\nNota: fontes EN dependem tambem de *!vagas gringa on/off* (atual: ${config.includeRemoteEn ? 'ON' : 'OFF'}).\n` +
    `Comandos:\n` +
    `- *!vagas fonte <nome> on|off*\n` +
    `- *!vagas fonte only meupadrinho github solides*\n` +
    `- *!vagas fonte padrao*`
  );
}

async function handleGringaCommand(rawArgs, sendReply, config = loadConfig()) {
  const parsed = parseGringaCommandArgs(rawArgs);

  if (parsed.mode === 'portals') {
    await sendReply(sanitizeDashes(formatGringaPortalsSummary()));
    return true;
  }

  if (parsed.mode === 'help') {
    await sendReply(buildGringaHelpMessage());
    return true;
  }

  if (parsed.inaccessiblePortals.length > 0 && !parsed.portal) {
    const details = parsed.inaccessiblePortals
      .map((p) => `- *${p.name}* (${p.status}): ${p.notes}`)
      .join('\n');
    await sendReply(
      sanitizeDashes(
        `*Portal temporariamente indisponivel para scraping direto:*\n\n` +
        `${details}\n\n` +
        `Portais Europa/Visto ativos agora: *landingjobs*, *relocateme*, *estonia* e *arbeitnow*.\n` +
        `Exemplo: *!gringa visto* ou *!gringa landingjobs*`
      )
    );
    return true;
  }

  const baseMaxAge = config.gringaMaxAgeDays || 10;
  const baseMinScore = config.gringaMinScore !== undefined ? config.gringaMinScore : 55;
  const isFiltered = Boolean(parsed.query || parsed.level || parsed.portal || parsed.track === 'visa');
  const firstMinScore = isFiltered ? Math.min(baseMinScore, 45) : baseMinScore;

  let result = await fetchHotGringaJobs({
    track: parsed.track,
    limit: parsed.limit,
    query: parsed.query,
    level: parsed.level,
    portal: parsed.portal,
    maxAgeDays: baseMaxAge,
    minScore: firstMinScore,
    validateLinks: config.enableLinkCheck
  });

  if (result.jobs.length === 0 && isFiltered) {
    result = await fetchHotGringaJobs({
      track: parsed.track,
      limit: parsed.limit,
      query: parsed.query,
      level: parsed.level,
      portal: parsed.portal,
      maxAgeDays: Math.max(baseMaxAge, 14),
      minScore: 20,
      validateLinks: config.enableLinkCheck
    });
  }

  const { jobs, stats } = result;
  recordFetchStats(stats);

  if (!jobs || jobs.length === 0) {
    const scopeParts = [];
    if (parsed.track === 'remote') scopeParts.push('Track Remoto USD/EUR');
    else if (parsed.track === 'visa') scopeParts.push('Track Visto/Europa');
    if (parsed.portal) scopeParts.push(`portal: ${parsed.portal}`);
    if (parsed.level) scopeParts.push(`nivel: ${parsed.level}`);
    if (parsed.query) scopeParts.push(`termo: ${parsed.query}`);
    const scopeLabel = scopeParts.length > 0 ? ` (${scopeParts.join(' | ')})` : '';

    await sendReply(
      sanitizeDashes(
        `Nenhuma vaga gringa quente encontrada agora${scopeLabel}.\n` +
        `Use *!gringa portais* para ver os portais ativos ou tente *!gringa remoto* / *!gringa visto*.`
      )
    );
    return true;
  }

  const trackTitle =
    parsed.track === 'remote'
      ? 'Remoto USD/EUR'
      : parsed.track === 'visa'
      ? 'Visto & Relocacao Europa'
      : 'Remoto + Visto UE';
  const filterTags = [trackTitle];
  if (parsed.portal) filterTags.push(`Portal: ${parsed.portal}`);
  if (parsed.level) filterTags.push(`Nivel: ${parsed.level}`);
  if (parsed.query) filterTags.push(`Filtro: ${parsed.query}`);

  const rejectedFiltered = (stats.rejectedBlocklist || 0) + (stats.rejectedGeo || 0);
  const headerMsg = sanitizeDashes(
    `🔥 *Top ${jobs.length} Vagas Gringa Quentes*\n` +
    `🎯 ${filterTags.join(' | ')}\n` +
    `🛡️ Filtradas: ${rejectedFiltered} fora de elegibilidade/filtro, ${stats.filteredClosed || 0} encerradas (${stats.durationMs || 0}ms)`
  );

  await sendReply(headerMsg);

  for (const job of jobs) {
    const card = sanitizeDashes(formatGringaJobMessage(job, { showReasons: true }));
    if (!card) continue;
    await new Promise((r) => setTimeout(r, GRINGA_CARD_DELAY_MS));
    await sendReply(card);
  }

  return true;
}

async function runCommandTree(cmd, from, sendReply) {
  if (cmd.action === 'help') return sendReply(sanitizeDashes(publicHelp));
  if (cmd.action === 'gringaPortals') return sendReply(sanitizeDashes(formatGringaPortalsSummary()));
  if (cmd.action === 'gringaHelp') return sendReply(buildGringaHelpMessage());
  if (cmd.action === 'adminHelp') {
    return sendReply(
      '!admin status | !admin pausar | !admin retomar | !admin canais\nNo grupo aprovado: !admin grupo ativar ou !admin grupo pausar'
    );
  }
  if (cmd.action === 'admin') {
    return handleCommand({ rawText: cmd.args, from, sendReply });
  }

  const db = getPool();
  if (cmd.action !== 'search') {
    return personalCommand(
      db,
      cmd,
      from,
      sendReply,
      privateAlertsEnabled() && loadConfig().autoBroadcast !== false
    );
  }

  const config = loadConfig();
  let jobs = [];
  let format = formatJobMessage;
  let desiredCount = 5;
  let headerTitle = '*Vagas abertas*';

  if (cmd.mode === 'direct') {
    const parsed = parseEmailCommandArgs(cmd.args);
    desiredCount = Math.min(parsed.limit || 5, 8);
    const res = await fetchDirectContactJobs({
      scope: parsed.scope,
      query: parsed.query,
      level: parsed.level,
      limit: desiredCount,
      validateLinks: config.enableLinkCheck !== false
    });
    recordFetchStats(res.stats);
    jobs = res.jobs || [];
    format = formatDirectJobMessage;
    headerTitle = '*Vagas com e-mail direto*';
  } else if (cmd.mode === 'gringa' || cmd.mode === 'visa') {
    const cleanArgs = cmd.mode === 'visa' ? String(cmd.args || '').replace(/^europa(?: |$)/i, '') : String(cmd.args || '');
    const parsed = parseGringaCommandArgs(cleanArgs);
    if (parsed.mode === 'portals') return sendReply(sanitizeDashes(formatGringaPortalsSummary()));
    if (parsed.mode === 'help') return sendReply(buildGringaHelpMessage());
    if (parsed.inaccessiblePortals.length > 0 && !parsed.portal) {
      return handleGringaCommand(cleanArgs, sendReply, config);
    }

    const effectiveTrack = cmd.mode === 'visa' ? 'visa' : parsed.track;
    desiredCount = Math.min(parsed.limit || 5, 8);
    const baseMaxAge = config.gringaMaxAgeDays || 10;
    const baseMinScore = config.gringaMinScore !== undefined ? config.gringaMinScore : 55;
    const isFiltered = Boolean(parsed.query || parsed.level || parsed.portal || effectiveTrack === 'visa');

    let res = await fetchHotGringaJobs({
      track: effectiveTrack,
      query: parsed.query,
      level: parsed.level,
      portal: parsed.portal,
      limit: Math.max(desiredCount * 2, 12),
      maxAgeDays: baseMaxAge,
      minScore: isFiltered ? Math.min(baseMinScore, 45) : baseMinScore,
      validateLinks: config.enableLinkCheck !== false,
      companyBlocklist: config.companyBlocklist
    });
    if ((!res.jobs || res.jobs.length === 0) && isFiltered) {
      res = await fetchHotGringaJobs({
        track: effectiveTrack,
        query: parsed.query,
        level: parsed.level,
        portal: parsed.portal,
        limit: Math.max(desiredCount * 2, 12),
        maxAgeDays: Math.max(baseMaxAge, 14),
        minScore: 20,
        validateLinks: config.enableLinkCheck !== false,
        companyBlocklist: config.companyBlocklist
      });
    }
    recordFetchStats(res.stats);
    const filterMode = effectiveTrack === 'visa' ? 'visa' : 'gringa';
    jobs = (res.jobs || []).filter((job) => eligibleInternational(job, filterMode));
    format = formatGringaJobMessage;
    headerTitle =
      effectiveTrack === 'visa'
        ? '*Vagas Gringa: Visto & Relocacao Europa*'
        : '*Vagas Gringa: Remoto USD/EUR (Brasil/LATAM)*';
  } else {
    const rawTokens = String(cmd.args || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (rawTokens.length > 0 && /^\d{1,2}$/.test(rawTokens[rawTokens.length - 1])) {
      desiredCount = Math.max(1, Math.min(parseInt(rawTokens.pop(), 10), 8));
    }
    const lowerTokens = rawTokens.map((w) => w.toLowerCase());
    const aliases = { remoto: 'remoto', sp: 'sp', saopaulo: 'sp', sorocaba: 'sorocaba' };
    const regionToken = lowerTokens.find((word) => Object.hasOwn(aliases, word));
    const chosenRegion = regionToken ? aliases[regionToken] : config.locationFilter || 'todos';
    const searchTokens = rawTokens.filter((w) => w.toLowerCase() !== regionToken);
    const searchQuery = searchTokens.join(' ').trim();
    const mentionsExplicitLevel = /\b(estagio|junior|jr|pleno|senior|sr|staff|lead|todos)\b/i.test(searchQuery);

    const fetchLimit =
      chosenRegion === 'sorocaba' || chosenRegion === 'sp'
        ? Math.min(desiredCount * 2, 16)
        : desiredCount;

    const res = await fetchAggregatedJobs({
      levels: mentionsExplicitLevel || chosenRegion === 'sorocaba' || chosenRegion === 'sp' ? ['todos'] : config.levels,
      enabledSources: config.enabledSources,
      locationFilter: chosenRegion,
      formaTrabalho: chosenRegion === 'remoto' ? 'remoto' : undefined,
      includeRemoteEn: chosenRegion === 'sorocaba' || chosenRegion === 'sp' ? false : config.includeRemoteEn,
      termoBusca: searchQuery,
      maxJobAgeDays: config.maxJobAgeDays,
      enableLinkCheck: config.enableLinkCheck !== false,
      limit: fetchLimit,
      maxCandidatesToValidate: Math.min(Math.max(fetchLimit * 2, 6), 10),
      validationTimeoutMs: 3500
    });
    recordFetchStats(res.stats);
    let rawJobs = res.jobs || [];
    if (chosenRegion === 'sorocaba') {
      rawJobs = preferLocalMatches(rawJobs, ['sorocaba']);
    } else if (chosenRegion === 'sp') {
      rawJobs = preferLocalMatches(rawJobs, ['sao paulo', 'são paulo', 'sp', 'campinas', 'sorocaba', 'barueri', 'osasco']);
    }
    jobs = rawJobs;
    format = formatJobMessage;
    headerTitle =
      chosenRegion === 'sorocaba'
        ? '*Vagas em Sorocaba*'
        : chosenRegion === 'sp'
        ? '*Vagas em SP e Regiao*'
        : chosenRegion === 'remoto'
        ? '*Vagas 100% Remotas*'
        : searchQuery
        ? `*Vagas para: ${sanitizeDashes(searchQuery).slice(0, 50)}*`
        : '*Vagas Tech Abertas*';
  }

  const cards = [];
  for (const rawJob of (jobs || []).slice(0, desiredCount)) {
    let job = rawJob;
    if (rawJob.source === 'meupadrinho' && !rawJob.link_vaga && rawJob.nano_id) {
      const enriched = await fetchJobDetails(rawJob);
      if (enriched) job = enriched;
    }
    if (!job || job.vaga_encerrada || job.validation?.status === 'closed') continue;

    const full = sanitizeDashes(format(job)).trim().slice(0, 3000);
    if (!full) continue;

    const id = await rememberCard(db, buildCanonicalId(job), full);
    const title = sanitizeDashes(String(job.title || job.titulo_vaga || job.titulo || 'Vaga'))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 110);
    const company = sanitizeDashes(String(job.company || job.nome_empresa || job.empresa || ''))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 65);
    const rawUrl = String(job.applyUrl || job.link_vaga || job.url || job.sourceUrl || '').trim();
    const link = /^https?:\/\/[^\s]+$/i.test(rawUrl) && rawUrl.length <= 500 ? rawUrl : '';
    const location = sanitizeDashes(String(job.location || job.local || job.localizacao || ''))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 65);
    const salary = sanitizeDashes(String(job.salary || job.salario || ''))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 55);
    const directEmail = String(job.applyEmail || '').trim();
    const validDirect = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(directEmail) ? directEmail : '';
    const directSubject = validDirect && job.applySubject ? sanitizeDashes(String(job.applySubject)).slice(0, 70) : '';

    const idx = cards.length + 1;
    const headParts = [`*${idx}. ${title}*`];
    if (company) headParts.push(company);
    if (id) headParts.push(`ID \`${id}\``);
    if (job.validation && job.validation.status && job.validation.status !== 'open') {
      headParts.push('Abertura nao confirmada');
    }

    const metaParts = [];
    if (location) metaParts.push(location);
    if (salary) metaParts.push(salary);
    if (Array.isArray(job.techs) && job.techs.length > 0) {
      metaParts.push(job.techs.slice(0, 4).join(', '));
    }

    const chatId = String(from || '');
    const isGroupChat = chatId.endsWith('@g.us') || /^tg:-\d+$/.test(chatId);
    const contactLine = validDirect
      ? isGroupChat
        ? 'Contato direto disponivel no !email (envie no privado)'
        : `Candidatura: ${validDirect}${directSubject ? ` (Assunto: ${directSubject})` : ''}`
      : '';

    cards.push([headParts.join(' | '), metaParts.join(' | '), contactLine, link].filter(Boolean).join('\n'));
  }

  if (cards.length === 0) {
    return sendReply('Nenhuma vaga aberta encontrada para esses filtros agora.');
  }

  const footer = '_Use !salvas guardar ID (no privado) ou !reportar ID fechou._';
  const consolidated = `${headerTitle} (${cards.length})\n\n${cards.join('\n\n')}\n\n${footer}`;
  return sendReply(sanitizeDashes(consolidated).slice(0, 4000));
}

async function handleCommand({ rawText, from, sendReply }) {
  const trimmedRaw = String(rawText || '').trim();
  const text = trimmedRaw.toLowerCase();

  const isVagas = /^!vagas(?:\s+|$)/.test(text);
  const isAjuda = text === '!ajuda';
  const isGringaCmd = /^!gringa(?:\s+|$)/.test(text);
  const isVagaGringaCmd = /^!vagagringa(?:\s+|$)/.test(text);
  const isEmailCmd = /^!(?:email|direto)(?:\s+|$)/.test(text) || /^!vagas\s+(?:email|direto)(?:\s+|$)/.test(text);
  const isChannelsCmd = /^!(?:canais|canal)(?:\s+|$)/.test(text) || /^!vagas\s+(?:canais|canal)(?:\s+|$)/.test(text);

  if (!isVagas && !isAjuda && !isGringaCmd && !isVagaGringaCmd && !isEmailCmd && !isChannelsCmd) {
    return false;
  }

  const config = loadConfig();
  const seenJobs = loadSeenJobs();

  if (isEmailCmd) {
    const argStr = trimmedRaw.replace(/^!(?:vagas\s+)?(?:email|direto)\b/i, '').trim();
    return handleEmailCommand(argStr, sendReply, config);
  }

  if (isChannelsCmd) {
    const argStr = trimmedRaw.replace(/^!(?:vagas\s+)?(?:canais|canal)\b/i, '').trim();
    return handleChannelsCommand(argStr, sendReply, config);
  }

  if (isGringaCmd || isVagaGringaCmd) {
    const argStr = trimmedRaw.replace(/^!(?:vagagringa|gringa)\b/i, '').trim();
    return handleGringaCommand(argStr, sendReply, config);
  }

  if (text === '!vagas aqui') {
    if (!config.targetGroups.includes(from)) {
      config.targetGroups.push(from);
      await saveConfig(config);
      await sendReply(
        sanitizeDashes(
          `*Vaguinhas Ativado!*\n\n` +
          `Este chat recebera alertas de novas vagas a cada *${config.intervalMinutes} min*.\n` +
          `- Niveis: *${config.levels.join(', ')}*\n` +
          `- Filtro de regiao: *${config.locationFilter || 'todos'}*\n` +
          `- Vagas gringa (EN): *${config.includeRemoteEn ? 'Ativadas' : 'Desativadas'}*\n\n` +
          `Digite *!vagas status*, *!gringa* ou *!ajuda* para ver comandos.`
        )
      );
    } else {
      await sendReply('Este chat ja esta cadastrado para receber vagas!');
    }
    return true;
  }

  if (text === '!vagas parar') {
    config.targetGroups = config.targetGroups.filter((id) => id !== from);
    await saveConfig(config);
    await sendReply('Alertas automaticos desativados para este chat.');
    return true;
  }

  if (text === '!vagas pausar' || text === '!vagas silencio' || text === '!vagas autopost off') {
    config.autoBroadcast = false;
    await saveConfig(config);
    await sendReply('Disparos automaticos *PAUSADOS* (grupos e alertas privados). Os comandos manuais (*!gringa*, *!email*, *!vagas*) continuam funcionando normalmente. Use *!vagas retomar* quando quiser reativar.');
    return true;
  }

  if (text === '!vagas retomar' || text === '!vagas autopost on') {
    config.autoBroadcast = true;
    await saveConfig(config);
    await sendReply(`Disparos automaticos *REATIVADOS* (max *${config.maxPerCycle || 2}* vagas ineditas a cada *${config.intervalMinutes} min*).`);
    return true;
  }

  if (text.startsWith('!vagas limite')) {
    const arg = trimmedRaw.replace(/^!vagas\s+limite\b/i, '').trim();
    if (!arg) {
      await sendReply(`Limite atual por ciclo: *${config.maxPerCycle || 2}* vagas. Use *!vagas limite 2* (1 a 10).`);
      return true;
    }
    const lim = parseInt(arg, 10);
    if (Number.isNaN(lim) || lim < 1 || lim > 10) {
      await sendReply('Informe um limite entre 1 e 10. Ex: *!vagas limite 2*');
      return true;
    }
    config.maxPerCycle = lim;
    await saveConfig(config);
    await sendReply(`Limite por ciclo atualizado para *${lim}* vagas!`);
    return true;
  }

  if (text === '!vagas status') {
    await sendReply(buildStatusMessage(config, from, seenJobs.size));
    return true;
  }

  if (text === '!vagas' || text === '!ajuda' || text === '!vagas ajuda' || text === '!vagas help') {
    await sendReply(buildHelpMessage(config));
    return true;
  }

  if (text.startsWith('!vagas filtro')) {
    const arg = trimmedRaw.replace(/^!vagas\s+filtro\b/i, '').trim().toLowerCase();
    const chosen = !arg || arg === 'limpar' || arg === 'clear' ? 'todos' : arg;
    config.locationFilter = chosen;
    await saveConfig(config);
    await sendReply(
      sanitizeDashes(
        `*Filtro de regiao atualizado!*\n\n` +
        `Agora os alertas automaticos usam regiao: *${chosen.toUpperCase()}* (vagas remotas compativeis continuam incluidas).`
      )
    );
    return true;
  }

  if (text.startsWith('!vagas nivel') || text.startsWith('!vagas niveis')) {
    const argStr = trimmedRaw.replace(/^!vagas\s+nive(?:l|is)\b/i, '').trim();
    if (!argStr) {
      await sendReply(
        sanitizeDashes(
          `*Niveis atuais:* ${config.levels.join(', ')}\n\n` +
          `Para alterar, envie: *!vagas nivel estagio junior pleno*\n` +
          `Opcoes validas: estagio, junior, pleno, senior, todos`
        )
      );
      return true;
    }

    const tokens = parseListArgs(argStr).map(normalizeLevel).filter(Boolean);
    if (tokens.includes('todos') || tokens.includes('all') || tokens.includes('padrao') || tokens.includes('reset')) {
      config.levels = [...DEFAULT_CONFIG.levels];
    } else {
      const valid = Array.from(new Set(tokens.filter((t) => ALLOWED_LEVELS.has(t))));
      if (valid.length === 0) {
        await sendReply('Nenhum nivel valido informado. Use: estagio, junior, pleno, senior ou todos.');
        return true;
      }
      config.levels = valid;
    }

    await saveConfig(config);
    await sendReply(`*Niveis atualizados:* ${config.levels.join(', ')}`);
    return true;
  }

  if (text.startsWith('!vagas techs') || text.startsWith('!vagas tech')) {
    const argStr = trimmedRaw.replace(/^!vagas\s+techs?\b/i, '').trim();
    if (!argStr) {
      const current = config.techFilter.length > 0 ? config.techFilter.join(', ') : 'Nenhuma (aceita todas)';
      await sendReply(
        sanitizeDashes(
          `*Filtro de techs atual:* ${current}\n\n` +
          `Para definir: *!vagas techs react node typescript*\n` +
          `Para limpar: *!vagas techs limpar*`
        )
      );
      return true;
    }

    const lowerArg = argStr.toLowerCase();
    if (['limpar', 'clear', 'off', 'todos', 'todas', 'nenhum', 'nenhuma'].includes(lowerArg)) {
      config.techFilter = [];
      await saveConfig(config);
      await sendReply('*Filtro de techs limpo!* Todas as stacks serao monitoradas.');
      return true;
    }

    config.techFilter = normalizeStringList(parseListArgs(argStr), { lowercase: true });
    await saveConfig(config);
    await sendReply(`*Filtro de techs atualizado:* ${config.techFilter.join(', ')}`);
    return true;
  }

  if (
    text.startsWith('!vagas keywords') ||
    text.startsWith('!vagas keyword') ||
    text.startsWith('!vagas palavras')
  ) {
    const argStr = trimmedRaw.replace(/^!vagas\s+(?:keywords?|palavras)\b/i, '').trim();
    if (!argStr) {
      const current = config.keywordFilter.length > 0 ? config.keywordFilter.join(', ') : 'Nenhuma';
      await sendReply(
        sanitizeDashes(
          `*Filtro de palavras-chave atual:* ${current}\n\n` +
          `Para definir: *!vagas keywords backend api microservicos*\n` +
          `Para limpar: *!vagas keywords limpar*`
        )
      );
      return true;
    }

    const lowerArg = argStr.toLowerCase();
    if (['limpar', 'clear', 'off', 'todos', 'todas', 'nenhum', 'nenhuma'].includes(lowerArg)) {
      config.keywordFilter = [];
      await saveConfig(config);
      await sendReply('*Filtro de palavras-chave limpo!*');
      return true;
    }

    config.keywordFilter = normalizeStringList(parseListArgs(argStr), { lowercase: true });
    await saveConfig(config);
    await sendReply(`*Palavras-chave atualizadas:* ${config.keywordFilter.join(', ')}`);
    return true;
  }

  if (text.startsWith('!vagas fonte') || text.startsWith('!vagas fontes')) {
    const argStr = trimmedRaw.replace(/^!vagas\s+fontes?\b/i, '').trim();
    if (!argStr || argStr.toLowerCase() === 'list' || argStr.toLowerCase() === 'listar') {
      await sendReply(buildSourcesMessage(config));
      return true;
    }

    const tokens = parseListArgs(argStr);
    const first = tokens[0];
    const second = tokens[1];

    if (['todas', 'all', 'padrao', 'reset'].includes(first)) {
      config.enabledSources = [...DEFAULT_ENABLED_SOURCES];
      await saveConfig(config);
      await sendReply(`*Fontes restauradas para o padrao:* ${config.enabledSources.join(', ')}`);
      return true;
    }

    if (first === 'only' || first === 'so') {
      const chosen = tokens.slice(1).filter((id) => Boolean(SOURCES[id]));
      if (chosen.length === 0) {
        await sendReply(`Nenhuma fonte valida informada. Fontes validas: ${Object.keys(SOURCES).join(', ')}`);
        return true;
      }
      config.enabledSources = Array.from(new Set(chosen));
      await saveConfig(config);
      await sendReply(`*Fontes ativas atualizadas:* ${config.enabledSources.join(', ')}`);
      return true;
    }

    if (SOURCES[first] && ['on', 'off', 'ativar', 'desativar'].includes(second)) {
      const enable = second === 'on' || second === 'ativar';
      const next = new Set(config.enabledSources);
      if (enable) {
        next.add(first);
      } else {
        next.delete(first);
      }
      config.enabledSources = Array.from(next);
      await saveConfig(config);
      await sendReply(
        sanitizeDashes(
          `Fonte *${first}* ${enable ? 'ativada' : 'desativada'}.\n` +
          `Fontes ativas (${config.enabledSources.length}): *${config.enabledSources.join(', ') || 'nenhuma (usara padrao)'}*`
        )
      );
      return true;
    }

    if (first.startsWith('+') || first.startsWith('-')) {
      const next = new Set(config.enabledSources);
      let changed = false;
      for (const tok of tokens) {
        if (tok.startsWith('+') && SOURCES[tok.slice(1)]) {
          next.add(tok.slice(1));
          changed = true;
        } else if (tok.startsWith('-') && SOURCES[tok.slice(1)]) {
          next.delete(tok.slice(1));
          changed = true;
        }
      }
      if (changed) {
        config.enabledSources = Array.from(next);
        await saveConfig(config);
        await sendReply(`*Fontes ativas atualizadas:* ${config.enabledSources.join(', ')}`);
        return true;
      }
    }

    if (tokens.length === 1 && SOURCES[first]) {
      const enabledSet = new Set(getEnabledSourceList({ ...config, includeRemoteEn: true }));
      const stateText = enabledSet.has(first) ? 'ON' : 'OFF';
      await sendReply(
        sanitizeDashes(
          `Fonte *${first}* (${SOURCES[first].label}) esta atualmente *${stateText}*.\n` +
          `Use *!vagas fonte ${first} ${stateText === 'ON' ? 'off' : 'on'}* para alternar, ou *!vagas fonte only ${first}* para usar somente ela.`
        )
      );
      return true;
    }

    const validList = tokens.filter((id) => Boolean(SOURCES[id]));
    if (validList.length >= 2 && validList.length === tokens.length) {
      config.enabledSources = Array.from(new Set(validList));
      await saveConfig(config);
      await sendReply(`*Fontes ativas atualizadas:* ${config.enabledSources.join(', ')}`);
      return true;
    }

    await sendReply(
      sanitizeDashes(
        `Uso invalido para *!vagas fonte*.\nFontes validas: ${Object.keys(SOURCES).join(', ')}\n` +
        `Exemplos: *!vagas fonte gupy off*, *!vagas fonte arbeitnow on*, *!vagas fonte padrao*`
      )
    );
    return true;
  }

  if (text.startsWith('!vagas intervalo')) {
    const arg = trimmedRaw.replace(/^!vagas\s+intervalo\b/i, '').trim();
    if (!arg) {
      await sendReply(`Intervalo atual: *${config.intervalMinutes} minutos*. Use *!vagas intervalo 15* para alterar.`);
      return true;
    }
    const mins = parseInt(arg, 10);
    if (Number.isNaN(mins) || mins < 1 || mins > 1440) {
      await sendReply('Informe um intervalo valido em minutos (1 a 1440). Ex: *!vagas intervalo 15*');
      return true;
    }
    config.intervalMinutes = mins;
    const saved = await saveConfig(config);
    scheduleRadarTimer(saved.intervalMinutes);
    await sendReply(`*Intervalo atualizado para ${saved.intervalMinutes} minutos!* Proximo ciclo reagendado.`);
    return true;
  }

  if (text.startsWith('!vagas idade') || text.startsWith('!vagas dias')) {
    const arg = trimmedRaw.replace(/^!vagas\s+(?:idade|dias)\b/i, '').trim();
    if (!arg) {
      await sendReply(`Idade maxima atual: *${config.maxJobAgeDays} dias*. Use *!vagas idade 14* para alterar.`);
      return true;
    }
    const days = parseInt(arg, 10);
    if (Number.isNaN(days) || days < 1 || days > 90) {
      await sendReply('Informe uma idade valida em dias (1 a 90). Ex: *!vagas idade 14*');
      return true;
    }
    config.maxJobAgeDays = days;
    const saved = await saveConfig(config);
    await sendReply(`*Idade maxima atualizada para ${saved.maxJobAgeDays} dias!*`);
    return true;
  }

  if (text.startsWith('!vagas linkcheck') || text.startsWith('!vagas validar')) {
    const arg = trimmedRaw.replace(/^!vagas\s+(?:linkcheck|validar)\b/i, '').trim().toLowerCase();
    if (!arg) {
      await sendReply(
        `Validacao de links ativos esta *${config.enableLinkCheck ? 'ATIVADA' : 'DESATIVADA'}*.\n` +
        `Use *!vagas linkcheck on* ou *!vagas linkcheck off*.`
      );
      return true;
    }
    if (['on', 'ativar', 'sim', 'true'].includes(arg)) {
      config.enableLinkCheck = true;
    } else if (['off', 'desativar', 'nao', 'false'].includes(arg)) {
      config.enableLinkCheck = false;
    } else {
      await sendReply('Use *!vagas linkcheck on* ou *!vagas linkcheck off*.');
      return true;
    }
    await saveConfig(config);
    await sendReply(`Validacao de links ativos *${config.enableLinkCheck ? 'ATIVADA' : 'DESATIVADA'}*.`);
    return true;
  }

  if (text.startsWith('!vagas gringa')) {
    const argStr = trimmedRaw.replace(/^!vagas\s+gringa\b/i, '').trim();
    const lowerArg = argStr.toLowerCase();

    if (['on', 'ativar', 'sim', 'true'].includes(lowerArg)) {
      config.includeRemoteEn = true;
      await saveConfig(config);
      await sendReply('*Vagas gringa (EN) ATIVADAS* nos alertas automaticos!');
      return true;
    }

    if (['off', 'desativar', 'nao', 'false'].includes(lowerArg)) {
      config.includeRemoteEn = false;
      await saveConfig(config);
      await sendReply('*Vagas gringa (EN) DESATIVADAS* nos alertas automaticos.');
      return true;
    }

    if (lowerArg === 'toggle') {
      config.includeRemoteEn = !config.includeRemoteEn;
      await saveConfig(config);
      await sendReply(
        `*Vagas gringa (EN) ${config.includeRemoteEn ? 'ATIVADAS' : 'DESATIVADAS'}* nos alertas automaticos.`
      );
      return true;
    }

    return handleGringaCommand(argStr, sendReply, config);
  }

  if (text.startsWith('!vagas sorocaba')) {
    const count = parseCount(text, 5);
    await sendReply(`Buscando ate *${count}* vagas abertas em *Sorocaba*...`);

    const { jobs } = await runManualSearch(
      config,
      {
        locationFilter: 'sorocaba',
        includeRemoteEn: false,
        levels: ['todos'],
        termoBusca: ''
      },
      Math.min(count * 2, 20)
    );

    const prioritized = preferLocalMatches(jobs, ['sorocaba']).slice(0, count);
    await sendJobsList(sendReply, prioritized, 'Nenhuma vaga recente encontrada em Sorocaba no momento.');
    return true;
  }

  if (text.startsWith('!vagas sp') || text.startsWith('!vagas saopaulo')) {
    const count = parseCount(text, 5);
    await sendReply(`Buscando ate *${count}* vagas abertas em *Sao Paulo e Regiao*...`);

    const { jobs } = await runManualSearch(
      config,
      {
        locationFilter: 'sp',
        includeRemoteEn: false,
        levels: ['todos'],
        termoBusca: ''
      },
      Math.min(count * 2, 20)
    );

    const prioritized = preferLocalMatches(jobs, ['sao paulo', 'são paulo', 'sp', 'campinas', 'sorocaba', 'barueri', 'osasco']).slice(0, count);
    await sendJobsList(sendReply, prioritized, 'Nenhuma vaga recente encontrada em SP no momento.');
    return true;
  }

  if (text.startsWith('!vagas remoto')) {
    const count = parseCount(text, 5);
    await sendReply(`Buscando ate *${count}* vagas *100% Remotas*...`);

    const { jobs } = await runManualSearch(
      config,
      {
        formaTrabalho: 'remoto',
        locationFilter: 'remoto'
      },
      count
    );

    await sendJobsList(sendReply, jobs, 'Nenhuma vaga remota aberta encontrada no momento.');
    return true;
  }

  if (text.startsWith('!vagas buscar')) {
    let termo = trimmedRaw.replace(/^!vagas\s+buscar\b/i, '').trim();
    let count = 5;

    if (!termo) {
      await sendReply('Informe o termo da busca. Ex: *!vagas buscar python 5* ou *!vagas buscar react junior 8*');
      return true;
    }

    const parts = termo.split(/\s+/);
    const lastPart = parts[parts.length - 1];
    if (/^\d{1,2}$/.test(lastPart) && parts.length > 1) {
      count = Math.max(1, Math.min(parseInt(lastPart, 10), 15));
      parts.pop();
      termo = parts.join(' ').trim();
    }

    const lowerTerm = termo.toLowerCase();
    const mentionsExplicitLevel = /\b(estagio|junior|jr|pleno|senior|sr|staff|lead|todos)\b/i.test(lowerTerm);

    await sendReply(`Buscando ate *${count}* vagas para: *${termo}*...`);

    const { jobs } = await runManualSearch(
      config,
      {
        termoBusca: termo,
        levels: mentionsExplicitLevel ? ['todos'] : config.levels,
        locationFilter: 'todos'
      },
      count
    );

    await sendJobsList(sendReply, jobs, `Nenhuma vaga aberta encontrada para "${termo}".`);
    return true;
  }

  if (text.startsWith('!vagas agora')) {
    const count = parseCount(text, 5);
    await sendReply(`Buscando ate *${count}* vagas abertas mais recentes...`);

    const { jobs } = await runManualSearch(
      config,
      {
        locationFilter: 'todos'
      },
      count
    );

    await sendJobsList(sendReply, jobs, 'Nenhuma vaga recente encontrada no momento.');
    return true;
  }

  return false;
}

function scheduleReconnect(delayMs = 5000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp().catch((err) => {
      console.error('[WhatsApp] Falha ao reconectar:', err.message);
      scheduleReconnect(10000);
    });
  }, delayMs);
}

const sentBotMessageIds = new Set();

function rememberBotMessageId(id) {
  if (!id) return;
  sentBotMessageIds.add(id);
  if (sentBotMessageIds.size > 200) {
    sentBotMessageIds.delete(sentBotMessageIds.values().next().value);
  }
}

function unwrapBaileysMessage(message) {
  let current = message;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else if (current.editedMessage?.message?.protocolMessage?.editedMessage) {
      current = current.editedMessage.message.protocolMessage.editedMessage;
    } else if (current.editedMessage?.message) {
      current = current.editedMessage.message;
    } else {
      break;
    }
  }
  return current || null;
}

function extractIncomingCommandText(msg) {
  const unwrapped = unwrapBaileysMessage(msg?.message);
  if (!unwrapped) return '';
  return String(
    unwrapped.conversation ||
      unwrapped.extendedTextMessage?.text ||
      unwrapped.imageMessage?.caption ||
      unwrapped.videoMessage?.caption ||
      ''
  ).trim();
}

function isRecentFromMeAppend(msg, type, nowMs = Date.now()) {
  if (type !== 'append' || msg?.key?.fromMe !== true) return false;
  const rawTs = msg?.messageTimestamp;
  const tsSec =
    typeof rawTs === 'number'
      ? rawTs
      : typeof rawTs === 'object' && rawTs !== null && typeof rawTs.toNumber === 'function'
      ? rawTs.toNumber()
      : Number(rawTs);
  if (!Number.isFinite(tsSec) || tsSec <= 0) return false;
  const ageMs = nowMs - tsSec * 1000;
  return ageMs >= -15000 && ageMs <= 60000;
}

async function connectToWhatsApp() {
  const baileys = await import('@whiskeysockets/baileys');
  const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
  const {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
    fetchLatestBaileysVersion,
    Browsers
  } = baileys;

  const usingPg = Boolean(getPool());
  const auth = usingPg ? await usePostgresAuthState() : await useMultiFileAuthState(AUTH_DIR);
  const { state, saveCreds } = auth;

  let version;
  if (typeof fetchLatestWaWebVersion === 'function') {
    const waRes = await fetchLatestWaWebVersion().catch(() => null);
    if (waRes?.isLatest === true && Array.isArray(waRes?.version) && waRes.version.length === 3) {
      version = waRes.version;
    }
  }
  if (!version || version[2] < 1056633114) {
    version = [2, 3000, 1056633114];
  }
  console.log(`[WhatsApp] Usando versao WA Web: ${version.join('.')}`);

  connectionStatus = 'connecting';

  sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: process.env.WA_LOG_LEVEL || 'error' }),
    browser: Browsers ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '22.04'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    shouldIgnoreJid: (jid) =>
      jid === 'status@broadcast' ||
      jid?.endsWith('@broadcast') ||
      (jid?.endsWith('@newsletter') && loadConfig().listenWhatsAppChannels === false)
  });

  const pairingPhone = (process.env.PAIRING_PHONE || '').replace(/\D/g, '');
  if (pairingPhone && !state.creds.registered) {
    setTimeout(async () => {
      try {
        if (!state.creds.registered && sock) {
          const code = await sock.requestPairingCode(pairingPhone);
          latestPairingCode = code;
          if (process.env.WA_QR_TERMINAL_ENABLED === 'true') {
            console.log('========================================================');
            console.log(`CODIGO DE PAREAMENTO WHATSAPP: ${code}`);
            console.log('No celular: Aparelhos Conectados > Conectar com numero.');
            console.log('========================================================');
          } else {
            console.log('[PairingCode] Codigo de pareamento gerado (use /qr autenticado ou WA_QR_TERMINAL_ENABLED=true).');
          }
        }
      } catch (err) {
        console.error('[PairingCode] Erro ao solicitar codigo:', err.message);
      }
    }, 4000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      latestQr = qr;
      connectionStatus = 'qr';
      console.log('========================================================');
      console.log('VAGUINHAS BOT - ESCANEIE O QR CODE:');
      if (isQrWebEnabled()) {
        console.log('Rota /qr ativa. Acesse /qr e informe o QR_TOKEN configurado.');
      }
      console.log('========================================================');
      if (process.env.WA_QR_TERMINAL_ENABLED === 'true') {
        qrcodeTerminal.generate(qr, { small: true });
      }
    }

    if (connection === 'close') {
      connectionStatus = 'closed';
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      console.log(`[WhatsApp] Conexao encerrada (status ${statusCode}).`);

      if (isLoggedOut) {
        latestQr = null;
        if (usingPg && typeof auth.clearAll === 'function') {
          console.log('[WhatsApp] Sessao deslogada. Limpando credenciais no PostgreSQL e gerando novo QR...');
          await auth.clearAll();
          scheduleReconnect(3000);
        } else {
          console.log('[WhatsApp] Desconectado permanentemente. Apague auth_info e escaneie novamente.');
        }
      } else {
        scheduleReconnect(statusCode === DisconnectReason.restartRequired ? 1500 : 5000);
      }
    } else if (connection === 'open') {
      latestQr = null;
      latestPairingCode = null;
      connectionStatus = 'open';

      console.log('\n========================================================');
      console.log(`BOT VAGUINHAS CONECTADO (${storageMode.toUpperCase()})!`);
      console.log('========================================================');

      if (!hasSeededSessionBacklog) {
        seedInitialBacklogSilently(loadConfig(), loadSeenJobs())
          .then(() => drainOutbox())
          .catch((err) => {
            console.error('[Radar] Erro no aquecimento inicial:', err.message);
          });
      } else {
        void drainOutbox();
      }

      setTimeout(() => {
        syncWhatsAppChannels().catch((err) => {
          console.error('[Canais] Erro no sync inicial:', err.message);
        });
      }, 4000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      const remote = msg?.key?.remoteJid;
      if (remote && remote.endsWith('@newsletter')) {
        // Posts de canais chegam como 'append'/'notify'. Nunca respondemos dentro de canais.
        handleNewsletterMessage(msg);
        continue;
      }

      const rawTextPreview = extractIncomingCommandText(msg);
      const topKeys = msg?.message ? Object.keys(msg.message).join(',') : 'none';
      const chatKindDiag = remote?.endsWith('@g.us') ? 'group' : remote?.endsWith('@lid') ? 'lid' : 'direct';
      if (msg?.key?.fromMe || rawTextPreview.startsWith('!') || msg?.messageStubType) {
        console.log(
          `[WA Event] type=${type} chat=${chatKindDiag} fromMe=${Boolean(msg?.key?.fromMe)} stub=${msg?.messageStubType || '-'} keys=${topKeys} startsBang=${rawTextPreview.startsWith('!')}`
        );
      }

      if (type !== 'notify' && !isRecentFromMeAppend(msg, type)) continue;
      if (!msg.message) continue;
      if (msg?.key?.id && sentBotMessageIds.has(msg.key.id)) continue;

      const from = remote;
      if (!from) continue;

      const rawText = extractIncomingCommandText(msg);

      if (!rawText || rawText.length > 512) continue;
      if (msg.key.fromMe && !rawText.startsWith('!')) continue;

      const command = parseCommand(rawText);
      if (!command) continue;

      const mode = command.scope;
      const chatKind = from.endsWith('@g.us') ? 'group' : 'direct';
      if (!traffic.allow(msg.key, mode)) {
        console.log(`[WA Cmd] Bloqueado por policy (action=${command.action}, scope=${mode}, chat=${chatKind}, fromMe=${Boolean(msg.key?.fromMe)})`);
        continue;
      }

      const isOptOut =
        command.action === 'alerts' &&
        String(command.args || '').trim().toLowerCase() === 'desligar' &&
        !from.endsWith('@g.us');

      const release = isOptOut ? () => {} : traffic.acquire();
      if (!release) {
        console.log(`[WA Cmd] Bloqueado por concorrencia/RSS (action=${command.action}, chat=${chatKind})`);
        continue;
      }

      const throttleKey = from.endsWith('@g.us')
        ? `${from}:${msg.key?.participant || from}`
        : from;
      if (!isOptOut && mode === 'public' && !traffic.throttle(throttleKey)) {
        console.log(`[WA Cmd] Bloqueado por throttle 5s (action=${command.action}, chat=${chatKind})`);
        release();
        continue;
      }

      console.log(`[WA Cmd] Executando action=${command.action} mode=${command.mode || '-'} chat=${chatKind} type=${type}`);

      const sendReply = async (replyText) => {
        if (!sock) return;
        const sent = await sock.sendMessage(from, { text: sanitizeDashes(replyText) });
        rememberBotMessageId(sent?.key?.id);
      };

      try {
        await runCommandTree(command, from, sendReply);
      } catch (cmdErr) {
        console.error('[Comando ERRO]', cmdErr.code || cmdErr.name || cmdErr.message);
        try {
          await sendReply('Erro temporario ao processar seu comando. Tente novamente em instantes.');
        } catch {
          // ignore secondary send failure
        }
      } finally {
        release();
      }
    }
  });
}

function buildHealthPayload() {
  const cfg = loadConfig();
  const seen = loadSeenJobs();
  const portals = getGringaPortals();

  return {
    ok: !lastError,
    service: BRAND.serviceId,
    brand: BRAND.shortName,
    whatsappStatus: connectionStatus,
    transports: transportRegistry.getStatuses(),
    storageMode,
    rssMB: Math.round(process.memoryUsage.rss() / 1048576),
    groupsCount: cfg.targetGroups.length,
    levels: cfg.levels,
    locationFilter: cfg.locationFilter || 'todos',
    techFilter: cfg.techFilter || [],
    keywordFilter: cfg.keywordFilter || [],
    includeRemoteEn: cfg.includeRemoteEn,
    maxJobAgeDays: cfg.maxJobAgeDays,
    enableLinkCheck: cfg.enableLinkCheck,
    intervalMinutes: cfg.intervalMinutes,
    enabledSources: getEnabledSourceList(cfg),
    seenJobsCount: seen.size,
    isChecking,
    lastCheckAt: runtimeStats.lastCheckAt,
    endpoints: {
      health: '/health',
      qr: isQrWebEnabled() ? '/qr' : null,
      gringa: '/api/gringa',
      gringaPortals: '/api/gringa/portals',
      direct: '/api/direct',
      channels: '/api/channels'
    },
    gringa: {
      maxAgeDays: cfg.gringaMaxAgeDays || 10,
      minScore: cfg.gringaMinScore !== undefined ? cfg.gringaMinScore : 55,
      portalsTotal: portals.length,
      portalsAccessible: portals.filter((p) => p.accessible).length
    },
    stats: {
      lastBroadcastCount: runtimeStats.lastBroadcastCount,
      lastClosedFilteredCount: runtimeStats.lastClosedFilteredCount,
      lastStaleFilteredCount: runtimeStats.lastStaleFilteredCount,
      lastRawCount: runtimeStats.lastRawCount,
      lastCheckDurationMs: runtimeStats.lastCheckDurationMs,
      totalBroadcasted: runtimeStats.totalBroadcasted,
      totalClosedFiltered: runtimeStats.totalClosedFiltered,
      totalStaleFiltered: runtimeStats.totalStaleFiltered
    },
    hasError: Boolean(lastError),
    uptimeSec: Math.floor(process.uptime())
  };
}

function applyCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
}

function sendJson(res, statusCode, payload, { cors = false } = {}) {
  if (cors) applyCorsHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function isAuthorizedApiKey(req, secret) {
  if (!secret) return false;
  const authHeader = String(req.headers?.authorization || '');
  if (authHeader.startsWith('Bearer ') && timingSafeStringEqual(authHeader.slice(7).trim(), secret)) {
    return true;
  }
  const apiKeyHeader = String(req.headers?.['x-api-key'] || '').trim();
  if (apiKeyHeader && timingSafeStringEqual(apiKeyHeader, secret)) {
    return true;
  }
  return false;
}

function isAuthorizedQrRequest(req) {
  if (!runtimeToken) return false;
  if (isAuthorizedApiKey(req, runtimeToken)) return true;
  const cookies = parseCookies(req);
  if (cookies.vz_qr_auth && timingSafeStringEqual(cookies.vz_qr_auth, qrSessionToken)) {
    return true;
  }
  return false;
}

function startHttpServer(portOverride) {
  const rawPort = portOverride !== undefined ? portOverride : process.env.PORT;
  const parsedPort = rawPort !== undefined && rawPort !== '' ? Number(rawPort) : 3000;
  const PORT = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 3000;
  const trustProxy = process.env.TRUST_PROXY === 'true';

  httpServer = http.createServer(async (req, res) => {
    let release = null;
    try {
      const reqUrl = new URL(req.url, `http://localhost:${PORT || 3000}`);
      const pathname = reqUrl.pathname;

      if (pathname.startsWith('/api/')) {
        applyCorsHeaders(res);
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { cors: true });
          return;
        }
        const isPublicSanitizedApi =
          pathname === '/api/gringa' ||
          pathname === '/api/gringa/portals' ||
          pathname === '/api/channels';
        const configuredApiKey = (process.env.API_KEY || '').trim();
        if (!isPublicSanitizedApi && configuredApiKey && !isAuthorizedApiKey(req, configuredApiKey)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' }, { cors: true });
          return;
        }
        const clientIp = getClientIp(req, trustProxy);
        const rate = allowApiIp(clientIp);
        if (!rate.allowed) {
          res.setHeader('Retry-After', String(rate.retryAfterSec));
          sendJson(res, 429, { ok: false, error: 'Rate limit exceeded' }, { cors: true });
          return;
        }
      }

      if (pathname === '/api/direct' || pathname === '/api/gringa') {
        if (req.method === 'HEAD') {
          res.writeHead(200);
          res.end();
          return;
        }
        release = apiLimiter();
        if (!release) {
          res.setHeader('Retry-After', '10');
          sendJson(res, 503, { ok: false, error: 'Ocupado, tente novamente em instantes' }, { cors: true });
          return;
        }
      }

      if (pathname === '/api/gringa/portals') {
        const portals = getGringaPortals();
        const curated = portals.filter((p) => !p.isSupplement);
        sendJson(
          res,
          200,
          {
            ok: true,
            generatedAt: new Date().toISOString(),
            curatedCount: curated.length,
            totalPortals: portals.length,
            accessibleCount: portals.filter((p) => p.accessible).length,
            tracks: {
              remote: portals.filter((p) => p.track === 'remote').length,
              visa: portals.filter((p) => p.track === 'visa').length
            },
            portals
          },
          { cors: true }
        );
        return;
      }

      if (pathname === '/api/channels') {
        const fullPayload = buildChannelsPayload();
        const configuredSecret = (process.env.API_KEY || '').trim();
        if (!configuredSecret || !isAuthorizedApiKey(req, configuredSecret)) {
          sendJson(
            res,
            200,
            {
              ok: true,
              listenEnabled: Boolean(fullPayload.listenWhatsAppChannels),
              channelsCount: Array.isArray(fullPayload.whatsappChannels) ? fullPayload.whatsappChannels.length : 0,
              capturedJobsCount: Number(fullPayload.ingestion?.storedCount || 0)
            },
            { cors: true }
          );
          return;
        }
        sendJson(res, 200, fullPayload, { cors: true });
        return;
      }

      if (pathname === '/api/direct') {
        const publicDirectApi = process.env.PUBLIC_DIRECT_EMAIL_API === 'true';
        if (!publicDirectApi) {
          const configuredApiKey = (process.env.API_KEY || '').trim();
          if (!configuredApiKey || !isAuthorizedApiKey(req, configuredApiKey)) {
            sendJson(
              res,
              401,
              {
                ok: false,
                error: 'Endpoint protegido por LGPD. Configure API_KEY e autentique a requisicao (ou defina PUBLIC_DIRECT_EMAIL_API=true).'
              },
              { cors: true }
            );
            return;
          }
        }
        const { params, jobs, stats } = await fetchDirectForApi(reqUrl.searchParams);
        recordFetchStats(stats);
        sendJson(
          res,
          200,
          { ok: true, generatedAt: new Date().toISOString(), params, stats, count: jobs.length, jobs },
          { cors: true }
        );
        return;
      }

      if (pathname === '/api/gringa') {
        const cfg = loadConfig();
        const { params, jobs, stats } = await fetchGringaForApi(reqUrl.searchParams, cfg);

        recordFetchStats(stats);

        const scrubContacts = (val) =>
          String(val || '')
            .replace(/mailto:[^\s"'<>]+/gi, '[contato removido]')
            .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[contato removido]');

        const publicJobs = (jobs || []).map((j) => {
          const rawUrl = String(j.applyUrl || j.url || j.sourceUrl || '').trim();
          const safeUrl = /^mailto:/i.test(rawUrl) ? '' : rawUrl;
          return {
            id: j.id || buildCanonicalId(j),
            title: j.title || '',
            company: j.company || '',
            portal: j.portal || j.source || '',
            portalId: j.portalId || '',
            track: j.track || '',
            level: j.level || '',
            location: j.location || j.locationLabel || '',
            salary: j.salary || '',
            techs: Array.isArray(j.techs) ? j.techs : [],
            score: j.score ?? null,
            publishedAt: j.publishedAt || null,
            visaEligible: Boolean(j.visaEligible),
            geoEligible: Boolean(j.geoEligible),
            url: safeUrl,
            descriptionSnippet: j.descriptionSnippet ? scrubContacts(j.descriptionSnippet).slice(0, 320) : '',
            validation: j.validation ? { status: j.validation.status, checked: true } : undefined
          };
        });

        sendJson(
          res,
          200,
          {
            ok: true,
            generatedAt: new Date().toISOString(),
            params,
            stats,
            count: publicJobs.length,
            jobs: publicJobs
          },
          { cors: true }
        );
        return;
      }

      const apinfoMatch = pathname.match(/^\/vaga\/apinfo\/(\d{3,10})$/);
      if (apinfoMatch) {
        const codvaga = apinfoMatch[1];
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Abrindo vaga ${codvaga} no APInfo...</title>
</head>
<body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;">
  <div style="background:#1e293b;padding:28px;border-radius:14px;text-align:center;max-width:380px;">
    <p style="margin:0 0 16px;font-size:16px;">Abrindo vaga <strong>#${codvaga}</strong> direto no APInfo...</p>
    <form id="apf" action="https://www.apinfo.com/apinfo/inc/list4.cfm" method="post">
      <input type="hidden" name="tcv" value="1">
      <input type="hidden" name="pag" value="1">
      <input type="hidden" name="keyw" value="${codvaga}">
      <input type="hidden" name="onde" value="1">
      <input type="hidden" name="andor" value="1">
      <button type="submit" style="background:#38bdf8;color:#0f172a;border:0;padding:10px 20px;border-radius:8px;font-weight:bold;cursor:pointer;">
        Continuar para a vaga
      </button>
    </form>
  </div>
  <script>document.getElementById('apf').submit();</script>
</body>
</html>`);
        return;
      }

      if (pathname === '/qr/auth' && req.method === 'POST') {
        if (!isQrWebEnabled()) {
          res.writeHead(404);
          res.end();
          return;
        }
        const clientIp = getClientIp(req, trustProxy);
        const qrRate = allowQrAuthIp(clientIp);
        if (!qrRate.allowed) {
          res.setHeader('Retry-After', String(qrRate.retryAfterSec));
          res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Muitas tentativas. Aguarde e tente novamente.\n');
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        const body = await readFormBody(req, 2048);
        const params = new URLSearchParams(body);
        const submitted = String(params.get('token') || '').trim();
        if (!timingSafeStringEqual(submitted, runtimeToken)) {
          res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Token invalido.\n');
          return;
        }
        const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
        const isHttps =
          /^https:\/\//i.test(process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '') ||
          (trustProxy && forwardedProto === 'https');
        const cookieParts = [
          `vz_qr_auth=${encodeURIComponent(qrSessionToken)}`,
          'HttpOnly',
          'SameSite=Strict',
          'Max-Age=900',
          'Path=/qr'
        ];
        if (isHttps) cookieParts.push('Secure');
        res.writeHead(302, {
          'Set-Cookie': cookieParts.join('; '),
          Location: '/qr'
        });
        res.end();
        return;
      }

      if (pathname === '/qr') {
        if (!isQrWebEnabled()) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (!isAuthorizedQrRequest(req)) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Autenticacao QR</title></head>
            <body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;">
              <form method="post" action="/qr/auth" style="background:#1e293b;padding:32px;border-radius:16px;text-align:center;max-width:360px;">
                <h2 style="margin-top:0;">Acesso ao QR Code</h2>
                <input type="password" name="token" placeholder="Informe o QR_TOKEN" required style="width:100%;padding:10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#f8fafc;box-sizing:border-box;margin-bottom:12px;" />
                <button type="submit" style="background:#38bdf8;color:#0f172a;border:0;padding:10px 20px;border-radius:8px;font-weight:bold;cursor:pointer;width:100%;">Entrar</button>
              </form>
            </body></html>
          `);
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (connectionStatus === 'open') {
          const cfg = loadConfig();
          res.end(`
            <!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Vaguinhas Bot</title></head>
            <body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;">
              <div style="background:#1e293b;padding:32px;border-radius:16px;text-align:center;max-width:420px;">
                <h1 style="color:#4ade80;">Bot Conectado!</h1>
                <p>Sessao ativa em modo <strong>${escapeHtml(storageMode)}</strong>.</p>
                <p>Grupos cadastrados: <strong>${cfg.targetGroups.length}</strong></p>
              </div>
            </body></html>
          `);
          return;
        }

        if (latestPairingCode) {
          res.end(`
            <!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Pareamento Vaguinhas</title></head>
            <body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;">
              <div style="background:#1e293b;padding:32px;border-radius:16px;text-align:center;">
                <h2>Codigo de Pareamento</h2>
                <p style="font-size:36px;letter-spacing:4px;font-weight:bold;color:#38bdf8;">${escapeHtml(latestPairingCode)}</p>
                <p>Digite este codigo no WhatsApp: Aparelhos Conectados &gt; Conectar com numero.</p>
              </div>
            </body></html>
          `);
          return;
        }

        if (latestQr) {
          const qrDataUrl = await QRCode.toDataURL(latestQr, { width: 320, margin: 2 });
          res.end(`
            <!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta http-equiv="refresh" content="8"><title>QR Code Vaguinhas</title></head>
            <body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;">
              <div style="background:#1e293b;padding:32px;border-radius:16px;text-align:center;">
                <h2>Escaneie no WhatsApp</h2>
                <img src="${qrDataUrl}" alt="QR Code WhatsApp" style="border-radius:12px;background:#fff;padding:8px;" />
                <p style="color:#94a3b8;font-size:14px;">Atualiza automaticamente. Abra Aparelhos Conectados &gt; Conectar um aparelho.</p>
              </div>
            </body></html>
          `);
          return;
        }

        if (lastError) {
          res.end(`
            <!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta http-equiv="refresh" content="8"><title>Erro de Conexao</title></head>
            <body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;">
              <div style="background:#1e293b;padding:32px;border-radius:16px;text-align:center;max-width:560px;">
                <h2 style="color:#f87171;">Erro ao conectar no banco ou WhatsApp</h2>
                <p style="color:#fca5a5;word-break:break-word;">${escapeHtml(lastError)}</p>
                <p style="color:#94a3b8;font-size:13px;">Corrija a variavel DATABASE_URL no Render e salve. Tentando novamente em 20s...</p>
              </div>
            </body></html>
          `);
          return;
        }

        res.end(`
          <!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Iniciando...</title></head>
          <body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;">
            <div style="background:#1e293b;padding:32px;border-radius:16px;text-align:center;">
              <h2>Aguardando QR Code...</h2>
              <p>Status atual: <strong>${escapeHtml(connectionStatus)}</strong></p>
            </div>
          </body></html>
        `);
        return;
      }

      if (pathname === '/livez') {
        sendJson(res, 200, { ok: true, alive: true, uptimeSec: Math.round(process.uptime()) }, { cors: true });
        return;
      }

      if (pathname === '/readyz') {
        const dbReady = storageMode !== 'postgres' || Boolean(getPool());
        const ready = !lastError && dbReady;
        sendJson(
          res,
          ready ? 200 : 503,
          { ok: ready, ready, storageMode, hasError: Boolean(lastError) },
          { cors: true }
        );
        return;
      }

      if (pathname === '/' || pathname === '/health') {
        const healthPayload = buildHealthPayload();
        const statusCode = lastError ? 503 : 200;
        sendJson(res, statusCode, healthPayload, { cors: true });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' }, { cors: true });
    } catch (httpErr) {
      console.error('[HTTP] Falha na rota:', httpErr.name || httpErr.message);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'Erro interno' }, { cors: true });
      } else {
        res.destroy();
      }
    } finally {
      if (release) release();
    }
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    const addr = httpServer.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
    console.log(`[HTTP Server] Rodando na porta ${actualPort}`);
    if (isQrWebEnabled()) {
      console.log('[QR Web] Rota /qr protegida por token ativa.');
    }
  });

  return httpServer;
}

let bootRetryTimer = null;
let shuttingDown = false;

async function startServicesLoop() {
  try {
    console.log('[Boot] Inicializando armazenamento...');
    const storageInfo = await initStorage();
    storageMode = storageInfo.mode;
    if (storageMode === 'postgres' && getPool()) {
      const migrationsDir = path.join(__dirname, 'migrations');
      const migrationFiles = fs
        .readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort();
      for (const file of migrationFiles) {
        const migrationSql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        await getPool().query(migrationSql);
      }
      if (!outboxTimer) {
        outboxTimer = setInterval(() => void drainOutbox(), 30000);
        if (typeof outboxTimer.unref === 'function') outboxTimer.unref();
      }
    }
    lastError = null;

    try {
      const snapshot = await loadChannelSnapshot();
      if (snapshot.length > 0) {
        console.log(`[Canais] ${hydrateChannelJobs(snapshot)} vagas de canais restauradas do banco.`);
      }
    } catch (snapErr) {
      console.error('[Canais] Falha ao restaurar snapshot:', snapErr.message);
    }

    const cfg = loadConfig();
    scheduleRadarTimer(cfg.intervalMinutes);
    console.log(`[Radar] Ciclo automatico configurado para cada ${cfg.intervalMinutes} minutos.`);

    const enabledTransports = parseEnabledTransports(process.env);

    if (enabledTransports.has('telegram')) {
      const tgToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
      if (!tgToken) {
        console.warn('[Telegram] TRANSPORTS inclui telegram, mas TELEGRAM_BOT_TOKEN nao esta configurado.');
      } else {
        const tgAdmins = getTelegramAdminSet();
        const tgAdapter = createTelegramTransport({
          token: tgToken,
          onCommand: async ({ rawText, from, senderId, isGroup, sendReply }) => {
            const cmd = parseCommand(rawText);
            if (!cmd) return;
            if (cmd.scope === 'admin' && (isGroup || !tgAdmins.has(senderId))) return;
            if (cmd.scope === 'group-admin' && (!isGroup || !tgAdmins.has(senderId))) return;
            // Opt-out de alertas no privado nunca disputa semafaro nem throttle com buscas
            if (cmd.action === 'alerts' && !isGroup && /^desligar\b/i.test(String(cmd.args || '').trim())) {
              await runCommandTree(cmd, from, sendReply);
              return;
            }
            const tgThrottleKey = isGroup ? `${from}:${senderId}` : from;
            if (cmd.scope === 'public' && !traffic.throttle(tgThrottleKey)) return;
            const release = traffic.acquire();
            if (!release) {
              await sendReply('Estou ocupado com outra busca agora. Tente novamente em alguns segundos.');
              return;
            }
            try {
              console.log(`[TG Cmd] Executando action=${cmd.action} mode=${cmd.mode || '-'} group=${Boolean(isGroup)}`);
              await runCommandTree(cmd, from, sendReply);
            } catch (cmdErr) {
              console.error('[Telegram Comando ERRO]', cmdErr.code || cmdErr.name || cmdErr.message);
              try {
                await sendReply('Erro temporario ao processar seu comando. Tente novamente em instantes.');
              } catch {
                // ignore secondary send failure
              }
            } finally {
              release();
            }
          }
        });
        transportRegistry.register(tgAdapter);
        await tgAdapter.start();
      }
    }

    if (enabledTransports.has('whatsapp')) {
      transportRegistry.register({
        name: 'whatsapp',
        isConnected: () => Boolean(sock && connectionStatus === 'open'),
        supportsDestination: (dest) =>
          typeof dest === 'string' &&
          (dest.endsWith('@g.us') || dest.endsWith('@s.whatsapp.net') || dest.endsWith('@lid')),
        sendMessage: async (dest, text) => {
          if (!sock || connectionStatus !== 'open') throw new Error('whatsapp_disconnected');
          return (await sock.sendMessage(dest, { text }))?.key?.id || null;
        },
        stop: async () => {
          if (sock && typeof sock.end === 'function') {
            sock.end(new Error('graceful_shutdown'));
          }
        }
      });
      console.log('[Boot] Conectando ao WhatsApp...');
      await connectToWhatsApp();
    } else {
      connectionStatus = enabledTransports.has('telegram') ? 'telegram_only' : 'api_only';
      console.log(`[Boot] WhatsApp desativado (TRANSPORTS=${[...enabledTransports].join(',')}).`);
    }
  } catch (err) {
    lastError = err.message || String(err);
    connectionStatus = 'error';
    console.log('[Boot ERRO]', lastError);
    if (radarTimer) {
      clearTimeout(radarTimer);
      radarTimer = null;
    }
    if (outboxTimer) {
      clearInterval(outboxTimer);
      outboxTimer = null;
    }
    resetPool();
    if (!shuttingDown) {
      console.log('[Boot] Tentando novamente em 20 segundos...');
      if (bootRetryTimer) clearTimeout(bootRetryTimer);
      bootRetryTimer = setTimeout(startServicesLoop, 20000);
    }
  }
}

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] Sinal ${signal} recebido. Encerrando com seguranca...`);

  if (outboxTimer) clearInterval(outboxTimer);
  if (radarTimer) clearTimeout(radarTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (bootRetryTimer) clearTimeout(bootRetryTimer);
  if (channelSnapshotTimer) {
    clearTimeout(channelSnapshotTimer);
    channelSnapshotTimer = null;
    await saveChannelSnapshot(exportChannelJobs()).catch(() => {});
  }

  const forceExit = setTimeout(() => process.exit(1), 8000);
  if (typeof forceExit.unref === 'function') forceExit.unref();

  await transportRegistry.stopAll();

  try {
    if (sock && typeof sock.end === 'function') {
      sock.end(new Error('graceful_shutdown'));
    }
  } catch {
    // ignora erro ao fechar socket
  }

  if (httpServer) {
    await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  const pool = getPool();
  if (pool) {
    await pool.end().catch(() => {});
  }
  resetPool();
  clearTimeout(forceExit);
  process.exit(0);
}

function setupProcessHandlers() {
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
}

async function bootstrap() {
  setupProcessHandlers();
  console.log('[Boot] Iniciando servidor HTTP...');
  startHttpServer();
  await startServicesLoop();
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.log('[Fatal] Falha inesperada:', err);
  });
}

module.exports = {
  parseCount,
  parseListArgs,
  normalizeGringaTrack,
  parseGringaApiParams,
  fetchGringaForApi,
  parseGringaCommandArgs,
  preferLocalMatches,
  runCommandTree,
  drainOutbox,
  handleCommand,
  handleGringaCommand,
  handleEmailCommand,
  handleChannelsCommand,
  handleNewsletterMessage,
  syncWhatsAppChannels,
  extractMessageText,
  extractIncomingCommandText,
  isRecentFromMeAppend,
  fetchDirectForApi,
  buildChannelsPayload,
  parseEmailCommandArgs,
  setSocketForTests: (fake, status = 'open') => {
    sock = fake;
    connectionStatus = status;
  },
  buildStatusMessage,
  buildHelpMessage,
  buildGringaHelpMessage,
  buildSourcesMessage,
  buildHealthPayload,
  scheduleRadarTimer,
  checkAndBroadcastJobs,
  startHttpServer,
  startServicesLoop,
  getRuntimeStats
};
