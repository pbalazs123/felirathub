// The HTTP server: Stremio addon routes (manifest, subtitles), subtitle file delivery, the
// configure page, the dashboard and /health. Optional settings are the first path segment:
// /<settings>/manifest.json, /<settings>/subtitles/..., /<settings>/configure.

const http = require('node:http');
const querystring = require('node:querystring');
const settings = require('../settings');
const manifest = require('../manifest');
const stats = require('../stats');
const auth = require('./auth');
const visitor = require('./visitor');
const delivery = require('../delivery');
const { clientOf } = require('../client');
const superSubtitles = require('../sources/supersubtitles');
const userConfig = require('../userConfig');
const { findSubtitles } = require('../subtitles');
const { whatsNew } = require('../whatsNew');
const uploads = require('../uploads');
const cinemeta = require('../cinemeta');
const { dashboardData } = require('../dashboardData');
const health = require('../health');
const { logoSvg, logoPng } = require('./logo');
const { configurePage } = require('./configurePage');
const { loginPage, dashboardPage } = require('./dashboardPage');
const { version } = require('../../package.json');

const PRIVACY_NOTICE =
  `to protect this service from abuse and overload, it keeps a request log for at most ${settings.historyDays} days: what ` +
  'was requested, by which app (e.g. Stremio), the country, and only the first part of the IP address (e.g. 203.•••.•.•), which does not identify ' +
  'you. Full IP addresses are never stored and nothing is shared. The hosting provider may keep its own access logs.';

