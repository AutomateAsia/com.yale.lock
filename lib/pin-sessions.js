'use strict';

const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

const GRANT_MS = 5 * 60 * 1000;
const GRANT_PREFIX = 'householdPinGrant-';
const signingKey = randomBytes(32);
const claimed = new Map();

function sign(scope, expiry, nonce) {
  return createHmac('sha256', signingKey).update(`${scope}.${expiry}.${nonce}`).digest('hex');
}

function settingsKey(expiry, proof) {
  const digest = createHash('sha256').update(proof).digest('hex');
  return `${GRANT_PREFIX}${expiry}-${digest}`;
}

function issueGrant(settings, scope) {
  const now = Date.now();
  for (const [key, expiresAt] of claimed) {
    if (now >= expiresAt) claimed.delete(key);
  }
  // An interrupted settings view can leave an approval marker before its first request.
  for (const key of settings.getKeys()) {
    if (!key.startsWith(GRANT_PREFIX)) continue;
    const expiry = Number(key.slice(GRANT_PREFIX.length).split('-')[0]);
    if (expiry <= now) settings.unset(key);
  }
  const expiry = now + GRANT_MS;
  const nonce = randomBytes(32).toString('hex');
  const proof = `${expiry}.${nonce}.${sign(scope, expiry, nonce)}`;
  return { proof, settingKey: settingsKey(expiry, proof), grant: true };
}

function claimGrant(settings, proof, scope) {
  if (typeof proof !== 'string' || !/^\d{13}\.[0-9a-f]{64}\.[0-9a-f]{64}$/.test(proof)) return false;
  const [expiry, nonce, signature] = proof.split('.');
  const expiresAt = Number(expiry);
  const remaining = expiresAt - Date.now();
  if (remaining <= 0 || remaining > GRANT_MS) return false;
  if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(scope, expiry, nonce), 'hex'))) return false;

  const key = settingsKey(expiry, proof);
  if (claimed.has(key)) return scope === 'read';
  // Only Homey's app-settings write permission can approve a request. Keep active grants in memory.
  if (settings.get(key) !== true) return false;
  settings.unset(key);
  claimed.set(key, expiresAt);
  return true;
}

module.exports = { issueGrant, claimGrant };
