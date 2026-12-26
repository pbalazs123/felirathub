// SuperSubtitles (feliratok.eu). Movies: the site's search result pages, checked against the title
// and year. Series: the show is looked up by name, then the site's JSON listing of the season gives
// episode subtitles and season packs (ZIP/RAR) together, with every release each subtitle fits; the
// search result pages are only a fallback.

const cheerio = require('cheerio');
const net = require('../net');
const settings = require('../settings');
const { createCache } = require('../cache');
const { normalizeTitle } = require('../text');

const SITE = 'https://feliratok.eu';
const LANGUAGES = { Magyar: 'hun', Angol: 'eng' };
const HOUR = 60 * 60 * 1000;

const searches = createCache('supersubtitles-searches', { label: 'SuperSubtitles searches', maxEntries: 5000, persist: true });

// The season listing can still contain deleted subtitles, whose download is a short "Felirat nem
// talalhato!" (not found) page. After such a download the subtitle is left out for a day. Kept by
// download address, not ID: a made-up link with a real ID must not hide the real subtitle.
const MISSING_MS = 24 * HOUR;
const missing = new Map(); // download URL -> until
const isMissing = (url) => (missing.get(url) ?? 0) > Date.now();

function isNotFoundPage(buffer) {
  return buffer.length < 4096 && /felirat nem tal[aá]lhat/i.test(buffer.toString('utf8'));
}

function markMissing(url) {
  missing.set(url, Date.now() + MISSING_MS);
  if (missing.size > 10000) missing.delete(missing.keys().next().value);
}

function pageUrl(params) {
  const url = new URL('/index.php', SITE);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  return url.toString();
}

// The download address of a subtitle, always written the same way.
const downloadUrl = (file, id) => pageUrl({ action: 'letolt', fnev: file, felirat: id });

// A subtitle download link as such an address, or null for anything else: the links players send
// back can be changed by anyone, and must not reach other pages of the site.
function readDownloadUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.origin !== SITE || url.username || url.password || !['/', '/index.php'].includes(url.pathname)) return null;
  const only = (name) => (url.searchParams.getAll(name).length === 1 ? url.searchParams.get(name) : null);
  const id = only('felirat');
  if (only('action') !== 'letolt' || !/^\d{1,12}$/.test(id ?? '')) return null;
  return downloadUrl(only('fnev') ?? '', id);
}

// One subtitle per result row. "original" is the original title with year and release info,
// e.g. "The Report (2019) (HMAX.WEBRip)"; "hungarian" is the Hungarian title, which says
// "(szinkronoshoz)" for forced subtitles meant for the Hungarian dub.
function readResults(html, { seasonPack = false } = {}) {
  const $ = cheerio.load(html);
  const results = [];

  $('tr#vilagit').each((_, element) => {
    const row = $(element);
    const lang = LANGUAGES[row.find('td.lang').first().text().trim()];
    const link = row.find('a[href*="action=letolt"]').first().attr('href');
    if (!lang || !link) return;

    const download = new URL(link, SITE);
    const file = download.searchParams.get('fnev') || '';
    const id = download.searchParams.get('felirat');
    if (!/^\d+$/.test(id ?? '')) return;

    const hungarian = row.find('.magyar').first().text().trim();
    const original = row.find('.eredeti').first().text().trim();
    const titleAndYear = original.match(/^(.*?)\s*\((\d{4})\)/);
    const forced = /szinkronoshoz/i.test(hungarian) || /\bforced\b/i.test(`${original} ${file}`);

    results.push({
      source: 'supersubtitles',
      sourceId: id,
      lang,
      release: file || original || hungarian,
      url: downloadUrl(file, id),
      needsProxy: true,
      forced,
      seasonPack: seasonPack || /\.(zip|rar)$/i.test(file),
      title: normalizeTitle(titleAndYear ? titleAndYear[1] : original || hungarian),
      year: titleAndYear ? Number(titleAndYear[2]) : null
    });
  });
  return results;
}

function unique(subtitles) {
  const seen = new Set();
  return subtitles.filter((subtitle) => !seen.has(subtitle.sourceId) && seen.add(subtitle.sourceId));
}

// A movie search finds every film containing the words ("The Matrix" also finds The Matrix
// Revolutions), so a row must carry one of the film's names exactly, within a year of Cinemeta's.
async function searchMovie({ names, year }) {
  const wanted = new Set(names.map(normalizeTitle));
  for (const name of names) {
    const rows = readResults(await net.getText(pageUrl({ search: name, tab: 'film' })));
    const matching = rows.filter(
      (row) => wanted.has(row.title) && (!year || row.year === null || Math.abs(row.year - year) <= 1)
    );
    if (matching.length) return unique(matching);
  }
  return [];
}

// At most this many shows are looked at in one search, to keep the load on the site low.
const MAX_SHOWS = 3;

// "Star Trek" for "Star Trek: Discovery" (cinemeta.searchNames adds these).
const isShortened = (name, names) => names.some((other) => other.startsWith(`${name}:`) || other.startsWith(`${name} - `));