// ("no-store, private": BeamUp replaces weaker values such as "no-cache" with 4 hours.)
function neverCache(res) {
  res.setHeader('Cache-Control', 'no-store, private, max-age=0');
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.statusCode = status;
  res.setHeader('Content-Type', type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (status >= 400) neverCache(res); // a CDN would keep the error for hours
  if (type.startsWith('text/html')) {
    // Pages must be checked for a new version on every visit; otherwise BeamUp/Cloudflare and
    // browsers keep an old copy for hours after an update.
    neverCache(res);
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

// Dashboard responses must never be cached by a proxy or CDN (e.g. Cloudflare on BeamUp).
function noStore(res) {
  neverCache(res);
  res.setHeader('X-Robots-Tag', 'noindex');
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function isHttps(req) {
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || Boolean(req.socket.encrypted);
}

// Host headers are client input that ends up in pages and links (and in CDN caches), so only
// plain host names are accepted.
const VALID_HOST = /^[a-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-f:.]+\](:\d{1,5})?$/i;

const forwardedHost = (req) => String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();

function publicBaseUrl(req) {
  if (settings.publicUrl) return settings.publicUrl + settings.basePath;
  const candidate = forwardedHost(req) || String(req.headers.host || '').trim();
  const host = VALID_HOST.test(candidate) ? candidate : `127.0.0.1:${settings.port}`;
  return `${isHttps(req) ? 'https' : 'http'}://${host}${settings.basePath}`;
}

async function readJsonBody(req, limit = 4096) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('Body too large');
  }
  return JSON.parse(body || '{}');
}

// A request body as it is (an uploaded file), giving up as soon as it is larger than the limit.
async function readBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new Error('Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}


const MANIFEST = /^(?:\/([^/]+))?\/manifest\.json$/;
const SUBTITLES = /^(?:\/([^/]+))?\/subtitles\/([^/]+)\/([^/]+?)(?:\/([^/]+))?\.json$/;
const CONFIGURE = /^(?:\/([^/]+))?\/configure\/?$/;
const SUBFILE = /^\/subfile\/([A-Za-z0-9_-]+)\.srt$/;
const UPLOADED = /^\/uploaded\/(\d{1,12})\.([a-z0-9]{2,5})$/;

// One visitor can't use up the requests everybody shares (see CLIENT_LIMIT_PER_MINUTE).
function tooManyRequests(req, res) {
  if (visitor.allow(visitor.visitorAddress(req))) return false;
  res.track = null; // and can't fill the history either
  res.setHeader('Retry-After', '10');
  send(res, 429, { error: 'Too many requests' });
  return true;
}

async function route(req, res, path) {
  const baseUrl = publicBaseUrl(req);
  // A made-up X-Forwarded-Host must not end up in answers a cache then gives to others.
  if (!settings.publicUrl && forwardedHost(req) && forwardedHost(req) !== req.headers.host) neverCache(res);

  if (isDashboard(path) && req.method !== 'GET' && req.method !== 'HEAD' && !visitor.isFromOwnPage(req)) {
    res.track = null;
    return send(res, 403, { error: 'Only the dashboard page can do this' });
  }

  let match = path === '/' ? [] : path.match(CONFIGURE);
  if (match) {
    res.track = { kind: 'configure' };
    const initial = userConfig.fromSegment(match[1]);
    return send(res, 200, configurePage({
      baseUrl,
      initial,
      defaults: userConfig.defaults(),
      privacyNotice: stats.ENABLED ? PRIVACY_NOTICE : ''
    }), 'text/html; charset=utf-8');
  }

  if ((match = path.match(MANIFEST))) {
    res.track = { kind: 'manifest' };
    return send(res, 200, { ...manifest, logo: `${baseUrl}/logo.png` }); // shown in the apps' addon list
  }

  if ((match = path.match(SUBTITLES))) {
    const [, segment, rawType, rawId, rawExtra] = match;
    const type = decode(rawType);
    const id = decode(rawId);
    if (!manifest.types.includes(type) || !id) return false;
    if (tooManyRequests(req, res)) return true;
    // `extra` is parsed from the raw segment, so an encoded "&" inside a file name stays intact.
    const extra = rawExtra ? querystring.parse(rawExtra) : {};
    const config = userConfig.fromSegment(segment);
    res.track = { kind: 'subtitles', detail: [type, id].join(' · ') };
    const { subtitles, title, video, served, incomplete } = await findSubtitles({ type, id, extra, config });
    if (title) res.track.detail = [title, extra.filename].filter(Boolean).join(' · ');
    res.track.results = subtitles.length;
    res.track.files = served;
    if (video) res.track.meta = { ...video, filename: extra.filename || null };
    if (incomplete) neverCache(res); // a source failed: the next request should try again
    return send(res, 200, {
      subtitles: subtitles.map((s) => (s.url.startsWith('/') ? { ...s, url: baseUrl + s.url } : s))
    });
  }

  if ((match = path.match(SUBFILE))) {
    if (tooManyRequests(req, res)) return true;
    res.track = { kind: 'subtitle file' };
    try {
      const link = delivery.readLink(match[1]);
      res.track.detail = new URL(link.url).searchParams.get('fnev') || '';
      res.track.files = [[res.track.detail || link.url, superSubtitles.name, null, `supersubtitles:${new URL(link.url).searchParams.get('felirat')}`]];
      const file = await delivery.getFile(link);
      return send(res, 200, file, 'application/x-subrip; charset=utf-8');
    } catch (error) {
      console.error('[subfile]', error.message);
      return send(res, error.status || 502, { error: 'Could not get the subtitle' });
    }
  }

  // A subtitle uploaded on the dashboard.
  if ((match = path.match(UPLOADED))) {
    const file = uploads.read(match[1], match[2]);
    if (!file) return false;
    res.track = { kind: 'subtitle file', detail: file.filename, files: [[file.filename, uploads.name, null, `uploaded:${file.id}`]] };
    return send(res, 200, file.content, file.type);
  }

  // /favicon.ico is asked for by browsers on non-page addresses (e.g. the manifest) and by crawlers;
  // browsers accept a PNG there.
  if (path === '/logo.svg' || path === '/logo.png' || path === '/favicon.ico') {
    res.track = null;
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return path === '/logo.svg' ? send(res, 200, logoSvg, 'image/svg+xml') : send(res, 200, logoPng, 'image/png');
  }

  if (path === '/api/whats-new') {
    res.track = null;
    neverCache(res);
    return send(res, 200, await whatsNew());
  }

  if (path === '/dashboard' || path === '/dashboard/') {
    res.track = null;
    noStore(res);
    const html = auth.isSignedIn(req) ? dashboardPage({ baseUrl }) : loginPage({ enabled: auth.enabled, baseUrl });
    return send(res, 200, html, 'text/html; charset=utf-8');
  }

  if (path === '/dashboard/login' && req.method === 'POST') {
    res.track = null;
    noStore(res);
    let password = '';
    try {
      password = String((await readJsonBody(req)).password || '');
    } catch {
      return send(res, 400, { error: 'Bad request' });
    }
    const result = await auth.signIn(password, visitor.visitorAddress(req), isHttps(req));
    if (result.cookie) res.setHeader('Set-Cookie', result.cookie);
    return send(res, result.status, { ok: result.status === 200 });
  }

  if (path === '/dashboard/logout' && req.method === 'POST') {
    res.track = null;
    noStore(res);
    res.setHeader('Set-Cookie', auth.signOutCookie(isHttps(req)));
    return send(res, 200, { ok: true });
  }

  if (path === '/dashboard/api/history') {
    res.track = null;
    noStore(res);
    if (!auth.isSignedIn(req)) return send(res, 401, { error: 'Sign in first' });
    const query = querystring.parse((req.url || '').split('?')[1] || '');
    return send(res, 200, stats.history({ page: query.page, search: query.search, kind: query.kind }));
  }

  if (path === '/dashboard/api/history/delete' && req.method === 'POST') {
    res.track = null;
    noStore(res);
    if (!auth.isSignedIn(req)) return send(res, 401, { error: 'Sign in first' });
    let body;
    try {
      body = await readJsonBody(req, 64 * 1024);
    } catch {
      return send(res, 400, { error: 'Bad request' });
    }
    return send(res, 200, { deleted: stats.deleteHistory(body.all ? null : body.ids || []) });
  }

  if (path === '/dashboard/api') {
    res.track = null;
    noStore(res);
    if (!auth.isSignedIn(req)) return send(res, 401, { error: 'Sign in first' });
    return send(res, 200, dashboardData());
  }

  // Uploaded subtitles: the list, adding one (the file is the request body, its details are in the
  // query), deleting, and looking up a title's name for the upload form.
  if (path.startsWith('/dashboard/api/uploads') || path === '/dashboard/api/title') {
    res.track = null;
    noStore(res);
    if (!auth.isSignedIn(req)) return send(res, 401, { error: 'Sign in first' });
    const query = querystring.parse((req.url || '').split('?')[1] || '');

    if (path === '/dashboard/api/title') {
      const type = query.type === 'series' ? 'series' : 'movie';
      const imdbId = String(query.imdbId || '');
      if (!/^tt\d{5,10}$/.test(imdbId)) return send(res, 400, { error: 'The IMDb ID must look like tt0133093' });
      const meta = await cinemeta.getMeta(type, imdbId).catch(() => null);
      return send(res, 200, { imdbId, type, name: meta?.name || null, year: Number.parseInt(meta?.year, 10) || null });
    }

    if (path === '/dashboard/api/uploads' && req.method === 'GET') {
      return send(res, 200, { enabled: uploads.enabled, maxBytes: settings.subtitleMaxBytes, uploads: uploads.list() });
    }

    if (path === '/dashboard/api/uploads' && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req, settings.subtitleMaxBytes);
      } catch {
        return send(res, 413, { error: `The file is larger than ${Math.round(settings.subtitleMaxBytes / 1024)} KB` });
      }
      try {
        const meta = await cinemeta.getMeta(query.type === 'series' ? 'series' : 'movie', String(query.imdbId || '')).catch(() => null);
        const upload = uploads.add({ ...query, forced: query.forced === '1', title: meta?.name, year: Number.parseInt(meta?.year, 10) || null }, body);
        return send(res, 200, { upload });
      } catch (error) {
        return send(res, 400, { error: error.message });
      }
    }

    if (path === '/dashboard/api/uploads/delete' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req, 64 * 1024);
      } catch {
        return send(res, 400, { error: 'Bad request' });
      }
      return send(res, 200, { deleted: uploads.remove(body.all ? null : body.ids || []) });
    }
    return false;
  }

  return false;
}

