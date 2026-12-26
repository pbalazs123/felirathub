// Sign-in, the dashboard's routes and the request history.
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const { stubSites, startServer, postJson, signIn, settled } = require('./helpers');

let request;
let cookie;
test.before(async () => {
  request = await startServer({ DASHBOARD_PASSWORD: 'right' });
  cookie = await signIn(request, 'right');
});
test.after(() => request.close());

const { db } = require('../src/db');
const history = async () => (await request('/dashboard/api/history', { headers: { cookie } })).json();

test('the dashboard needs a sign-in and is not shared with other sites', async () => {
  const refused = await request('/dashboard/api');
  assert.equal(refused.status, 401);
  assert.equal(refused.headers.get('access-control-allow-origin'), null);
  const data = await (await request('/dashboard/api', { headers: { cookie } })).json();
  assert.equal(data.sources.length, 3);
});

test('only the dashboard page can change something', async () => {
  const send = (headers) => request('/dashboard/api/history/delete', postJson({ ids: [] }, { cookie, ...headers }));
  assert.equal((await send({ origin: 'https://other-app.example.com', 'Content-Type': 'text/plain' })).status, 403);
  assert.equal((await send({ origin: `http://127.0.0.1:${request.port}` })).status, 200);
  assert.equal((await send({})).status, 200);
});

test('a search is recorded, and Clear all leaves nothing behind', async () => {
  stubSites((url) => (url.host.includes('cinemeta') ? { meta: { name: 'Film', year: '2000' } } : url.host === 'feliratok.eu' ? '<p></p>' : { subtitles: [] }));
  await request('/subtitles/movie/tt0000003/filename=My.Private.File.mkv.json');
  await settled();
  assert.ok((await history()).entries.some((entry) => entry.meta?.includes('My.Private.File')));
  await request('/dashboard/api/history/delete', postJson({ all: true }, { cookie }));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all()).includes('My.Private.File'), name);
  }
});

test('very long requests are shortened in the history', async () => {
  await request(`/${'a'.repeat(12000)}`);
  await settled();
  const { size } = db.prepare("SELECT MAX(LENGTH(url) + LENGTH(detail)) AS size FROM requests WHERE kind = 'not found'").get();
  assert.ok(size <= 2500, `${size} characters`);
});

test('failed sign-ins from made-up addresses do not lock the owner out', async () => {
  const attempt = (password, address) => request('/dashboard/login', postJson({ password }, { 'cf-connecting-ip': address }));
  for (let i = 0; i < 20; i += 1) assert.equal((await attempt('wrong', `203.0.113.${i}`)).status, 401);
  assert.equal((await attempt('right', '198.51.100.1')).status, 200);
});

test('one visitor is blocked after five wrong passwords', async () => {
  const { signIn: attempt } = require('../src/web/auth');
  const results = await Promise.all(Array.from({ length: 5 }, () => attempt('wrong', '198.51.100.2', false)));
  assert.ok(results.every(({ status }) => status === 401));
  assert.equal((await attempt('right', '198.51.100.2', false)).status, 429);
});

test('a database that cannot be written does not stop the addon', () => {
  // In a process of its own: the test runner would catch the crash.
  const script = `
    const { startServer, settled } = require('./test/helpers');
    startServer({ DASHBOARD_PASSWORD: 'x' }).then(async (request) => {
      require('./src/db').db.exec('PRAGMA query_only = 1');
      for (let i = 0; i < 2; i += 1) {
        console.log((await request('/manifest.json')).status);
        await settled();
      }
      process.exit(0);
    });`;
  const { status, stdout } = spawnSync(process.execPath, ['-e', script], { cwd: `${__dirname}/..`, encoding: 'utf8', timeout: 20000 });
  assert.deepEqual([status, stdout.trim().split(/\s+/)], [0, ['200', '200']]);
});
