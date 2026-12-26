// Which address counts as the visitor's.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');
const settings = require('../src/settings');
const { visitorAddress, isFromOwnPage } = require('../src/web/visitor');

const address = (peer, headers = {}, header = 'auto') => {
  settings.clientIpHeader = header;
  return visitorAddress({ socket: { remoteAddress: peer }, headers });
};

test('behind Cloudflare its header is used, whatever address the connection has', () => {
  const headers = { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' };
  assert.equal(address('::ffff:172.17.0.1', headers), '203.0.113.7');
  assert.equal(address('198.51.100.99', headers), '203.0.113.7');
});

test('behind a reverse proxy the last public forwarded address is used', () => {
  assert.equal(address('172.17.0.1', { 'x-forwarded-for': '192.0.2.66, 203.0.113.7, 10.0.0.3' }), '203.0.113.7');
  assert.equal(address('127.0.0.1', { 'x-real-ip': '203.0.113.7' }), '203.0.113.7');
  assert.equal(address('198.51.100.9', { 'x-forwarded-for': '203.0.113.7' }), '198.51.100.9', 'not from a proxy');
  assert.equal(address('127.0.0.1', { 'x-forwarded-for': 'made up' }), '127.0.0.1');
});

test('a chosen header is the only one used', () => {
  const headers = { 'cf-connecting-ip': '192.0.2.66', 'x-forwarded-for': '203.0.113.7' };
  assert.equal(address('172.17.0.1', headers, 'x-forwarded-for'), '203.0.113.7');
  assert.equal(address('172.17.0.1', headers, 'none'), '172.17.0.1');
});

test('behind BeamUp, where Host is an internal name, the public address counts as the own page', () => {
  settings.publicUrl = 'https://addon.example.com';
  const own = (headers) => isFromOwnPage({ headers: { host: 'internal-app', ...headers } });
  assert.equal(own({ origin: 'https://addon.example.com' }), true);
  assert.equal(own({ origin: 'https://other.example.com' }), false);
  assert.equal(own({ origin: 'null' }), false);
  assert.equal(own({ 'sec-fetch-site': 'same-origin', origin: 'null' }), true);
  assert.equal(own({ 'sec-fetch-site': 'same-site', origin: 'https://addon.example.com' }), false);
  assert.equal(own({}), true);
});
