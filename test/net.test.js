// Pauses after errors: they hold for waiting requests, and older answers don't end them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { stubSites } = require('./helpers');
const net = require('../src/net');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tooMany = () => new Response('', { status: 429 });

test('requests already waiting are not sent after a 429', async () => {
  const asked = stubSites(tooMany);
  await Promise.allSettled(Array.from({ length: 20 }, (_, i) => net.getBuffer(`https://queue.test/${i}`)));
  assert.ok(asked.length <= 2, `${asked.length} requests were sent`);
});

test('an answer to an older request does not end the pause', async () => {
  for (const late of [() => 'ok', () => new Response('', { status: 500 })]) {
    const host = `${late().status ?? 200}.test`;
    stubSites(async (url) => (url.pathname === '/slow' ? wait(150).then(late) : tooMany()));
    const slow = net.getBuffer(`https://${host}/slow`).catch(() => {});
    await assert.rejects(net.getBuffer(`https://${host}/fast`));
    const until = net.pausedUntil(host);
    assert.ok(until);
    await slow;
    assert.equal(net.pausedUntil(host), until);
  }
});

test('three real failures in a row pause a site, refused redirects do not', async () => {
  stubSites(() => { throw Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED') }); });
  for (let i = 0; i < 3; i += 1) await assert.rejects(net.getBuffer('https://broken.test/'));
  assert.ok(net.pausedUntil('broken.test'));
  stubSites(() => { throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') }); });
  for (let i = 0; i < 4; i += 1) await assert.rejects(net.getBuffer('https://redirect.test/'));
  assert.equal(net.pausedUntil('redirect.test'), null);
});
