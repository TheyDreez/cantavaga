'use strict';

const { test } = require('node:test');
const a = require('node:assert/strict');
const { classify, createTrafficGuard } = require('../src/trafficGuard');

const owner = '123@s.whatsapp.net';
const group = '456@g.us';
const guest = '789@lid';

const g = createTrafficGuard({ WA_ADMIN_JIDS: owner, WA_APPROVED_GROUP_JIDS: group }, () => 1);
const key = (remoteJid, participant, fromMe = false) => ({ id: 'message', remoteJid, participant, fromMe });

test('global admin restricted to private operator', () => {
  for (const cmd of ['!vagas fonte gupy off', '!vagas gringa toggle', '!canais add']) {
    a.equal(classify(cmd), 'admin');
    a.equal(g.allow(key(guest), classify(cmd)), false);
    a.equal(g.allow(key(group, owner), classify(cmd)), false);
    a.equal(g.allow(key(owner), classify(cmd)), true);
  }
});

test('public and group scoped commands with explicit allowlist', () => {
  a.equal(classify('!gringa visto'), 'public');
  a.equal(g.allow(key(group, guest), classify('!vagas buscar python')), true);
  a.equal(g.allow(key(group, guest), classify('!vagas aqui')), false);
  a.equal(g.allow(key(group, owner), classify('!vagas aqui')), true);
  a.equal(g.allow(key('456@newsletter'), 'public'), false);
  a.equal(g.allow(key('777@g.us', owner), classify('!vagas parar')), false);
});

test('dynamic targetGroups fallback when WA_APPROVED_GROUP_JIDS is unset', () => {
  const activeGroups = ['111@g.us'];
  const dyn = createTrafficGuard({}, () => 1, { getApprovedGroups: () => activeGroups });
  a.equal(dyn.isApprovedGroup('111@g.us'), true);
  a.equal(dyn.isApprovedGroup('222@g.us'), false);
  a.equal(dyn.allow(key('111@g.us', guest), 'public'), true);
  a.equal(dyn.allow(key('222@g.us', guest), 'public'), false);
  // Operator (fromMe) can activate a brand-new group via !vagas aqui without env var lockout
  a.equal(dyn.allow(key('222@g.us', owner, true), classify('!vagas aqui')), true);
  a.equal(dyn.allow(key('222@g.us', guest, false), classify('!vagas aqui')), false);
});

test('cap and throttling', () => {
  const one = g.acquire();
  const two = g.acquire();
  a.equal(g.acquire(), null);
  one();
  one();
  const three = g.acquire();
  a.equal(typeof three, 'function');
  a.equal(g.acquire(), null);
  two();
  three();
  a.equal(g.throttle(guest), true);
  a.equal(g.throttle(guest), false);
});
