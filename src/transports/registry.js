'use strict';

function parseEnabledTransports(env = process.env) {
  const raw = String(env.TRANSPORTS || '').trim();
  if (raw) {
    const list = raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => ['telegram', 'whatsapp', 'api'].includes(s));
    if (list.length > 0) return new Set(list);
  }
  const skipWa = env.SKIP_WHATSAPP === '1' || env.SKIP_WHATSAPP === 'true';
  if (skipWa) return new Set(['api']);
  return new Set(['whatsapp']);
}

function createTransportRegistry() {
  const adapters = new Map();

  function register(adapter) {
    if (!adapter || !adapter.name) {
      throw new Error('TransportAdapter invalido');
    }
    adapters.set(adapter.name, adapter);
    return adapter;
  }

  function get(name) {
    return adapters.get(name) || null;
  }

  function list() {
    return Array.from(adapters.values());
  }

  function resolve(destinationId) {
    for (const adapter of adapters.values()) {
      if (typeof adapter.supportsDestination === 'function' && adapter.supportsDestination(destinationId)) {
        return adapter;
      }
    }
    return null;
  }

  function isAnyConnected() {
    for (const adapter of adapters.values()) {
      if (typeof adapter.isConnected === 'function' && adapter.isConnected()) {
        return true;
      }
    }
    return false;
  }

  function getStatuses() {
    const out = {};
    for (const [name, adapter] of adapters.entries()) {
      out[name] = adapter.isConnected() ? 'open' : 'closed';
    }
    return out;
  }

  async function sendMessage(destinationId, text) {
    const adapter = resolve(destinationId);
    if (!adapter || !adapter.isConnected()) {
      throw new Error(`transport_unavailable:${destinationId}`);
    }
    return adapter.sendMessage(destinationId, text);
  }

  async function stopAll() {
    for (const adapter of adapters.values()) {
      try {
        await adapter.stop();
      } catch {
        // best effort
      }
    }
  }

  return {
    register,
    get,
    list,
    resolve,
    isAnyConnected,
    getStatuses,
    sendMessage,
    stopAll
  };
}

module.exports = {
  parseEnabledTransports,
  createTransportRegistry
};
