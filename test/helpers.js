// Shared by the tests. Every test file runs in its own process, so each can set its own environment
// before loading the addon. Nothing here reaches the internet: `fetch` is replaced, and only
// requests to the test's own server use the real one.

const realFetch = globalThis.fetch;

for (const name of ['DATA_DIR', 'CACHE_DIR', 'PUBLIC_URL', 'APP_BASE_PATH', 'DASHBOARD_PASSWORD', 'CLIENT_IP_HEADER', 'CLIENT_LIMIT_PER_MINUTE', 'OPENSUBTITLES']) {
  delete process.env[name];
}
process.env.RATE_LIMIT_PER_SECOND = '50';
console.error = () => {}; // the errors are part of the tests

// Answers outgoing requests with answer(url) -> Response, text or an object for JSON; returns the
// list of the requested URLs.
function stubSites(answer) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const result = await answer(new URL(url));
    if (result instanceof Response) return result;
    return new Response(typeof result === 'string' || Buffer.isBuffer(result) ? result : JSON.stringify(result));
  };
  return asked;
}
stubSites(() => new Response('down', { status: 503 }));

// Starts the addon on a free port; returns request(path, options).
async function startServer(env = {}) {
  Object.assign(process.env, env);
  const http = require('node:http');
  const createServer = http.createServer;
  let server;
  http.createServer = (handler) => {
    server = createServer(handler);
    const listen = server.listen.bind(server);
    server.listen = () => listen(0, '127.0.0.1');
    return server;
  };
  require('../src/web/server').start();
  http.createServer = createServer;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options) => realFetch(base + path, options);
  request.close = () => { server.close(); server.closeAllConnections(); };
  request.port = server.address().port;
  return request;
}

const postJson = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function signIn(request, password) {
  const response = await request('/dashboard/login', postJson({ password }));
  return (response.headers.get('set-cookie') || '').split(';')[0];
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

module.exports = { stubSites, startServer, postJson, signIn, settled };
