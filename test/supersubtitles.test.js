// Finding shows and films on feliratok.eu.
const test = require('node:test');
const assert = require('node:assert/strict');
const { stubSites } = require('./helpers');
const superSubtitles = require('../src/sources/supersubtitles');

const listing = (file, episode = '5') => ({ 1: { language: 'Magyar', nev: 'Show - 1x05 (WEB-GRP)', fnev: file, felirat: '9', ep: episode, evadpakk: '0' } });

// shows: what the site suggests; listings: show ID -> its season listing
function site(shows, listings) {
  return stubSites((url) => {
    const action = url.searchParams.get('action');
    if (action === 'autoname') return shows;
    if (action === 'xbmc') return listings[url.searchParams.get('sid')] ?? [];
    return new Response('', { status: 404 });
  });
}
const search = (query) => superSubtitles.search({ type: 'series', season: 1, episode: 5, ...query });

test('a show that only contains the words is never used', async () => {
  const asked = site([{ name: 'Young Sheldon (2017)', ID: '1' }, { name: 'Are You Human? (2018)', ID: '2' }], { 1: listing('young.sheldon.s01e05.srt') });
  assert.deepEqual(await search({ names: ['You'], year: 2018 }), []);
  assert.equal(asked.length, 1, 'no listing of another show is asked for');
});

test('the show itself is found among the suggestions', async () => {
  site([{ name: 'Young Sheldon (2017)', ID: '1' }, { name: 'You (2018)', ID: '3' }], { 1: listing('wrong.srt'), 3: listing('you.s01e05.srt') });
  const found = await search({ names: ['You'], year: 2017 });
  assert.deepEqual(found.map((subtitle) => subtitle.release), ['you.s01e05.srt']);
});

test('of same-name shows the one from the right year is used, and only that', async () => {
  site([{ name: 'The Office (UK) (2001)', ID: '1' }, { name: 'The Office (US) (2005)', ID: '2' }], { 1: listing('uk.srt') });
  assert.deepEqual(await search({ names: ['The Office'], year: 2005 }), []);
});

test('a shortened name does not find the older show of that name', async () => {
  site([{ name: 'Star Trek (1966)', ID: '1' }], { 1: listing('tos.srt') });
  assert.deepEqual(await search({ names: ['Star Trek: Discovery', 'Star Trek'], year: 2017 }), []);
});

test('a search looks at only a few shows', async () => {
  const asked = site(Array.from({ length: 30 }, (_, i) => ({ name: 'Same Name', ID: String(i + 1) })), {});
  assert.deepEqual(await search({ names: ['Same Name'], year: null }), []);
  assert.ok(asked.length <= 4, `${asked.length} requests`);
});

test('film search pages are read, and only the right film is kept', async () => {
  const row = (title, id) => `<tr id="vilagit"><td class="lang">Magyar</td><td><div class="magyar">Cím</div><div class="eredeti">${title} (WEB-GRP)</div>
    <a href="/index.php?action=letolt&amp;fnev=f${id}.srt&amp;felirat=${id}">x</a></td></tr>`;
  stubSites(() => `<table>${row('Matrix (1999)', 1)}${row('Matrix (2015)', 2)}${row('Matrix Revolutions (1999)', 3)}</table>`);
  const found = await superSubtitles.search({ type: 'movie', names: ['Matrix'], year: 1999 });
  assert.deepEqual(found.map((subtitle) => [subtitle.sourceId, subtitle.lang, subtitle.url]),
    [['1', 'hun', 'https://feliratok.eu/index.php?action=letolt&fnev=f1.srt&felirat=1']]);
});
