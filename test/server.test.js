// The addon's routes, without a dashboard.
const test = require('node:test');
const assert = require('node:assert/strict');
const { stubSites, startServer } = require('./helpers');

let request;
test.before(async () => { request = await startServer({ CLIENT_LIMIT_PER_MINUTE: '5' }); });
test.after(() => request.close());

const cinemeta = (url) => url.host.includes('cinemeta') && { meta: { name: 'Film', year: '2000' } };
const from = (address) => ({ headers: { 'cf-connecting-ip': address } });

test('the manifest and the configure page', async () => {
  const manifest = await request('/manifest.json');
  assert.equal(manifest.headers.get('access-control-allow-origin'), '*');
  assert.equal((await manifest.json()).id, 'community.felirathub');
  assert.match(await (await request('/configure')).text(), /Install/);
  assert.equal((await request('/health')).status, 200);
});

test('an answer is not cached when a source failed, and is when there is nothing', async () => {
  stubSites((url) => cinemeta(url) || new Response('', { status: 503 }));
  const failed = await request('/subtitles/movie/tt0000001.json');
  assert.deepEqual(await failed.json(), { subtitles: [] });
  assert.match(failed.headers.get('cache-control'), /no-store/);

  stubSites((url) => cinemeta(url) || (url.host === 'feliratok.eu' ? '<table></table>' : { subtitles: [] }));
  const empty = await request('/subtitles/movie/tt0000002.json');
  assert.deepEqual(await empty.json(), { subtitles: [] });
  assert.equal(empty.headers.get('cache-control'), null);
});

test('broken links are the client\'s mistake, and errors are not cached', async () => {
  const response = await request('/subfile/abc.srt');
  assert.equal(response.status, 400);
  assert.match(response.headers.get('cache-control'), /no-store/);
});

test('one visitor is limited, others and the own network are not', async () => {
  const statuses = async (options, count = 7) => {
    const result = [];
    for (let i = 0; i < count; i += 1) result.push((await request('/subfile/abc.srt', options)).status);
    return result;
  };
  assert.deepEqual(await statuses(from('203.0.113.1')), [400, 400, 400, 400, 400, 429, 429]);
  assert.deepEqual(await statuses(from('203.0.113.2'), 1), [400]);
  assert.deepEqual(await statuses({}, 8), Array(8).fill(400));
  // Addresses of one IPv6 network count as one visitor.
  for (let i = 1; i <= 5; i += 1) await request('/subfile/abc.srt', from(`2001:db8:1:2::${i}`));
  assert.deepEqual(await statuses(from('2001:db8:1:2:ffff::9'), 1), [429]);
});

test('answers with a forwarded host name are not cached', async () => {
  const response = await request('/manifest.json', { headers: { 'x-forwarded-host': 'other.example.com' } });
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal((await request('/manifest.json')).headers.get('cache-control'), null);
});
