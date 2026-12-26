// What is kept on disk: the history's size limit, uploads and the disk cache.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'felirathub-test-'));
const cacheFolder = path.join(folder, 'cache');
Object.assign(process.env, { DATA_DIR: folder, CACHE_DIR: cacheFolder, DASHBOARD_PASSWORD: 'x' });

// A database from an older version, with the table that kept file names too long.
const { DatabaseSync } = require('node:sqlite');
const old = new DatabaseSync(path.join(folder, 'felirathub.db'));
old.exec("CREATE TABLE daily_titles (day TEXT, title TEXT, count INTEGER); INSERT INTO daily_titles VALUES ('2026-01-01', 'My.File.mkv', 1)");
old.close();

const { db } = require('../src/db');
const stats = require('../src/stats');
const uploads = require('../src/uploads');
const { createCache } = require('../src/cache');

test.after(() => {
  db.close();
  fs.rmSync(folder, { recursive: true, force: true });
});

test('the old table with titles is removed', () => {
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'daily_titles'").get().n, 0);
});

test('the history on disk has a size limit', () => {
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${stats.MAX_HISTORY_ROWS + 500})
    INSERT INTO requests (time, kind, status, ms, ip) SELECT ${Date.now()}, 'manifest', 200, 1, '-' FROM n`);
  for (let i = 0; i < 1000; i += 1) stats.recordRequest({ time: Date.now(), ip: '203.0.113.1', headers: {}, kind: 'manifest', status: 200, ms: 1 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM requests').get().n, stats.MAX_HISTORY_ROWS);
});

test('uploads: UTF-16 text is converted, binary files are refused', () => {
  const details = { imdbId: 'tt0133093', type: 'movie', lang: 'hun', filename: '../../a.srt' };
  const row = uploads.add(details, Buffer.from('\ufeffSzia ő', 'utf16le'));
  assert.equal(uploads.read(row.id, 'srt').content.toString(), 'Szia ő');
  assert.deepEqual(fs.readdirSync(path.join(folder, 'uploads')), [`${row.id}.srt`]);
  assert.throws(() => uploads.add(details, Buffer.from('PK\x03\x04\x00\x00')), /not a text/);
  assert.equal(uploads.remove(null), 1);
});

test('the disk cache is read back, and its cleanup removes only what it should', async (t) => {
  const cache = createCache('test', { persist: true });
  await cache.getOrLoad('good', () => ({ a: 1 }), 60 * 60 * 1000);
  await cache.getOrLoad('short', () => 'x', 1);
  const dir = path.join(cacheFolder, 'test');
  fs.writeFileSync(path.join(dir, 'broken.json'), '{');
  fs.writeFileSync(path.join(dir, 'new.json.tmp'), '{');
  fs.writeFileSync(path.join(dir, 'old.json.tmp'), '{');
  fs.utimesSync(path.join(dir, 'old.json.tmp'), new Date(0), new Date(0));

  const { cleanDisk } = require('../src/cache');
  const readFile = t.mock.method(require('node:fs/promises'), 'readFile');
  await cleanDisk();
  assert.equal(readFile.mock.callCount(), 1, 'only the unknown file is read');
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(cache.fileFor('good')), 'new.json.tmp'].sort());
  cache.memory.clear();
  assert.deepEqual(await cache.getOrLoad('good', () => assert.fail('must come from the disk'), 1), { a: 1 });
});