const isDashboard = (path) => path === '/dashboard' || path.startsWith('/dashboard/');

function handler(req, res) {
  const startedAt = Date.now();
  const fullPath = (req.url || '/').split('?')[0];

  // Also outside APP_BASE_PATH, so the container's health check works however that is written.
  if (fullPath === '/health' || fullPath === `${settings.basePath}/health`) return send(res, 200, { status: 'ok', version });

  const path = settings.basePath && fullPath.startsWith(settings.basePath) ? fullPath.slice(settings.basePath.length) || '/' : fullPath;
  // Required by the Stremio addon protocol; the dashboard is only for its own page.
  if (!isDashboard(path)) res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
    res.statusCode = 204;
    return res.end();
  }

  if (settings.basePath && fullPath !== settings.basePath && !fullPath.startsWith(`${settings.basePath}/`)) {
    return send(res, 404, { error: 'Not found' });
  }

  res.on('finish', () => {
    if (!res.track) return;
    stats.recordRequest({ time: startedAt, ip: visitor.visitorAddress(req), headers: req.headers, url: req.url, client: clientOf(req.headers), ...res.track, status: res.statusCode, ms: Date.now() - startedAt });
  });
  res.track = { kind: 'not found', detail: path };

  route(req, res, path)
    .then((handled) => {
      if (handled === false) send(res, 404, { error: 'Not found' });
    })
    .catch((error) => {
      console.error('[server]', error);
      if (!res.headersSent) send(res, 500, { error: 'Internal server error' });
    });
}

function start() {
  health.start();
  const server = http.createServer(handler);
  server.listen(settings.port);
  return server;
}

module.exports = { start };
