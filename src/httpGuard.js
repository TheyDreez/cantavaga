'use strict';

const crypto = require('node:crypto');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getClientIp(req, trustProxy = false) {
  if (trustProxy) {
    const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket?.remoteAddress || 'unknown';
}

function createIpRateLimiter({ windowMs = 60000, maxRequests = 20, maxEntries = 2000 } = {}) {
  const buckets = new Map();

  return function allowIp(ip, now = Date.now()) {
    const key = String(ip || 'unknown');
    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
    }
    entry.count += 1;
    buckets.delete(key);
    buckets.set(key, entry);

    if (buckets.size > maxEntries) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }

    const remaining = Math.max(0, maxRequests - entry.count);
    return {
      allowed: entry.count <= maxRequests,
      remaining,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
    };
  };
}

function createConcurrencyLimiter(maxConcurrent = 2) {
  const cap = Math.max(1, Number(maxConcurrent) || 2);
  let active = 0;

  return function acquire() {
    if (active >= cap) return null;
    active += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        active -= 1;
      }
    };
  };
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers?.cookie || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function readFormBody(req, maxBytes = 2048) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

module.exports = {
  escapeHtml,
  timingSafeStringEqual,
  getClientIp,
  createIpRateLimiter,
  createConcurrencyLimiter,
  parseCookies,
  readFormBody
};
