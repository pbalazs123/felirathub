// Who a request comes from: the visitor's address behind proxies, a limit on how much one visitor
// may ask for, and whether a dashboard request comes from the dashboard's own page.
//
// CLIENT_IP_HEADER says which header holds the address. "auto" uses Cloudflare's CF-Connecting-IP
// when there is one (e.g. on BeamUp), then X-Forwarded-For and X-Real-IP if the connection comes
// from a private address (a reverse proxy on the same machine or network), then the connection
// itself. Behind a proxy other than Cloudflare visitors could make CF-Connecting-IP up, so naming
// the header the proxy sets ("x-forwarded-for") is stricter; "none" ignores all of them.

const nodeNet = require('node:net');
const settings = require('../settings');

const privateRanges = new nodeNet.BlockList();
for (const [network, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['169.254.0.0', 16], ['127.0.0.0', 8]]) {
  privateRanges.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) privateRanges.addSubnet(network, prefix, 'ipv6');

function isPrivate(address) {
  const version = nodeNet.isIP(address);
  return !version || privateRanges.check(address, version === 6 ? 'ipv6' : 'ipv4');
}

// A header value as an IP address, or '' when it isn't one.
function toAddress(value) {
  const address = String(value || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
  return nodeNet.isIP(address) ? address : '';
}

// Every proxy adds the address it was called from at the end, so the last public one is the only
// one the visitor can't make up.
function forwardedFor(req) {
  const addresses = String(req.headers['x-forwarded-for'] || '').split(',').map(toAddress).filter(Boolean);
  return addresses.findLast((address) => !isPrivate(address)) || addresses.at(-1) || '';
}

function visitorAddress(req) {
  const peer = toAddress(req.socket.remoteAddress) || 'unknown';
  const header = settings.clientIpHeader;
  if (header === 'none') return peer;
  if (header === 'x-forwarded-for') return forwardedFor(req) || peer;
  if (header !== 'auto') return toAddress(req.headers[header]) || peer;

  const fromCloudflare = toAddress(req.headers['cf-connecting-ip']);
  if (fromCloudflare) return fromCloudflare;
  return (isPrivate(peer) && (forwardedFor(req) || toAddress(req.headers['x-real-ip']))) || peer;
}

// One visitor usually has a whole /64 of IPv6 addresses, so those count as one.
function visitorKey(address) {
  if (nodeNet.isIP(address) !== 6) return address;
  const [head, tail] = address.split('%')[0].split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  return [...start, ...Array(missing).fill('0'), ...end].slice(0, 4).map((part) => Number.parseInt(part, 16).toString(16)).join(':');
}

// Every visitor has an allowance of CLIENT_LIMIT_PER_MINUTE requests that refills steadily. Private
// addresses have no limit: they are the owner's own network, or a proxy that doesn't tell who is
// asking, and then everybody would share one allowance.
const allowances = new Map(); // visitor -> { left, time }

function allow(address, now = Date.now()) {
  const limit = settings.clientLimitPerMinute;
  if (!limit || isPrivate(address)) return true;
  const key = visitorKey(address);
  const known = allowances.get(key) ?? { left: limit, time: now };
  const left = Math.min(limit, known.left + ((now - known.time) / 60000) * limit);
  allowances.set(key, { left: left >= 1 ? left - 1 : left, time: now });
  return left >= 1;
}

setInterval(() => {
  // After a minute an allowance is full again, so there is nothing to remember.
  for (const [key, { time }] of allowances) if (Date.now() - time > 60000) allowances.delete(key);
}, 60000).unref();

function hostOf(url) {
  return URL.canParse(url) ? new URL(url).host : '';
}

// Whether a request that changes something was sent by the dashboard itself. The session cookie
// alone doesn't tell: addons on other subdomains of the same hosting domain count as the same site
// for browsers. Programs that aren't browsers send neither header.
function isFromOwnPage(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin';
  const { origin } = req.headers;
  if (origin === undefined) return true;
  const own = [req.headers.host, String(req.headers['x-forwarded-host'] || '').split(',')[0].trim(), hostOf(settings.publicUrl)];
  return Boolean(hostOf(origin)) && own.includes(hostOf(origin));
}

module.exports = { visitorAddress, visitorKey, allow, isFromOwnPage };
