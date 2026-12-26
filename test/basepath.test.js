// APP_BASE_PATH, and the health check that must work however it is written.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

test('the addon under a subpath', async () => {
  const request = await startServer({ APP_BASE_PATH: 'felirathub/' });
  for (const path of ['/health', '/felirathub/health', '/felirathub/manifest.json', '/felirathub']) {
    assert.equal((await request(path)).status, 200, path);
  }
  for (const path of ['/manifest.json', '/felirathubmanifest.json']) assert.equal((await request(path)).status, 404, path);
  assert.equal((await request('/felirathub/dashboard')).headers.get('access-control-allow-origin'), null);
  request.close();
});