// Show IDs for a name. The site suggests every show containing the words ("You" also gives Young
// Sheldon), so only shows with exactly one of the wanted names count. Of same-name shows ("The
// Office (UK) (2001)", "The Office (US) (2005)") the ones from the wanted year (give or take one)
// are used, if there are any; a shortened name needs the right year, because it is often another
// show. When the site knows no such show it answers with one row that is not a show ("Nincs
// találat", ID "-100x"), which is left out: asked for that ID, the site lists unrelated subtitles.
async function findShows(name, { names, year }) {
  const titles = (list) => new Set(list.map(normalizeTitle).filter(Boolean));
  const wanted = titles(names);
  const fullNames = titles(names.filter((other) => !isShortened(other, names)));
  const shows = await net.getJson(pageUrl({ action: 'autoname', term: name, nyelv: 0 }));
  if (!Array.isArray(shows)) return [];
  const sameName = shows
    .filter((show) => /^\d+$/.test(String(show?.ID)) && wanted.has(normalizeTitle(show.name)))
    .map((show) => ({ id: String(show.ID), full: fullNames.has(normalizeTitle(show.name)), year: Number([...String(show.name).matchAll(/\((\d{4})\)/g)].at(-1)?.[1]) || null }));
  const distance = (show) => (year && show.year ? Math.abs(show.year - year) : Infinity);
  const rightYear = sameName.filter((show) => distance(show) <= 1).sort((a, b) => distance(a) - distance(b));
  const usable = rightYear.length ? rightYear : sameName.filter((show) => show.full);
  return [...new Set(usable.map((show) => show.id))];
}

// One row per subtitle and compatible release, e.g. { language: 'Magyar', nev: 'Show - 6x04
// (WEB.1080p-GROUP)', fnev: file name, felirat: subtitle ID, ep: '4', evadpakk: '0' }. The episode
// number of season packs is unreliable, so packs are kept for any episode (the episode is taken
// out of the pack on download); episode 0 rows are specials.
async function seasonListing(showId, season, episode) {
  const rows = await net.getJson(pageUrl({ action: 'xbmc', sid: showId, ev: season }));
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return []; // [] when there is nothing
  const subtitles = new Map();
  for (const row of Object.values(rows)) {
    const lang = LANGUAGES[row?.language];
    const id = String(row?.felirat ?? '');
    if (!lang || !/^\d+$/.test(id) || !row.fnev) continue;
    const seasonPack = String(row.evadpakk) === '1';
    if (!seasonPack && Number(row.ep) !== Number(episode)) continue;
    const release = String(row.nev || '').match(/\(([^()]*)\)\s*$/)?.[1];
    const known = subtitles.get(id);
    if (known) {
      if (release) known.releases.push(release);
      continue;
    }
    subtitles.set(id, {
      source: 'supersubtitles',
      sourceId: id,
      lang,
      release: row.fnev,
      releases: release ? [release] : [],
      url: downloadUrl(row.fnev, id),
      needsProxy: true,
      forced: /\bforced\b|szinkronoshoz/i.test(`${row.fnev} ${row.nev}`),
      seasonPack
    });
  }
  return [...subtitles.values()];
}

// The old way, two search result pages: the episode and the season packs.
async function seasonPages(showId, season, episode) {
  const show = { sid: showId, tab: 'sorozat', complexsearch: 'true', evad: season };
  const found = readResults(await net.getText(pageUrl({ ...show, epizod1: episode })));
  found.push(...readResults(await net.getText(pageUrl({ ...show, evadpakk: 'on' })), { seasonPack: true }));
  return unique(found);
}

async function searchSeries({ names, year, season, episode }) {
  if (!season || !episode) return [];
  const asked = new Set();
  for (const name of names) {
    for (const showId of await findShows(name, { names, year })) {
      if (asked.has(showId)) continue;
      if (asked.size >= MAX_SHOWS) return [];
      asked.add(showId);
      let found;
      try {
        found = await seasonListing(showId, season, episode);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error; // the site is down: don't ask it again
        found = await seasonPages(showId, season, episode); // the listing changed format
      }
      if (found.length) return found;
    }
  }
  return [];
}

// query: { type, names, year, season, episode }
function search(query) {
  if (!query.names.length) return Promise.resolve([]);
  // "3": results cached before other shows with similar names were left out are not used any more.
  const key = JSON.stringify([3, query.type, query.names, query.year, query.season, query.episode]);
  return searches
    .getOrLoad(
      key,
      () => (query.type === 'movie' ? searchMovie(query) : searchSeries(query)),
      (found) => (found.length ? settings.searchCacheHours * HOUR : HOUR)
    )
    .then((found) => found.filter((subtitle) => !isMissing(subtitle.url)));
}

module.exports = { name: 'SuperSubtitles', search, isNotFoundPage, markMissing, readDownloadUrl };
