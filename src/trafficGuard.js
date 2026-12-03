'use strict';

const { parseCommand } = require('./commandTree');

const classify = (raw) => parseCommand(raw)?.scope || null;

function normalizeDirectJid(jid) {
  const s = String(jid || '').trim();
  const m = s.match(/^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid)$/);
  return m ? `${m[1]}@${m[2]}` : s;
}

function createTrafficGuard(env = process.env, now = Date.now, options = {}) {
  const list = (name, normalize = false) =>
    new Set(
      String(env[name] || '')
        .split(',')
        .map((s) => (normalize ? normalizeDirectJid(s) : s.trim()))
        .filter(Boolean)
    );
  const admins = list('WA_ADMIN_JIDS', true);
  const explicitGroups = list('WA_APPROVED_GROUP_JIDS');
  const hasExplicitGroups = explicitGroups.size > 0;
  const getDynamicGroups =
    typeof options.getApprovedGroups === 'function' ? options.getApprovedGroups : () => [];
  const maxActive = Math.max(1, Number(env.WA_MAX_CONCURRENT_JOBS) || 2);
  const maxRssBytes = Math.max(256, Number(env.WA_MAX_RSS_MB) || 430) * 1024 * 1024;

  const last = new Map();
  let active = 0;
  let lastRssWarnAt = 0;

  function isApprovedGroup(jid) {
    if (!jid || !jid.endsWith('@g.us')) return false;
    if (hasExplicitGroups) return explicitGroups.has(jid);
    const dynamic = getDynamicGroups();
    if (dynamic instanceof Set) return dynamic.has(jid);
    return Array.isArray(dynamic) && dynamic.includes(jid);
  }

  function isOperator(key, directJid) {
    if (key?.fromMe === true) return true;
    const normDirect = directJid ? normalizeDirectJid(directJid) : '';
    if (normDirect && admins.has(normDirect)) return true;
    const normPart = key?.participant ? normalizeDirectJid(key.participant) : '';
    if (normPart && admins.has(normPart)) return true;
    return false;
  }

  function allow(key, mode) {
    const rawJid = key?.remoteJid || '';
    const group = rawJid.endsWith('@g.us');
    const normJid = group ? rawJid : normalizeDirectJid(rawJid);
    const direct = /^(\d+)@(s\.whatsapp\.net|lid)$/.test(normJid);
    if (!mode || !key?.id || (!group && !direct)) return false;

    if (mode === 'admin') {
      return direct && isOperator(key, normJid);
    }

    if (mode === 'group-admin') {
      if (!group || !isOperator(key, null)) return false;
      return hasExplicitGroups ? explicitGroups.has(rawJid) : true;
    }

    if (group && !isApprovedGroup(rawJid)) {
      return isOperator(key, null);
    }
    return true;
  }

  function acquire() {
    const rss = process.memoryUsage.rss();
    if (rss >= maxRssBytes) {
      const t = now();
      if (t - lastRssWarnAt > 60000) {
        lastRssWarnAt = t;
        console.warn(
          `[TrafficGuard] Rejeitando tarefa por teto de RSS: ${Math.round(rss / 1048576)}MB >= ${Math.round(maxRssBytes / 1048576)}MB`
        );
      }
      return null;
    }
    if (active >= maxActive) return null;
    active += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        active -= 1;
      }
    };
  }

  function throttle(jid) {
    const t = now();
    if (last.has(jid) && t - last.get(jid) < 5000) return false;
    last.delete(jid);
    last.set(jid, t);
    if (last.size > 1024) last.delete(last.keys().next().value);
    return true;
  }

  return { allow, acquire, throttle, isApprovedGroup };
}

module.exports = { classify, createTrafficGuard };
