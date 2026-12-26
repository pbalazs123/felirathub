// Reading release names.
const test = require('node:test');
const assert = require('node:assert/strict');
const { describeRelease } = require('../src/release');

test('sound and codec are not an episode number', () => {
  const film = describeRelease('Movie.2019.1080p.BluRay.DD5.1x264-GRP.mkv');
  assert.deepEqual([film.season, film.episode], [null, null]);
  const pack = describeRelease('Show.S02.1080p.WEB.DD5.1x265-GRP');
  assert.deepEqual([pack.season, pack.episode], [2, null]);
  const old = describeRelease('show.1x05.hdtv');
  assert.deepEqual([old.season, old.episode], [1, 5]);
});

test('"DC" is a cut only where one is named', () => {
  const edition = (name) => describeRelease(name).edition;
  assert.equal(edition('DC.League.of.Super-Pets.2022.1080p.WEB-DL-GRP'), '');
  assert.equal(edition('Blade.Runner.1982.DC.1080p.BluRay-GRP'), 'directors');
  assert.equal(edition('Blade Runner DC BluRay-GRP'), 'directors');
  assert.equal(edition("Alien.Director's.Cut.1080p"), 'directors');
});
