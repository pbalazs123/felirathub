// Dashboard sign-in: one admin password (DASHBOARD_PASSWORD), a signed session cookie, and a limit
// on failed attempts per visitor. When many attempts fail overall, sign-in only gets slower: if it
// were blocked for everyone, anybody could lock the owner out. Without DASHBOARD_PASSWORD admin sign-in is disabled.

const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const settings = require('../settings');
const { visitorKey } = require('./visitor');

const COOKIE = 'ss_session';
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 5; // per visitor
const SLOW_AFTER_FAILURES = 20; // overall, because visitors' addresses can be forged
const SLOW_MS = 2000; // how long an attempt then takes
const MAX_SLOW_ATTEMPTS = 5; // and how many may wait at the same time
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const secret = crypto.randomBytes(32); // sessions end when the server restarts
const failures = new Map(); // visitor -> recent failure times (memory only, 15 minutes)
let allFailures = []; // recent failure times from everyone
let slowAttempts = 0;

const enabled = Boolean(settings.dashboardPassword);

function sign(value) {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function sameText(a, b) {
  const hash = (text) => crypto.createHash('sha256').update(String(text)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return '';
}

function isSignedIn(req) {
  if (!enabled) return false;
  const [expires, signature] = readCookie(req, COOKIE).split('.');
  if (!expires || !signature || Number(expires) < Date.now()) return false;
  return sameText(signature, sign(expires));
}

function cookie(value, maxAgeSeconds, secure) {
  return [
    `${COOKIE}=${value}`,
    `Path=${settings.basePath || '/'}`,
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
    secure ? 'Secure' : ''
  ].filter(Boolean).join('; ');
}

const recent = (times = []) => times.filter((time) => Date.now() - time < FAILURE_WINDOW_MS);
const isBlocked = (client) => recent(failures.get(client)).length >= MAX_FAILURES;

// Returns { status, cookie? } for a sign-in attempt.
async function signIn(password, address, secure) {
  if (!enabled) return { status: 403 };
  const client = visitorKey(address);
  if (isBlocked(client)) return { status: 429 };
  allFailures = recent(allFailures);
  if (allFailures.length >= SLOW_AFTER_FAILURES) {
    if (slowAttempts >= MAX_SLOW_ATTEMPTS) return { status: 429 };
    slowAttempts += 1;
    await delay(SLOW_MS);
    slowAttempts -= 1;
    if (isBlocked(client)) return { status: 429 };
  }
  if (!sameText(password, settings.dashboardPassword)) {
    failures.set(client, [...recent(failures.get(client)), Date.now()]);
    allFailures.push(Date.now());
    return { status: 401 };
  }
  failures.delete(client);
  const expires = String(Date.now() + SESSION_MS);
  return { status: 200, cookie: cookie(`${expires}.${sign(expires)}`, SESSION_MS / 1000, secure) };
}

function signOutCookie(secure) {
  return cookie('', 0, secure);
}

setInterval(() => {
  for (const [client, times] of failures) {
    if (!recent(times).length) failures.delete(client);
  }
}, FAILURE_WINDOW_MS).unref();

module.exports = { enabled, isSignedIn, signIn, signOutCookie };
