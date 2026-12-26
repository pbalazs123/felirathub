// Subtitle links, season packs, web pages instead of subtitles, and text encodings.
const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const { stubSites } = require('./helpers');
const delivery = require('../src/delivery');
const net = require('../src/net');
const superSubtitles = require('../src/sources/supersubtitles');

const token = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
const link = (id) => ({ url: `https://feliratok.eu/index.php?action=letolt&fnev=a.srt&felirat=${id}`, season: null, episode: null });

test('links made by the addon can be read back', () => {
  const [, made] = delivery.linkFor({ ...link(7), season: '1', episode: '5' }).match(/subfile\/(.+)\.srt/);
  assert.deepEqual(delivery.readLink(made), { ...link(7), season: 1, episode: 5 });
  assert.equal(delivery.readLink(token({ originalUrl: link(7).url })).url, link(7).url);
});

test('links to anything but one subtitle are refused, and never pause the site', async () => {
  const asked = stubSites(() => 'x');
  for (const url of [
    'https://a:b@feliratok.eu/index.php?action=letolt&felirat=1',
    'https://feliratok.eu/index.php?search=x',
    'https://feliratok.eu/admin.php?action=letolt&felirat=1',
    'https://feliratok.eu/index.php?action=letolt&felirat=1&felirat=2',
    'https://feliratok.eu.example.com/index.php?action=letolt&felirat=1',
    'http://127.0.0.1/index.php?action=letolt&felirat=1',
    'nonsense', 5, null
  ]) assert.throws(() => delivery.readLink(token({ u: url })), { status: 400 }, String(url));
  assert.throws(() => delivery.readLink('abc'), { status: 400 });
  assert.throws(() => delivery.readLink(token(null)), { status: 400 });

  for (let i = 0; i < 4; i += 1) await assert.rejects(net.getBuffer(`https://a:b@feliratok.eu/${i}`));
  assert.equal(net.pausedUntil('feliratok.eu'), null);
  assert.equal(asked.length, 0);
});

test('a made-up link with a real ID does not hide the real subtitle', async () => {
  const row = { language: 'Magyar', nev: 'Show - 1x05 (WEB-GRP)', fnev: 'real.srt', felirat: '9', ep: '5', evadpakk: '0' };
  stubSites((url) => ({ autoname: [{ name: 'Show', ID: '1' }], xbmc: { 1: row } })[url.searchParams.get('action')] ?? 'Felirat nem talalhato!');
  const search = () => superSubtitles.search({ type: 'series', names: ['Show'], season: 1, episode: 5 });
  await assert.rejects(delivery.getFile({ ...link(9) }), { status: 404 });
  const [real] = await search();
  assert.equal(real?.release, 'real.srt');
  await assert.rejects(delivery.getFile({ url: real.url, season: 1, episode: 5 }), { status: 404 });
  assert.deepEqual(await search(), [], 'a deleted subtitle is still left out');
});

async function pack(names) {
  const zip = new JSZip();
  for (const name of names) zip.file(name, `text of ${name}`);
  return zip.generateAsync({ type: 'nodebuffer' });
}
const pick = async (names, season, episode) => (await delivery.subtitleFrom(await pack(names), { season, episode })).toString();

test('an episode missing from a season pack is an error, not another episode', async () => {
  await assert.rejects(pick(['Show.S01E01.srt', 'Show.S01E02.srt'], 1, 7), { status: 404 });
  await assert.rejects(pick(['S01/Show.S01E01.DD5.1.srt', 'S01/Show.S01E02.DD5.1.srt'], 1, 5), { status: 404 });
});

test('the episode is found however the files are named', async () => {
  for (const [names, wanted] of [
    [['Show.S01E01.srt', 'Show.S01E07.srt'], 'Show.S01E07.srt'],
    [['show 1x06.srt', 'show 1x07.srt'], 'show 1x07.srt'],
    [['Season 1/Episode 6.srt', 'Season 1/Episode 7.srt'], 'Season 1/Episode 7.srt'],
    [['06.srt', '07.srt', '17.srt'], '07.srt'],
    [['show.106.srt', 'show.107.srt'], 'show.107.srt'],
    [['whatever.srt', 'readme.txt'], 'whatever.srt']
  ]) assert.equal(await pick(names, 1, 7), `text of ${wanted}`);
});

test('web pages and empty files are neither served nor cached', async () => {
  const answers = ['<!DOCTYPE html><html><body>Karbantartás</body></html>', '  \n', '1\n00:00:01,000 --> 00:00:02,000\nSzia'];
  stubSites(() => answers.shift());
  await assert.rejects(delivery.getFile(link(20)), /web page/);
  await assert.rejects(delivery.getFile(link(20)), /empty/);
  assert.match((await delivery.getFile(link(20))).toString(), /Szia/);
});

test('every encoding arrives as UTF-8', async () => {
  const text = 'Őrült űrhajó';
  const utf16 = Buffer.from(`\ufeff${text}`, 'utf16le');
  const cp1250 = Buffer.from([0xd5, 0x72, 0xfc, 0x6c, 0x74, 0x20, 0xfb, 0x72, 0x68, 0x61, 0x6a, 0xf3]);
  for (const buffer of [Buffer.from(text), utf16, Buffer.from(utf16).swap16(), cp1250]) {
    assert.equal((await delivery.subtitleFrom(buffer)).toString(), text);
  }
});
