// Tests for the asgard 01a25a10 scan fixes. Runs against dist/:
// `npm run build && npm test`. Browser tests are skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25a10-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

const hasChromium = async () => {
  try {
    await (await chromium.launch()).close();
    return true;
  } catch {
    return false;
  }
};
const listen = async handler => {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
};

describe('01a25a10-asgard-0001: robots.txt rules are compiled once without brace expansion, and bounded', () => {
  let robotsTxt = '';
  let site;
  let origin;
  let dataDir;
  before(async () => {
    site = await listen((req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end(req.url === '/robots.txt' ? robotsTxt : 'ok');
    });
    origin = `http://127.0.0.1:${site.address().port}`;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25a10-robots-'));
  });
  after(() => site?.close());

  const loadRobots = async text => {
    const { default: constants } = await load('constants/constants.js');
    const { getUrlsFromRobotsTxt } = await load('constants/common.js');
    robotsTxt = text;
    constants.robotsTxtUrls = {};
    await getUrlsFromRobotsTxt(`${origin}/`, 'chromium', dataDir, {});
    return constants.robotsTxtUrls[origin];
  };

  test('ordinary rules keep their meaning', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { isDisallowedInRobotsTxt } = await load('constants/common.js');
    await loadRobots(
      ['User-agent: *', 'Disallow: /private', 'Disallow: /ebook/*', 'Disallow: /faq?x=', 'Disallow: /a/*/b', 'Allow: /private/ok'].join('\n'),
    );
    const blocked = p => isDisallowedInRobotsTxt(`${origin}${p}`);
    assert.equal(blocked('/private'), true);
    assert.equal(blocked('/private/deep/page'), true);
    assert.equal(blocked('/private/ok'), false);
    assert.equal(blocked('/ebook/one'), true);
    assert.equal(blocked('/faq?x=1'), true);
    assert.equal(blocked('/faq'), false);
    assert.equal(blocked('/a/c/b'), true);
    assert.equal(blocked('/public'), false);
  });

  test('brace groups are literal, so hostile rules cannot stall every URL check', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { isDisallowedInRobotsTxt } = await load('constants/common.js');
    const hostile = Array.from({ length: 10 }, (_, i) => `Disallow: /x${i}${'{a,b}'.repeat(16)}`);
    await loadRobots(['User-agent: *', ...hostile, 'Disallow: /blocked'].join('\n'));
    const start = Date.now();
    assert.equal(isDisallowedInRobotsTxt(`${origin}/x0aaaa`), false);
    assert.equal(isDisallowedInRobotsTxt(`${origin}/page`), false);
    assert.equal(isDisallowedInRobotsTxt(`${origin}/blocked`), true);
    assert.ok(Date.now() - start < 1500, `URL checks took ${Date.now() - start} ms`);
  });

  test('oversized and excess rules are dropped', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { isDisallowedInRobotsTxt } = await load('constants/common.js');
    const many = Array.from({ length: 3000 }, (_, i) => `Disallow: /p${i}`);
    const rules = await loadRobots(['User-agent: *', `Disallow: /${'l'.repeat(5000)}`, ...many].join('\n'));
    assert.ok(rules.disallowedUrls.length <= 2000, `${rules.disallowedUrls.length} rules kept`);
    assert.equal(isDisallowedInRobotsTxt(`${origin}/${'l'.repeat(5000)}`), false);
    assert.equal(isDisallowedInRobotsTxt(`${origin}/p0`), true);
  });
});

describe('01a25a10-asgard-0002: operator-proxy targets are pinned to the address that was checked', () => {
  const { Server } = require('proxy-chain');
  const dns = require('node:dns');
  const net = require('node:net');
  const PUB_IP = '198.51.100.7';
  const PUB_IP6 = '2001:db8::7';
  // What this process's resolver answers, versus where the operator proxy
  // would connect if it resolved the name again (rebind.test -> internal).
  const local = { 'rebind.test': [PUB_IP], 'v6.test': [PUB_IP6], 'mixed.test': [PUB_IP, '10.0.0.5'] };
  const internalHits = [];
  const publicHits = [];
  const seen = [];
  let internal;
  let pub;
  let upstream;
  let upstreamUrl;
  let lookup;
  let connect;
  before(async () => {
    internal = await listen((req, res) => {
      internalHits.push(req.url);
      res.end('SECRET');
    });
    pub = await listen((req, res) => {
      publicHits.push(`${req.url} host=${req.headers.host}`);
      res.end('public');
    });
    lookup = dns.promises.lookup;
    dns.promises.lookup = (host, opts) => {
      if (local[host]) return Promise.resolve(local[host].map(address => ({ address, family: net.isIP(address) })));
      if (host.endsWith('.test')) return Promise.reject(Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' }));
      return lookup(host, opts);
    };
    const routes = {
      'rebind.test': () => internal.address().port,
      'nx.test': () => pub.address().port,
      [PUB_IP]: () => pub.address().port,
      [PUB_IP6]: () => pub.address().port,
      [`[${PUB_IP6}]`]: () => pub.address().port,
    };
    connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      const o = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (o && typeof o === 'object' && routes[o.host]) {
        o.port = routes[o.host]();
        o.host = '127.0.0.1';
        delete o.lookup;
      }
      return connect.apply(this, args);
    };
    upstream = new Server({
      host: '127.0.0.1',
      port: 0,
      prepareRequestFunction: ({ request }) => {
        seen.push(`${request.method} ${request.url}`);
        return {};
      },
    });
    await upstream.listen();
    upstreamUrl = `http://127.0.0.1:${upstream.port}`;
  });
  after(async () => {
    dns.promises.lookup = lookup;
    net.Socket.prototype.connect = connect;
    internal?.close();
    pub?.close();
    await upstream?.close(true);
    delete process.env.OOBEE_ALLOW_UNRESOLVED_UPSTREAM_NAMES;
  });
  const reset = () => {
    internalHits.length = 0;
    publicHits.length = 0;
    seen.length = 0;
  };
  const auth = proxy =>
    proxy.username ? { 'proxy-authorization': `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}` } : {};
  const get = (proxy, target) =>
    new Promise(resolve => {
      const { hostname, port } = new URL(proxy.server);
      const req = http.request({ host: hostname, port, path: target, headers: { host: new URL(target).host, ...auth(proxy) } });
      req.on('response', res => {
        let body = '';
        res.on('data', c => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('error', e => resolve({ status: 'error', body: e.message }));
      req.end();
    });
  const tunnel = (proxy, authority) =>
    new Promise(resolve => {
      const { hostname, port } = new URL(proxy.server);
      const req = http.request({ host: hostname, port, method: 'CONNECT', path: authority, headers: { host: authority, ...auth(proxy) } });
      req.on('connect', (res, socket) => {
        if (res.statusCode !== 200) return resolve({ status: res.statusCode }), socket.destroy();
        socket.write(`GET /tunnelled HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
        let raw = '';
        socket.on('data', c => (raw += c));
        socket.on('end', () => resolve({ status: 200, body: raw.split('\r\n\r\n')[1] }));
      });
      req.on('response', res => resolve({ status: res.statusCode, headers: res.headers }));
      req.on('error', e => resolve({ status: 'error', body: e.message }));
      req.end();
    });
  const egress = async () => {
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    return (await withEgressProxy({ proxy: { server: upstreamUrl } }, false)).proxy;
  };

  test('a name the operator proxy would resolve to an internal host reaches the checked address', async () => {
    const proxy = await egress();
    reset();
    const res = await get(proxy, 'http://rebind.test:8080/page?q=1');
    assert.equal(res.body, 'public');
    assert.deepEqual(internalHits, []);
    assert.deepEqual(publicHits, ['/page?q=1 host=rebind.test:8080']);
    assert.deepEqual(seen, [`GET http://${PUB_IP}:8080/page?q=1`]);
  });

  test('CONNECT tunnels are pinned too, and the name stays in the tunnelled request', async () => {
    const proxy = await egress();
    reset();
    const res = await tunnel(proxy, 'rebind.test:8080');
    assert.equal(res.body, 'public');
    assert.deepEqual(internalHits, []);
    assert.deepEqual(publicHits, ['/tunnelled host=rebind.test:8080']);
    assert.deepEqual(seen, [`CONNECT ${PUB_IP}:8080`]);
  });

  test('IPv6 answers are pinned as bracketed literals', async () => {
    const proxy = await egress();
    reset();
    assert.equal((await get(proxy, 'http://v6.test:8080/six')).body, 'public');
    assert.deepEqual(seen, [`GET http://[${PUB_IP6}]:8080/six`]);
  });

  test('a name with any internal answer is refused before the operator proxy sees it', async () => {
    const proxy = await egress();
    reset();
    const res = await get(proxy, 'http://mixed.test:8080/');
    assert.equal(res.status, 403);
    assert.equal(res.headers['x-oobee-egress-error'], 'ERR_BLOCKED_BY_CLIENT');
    assert.deepEqual(seen, []);
  });

  test('names that do not resolve locally are refused unless the operator opts in', async () => {
    const proxy = await egress();
    reset();
    const res = await get(proxy, 'http://nx.test:8080/nx');
    assert.equal(res.status, 404);
    assert.equal(res.headers['x-oobee-egress-error'], 'ERR_NAME_NOT_RESOLVED');
    assert.equal((await tunnel(proxy, 'nx.test:8080')).status, 404);
    assert.deepEqual(seen, []);
    process.env.OOBEE_ALLOW_UNRESOLVED_UPSTREAM_NAMES = '1';
    try {
      assert.equal((await get(proxy, 'http://nx.test:8080/nx')).body, 'public');
      assert.deepEqual(seen, ['GET http://nx.test:8080/nx']);
    } finally {
      delete process.env.OOBEE_ALLOW_UNRESOLVED_UPSTREAM_NAMES;
    }
  });
});

describe('01a25a10-asgard-0003: operator proxy credentials cannot be borrowed through the local egress proxy', () => {
  const { Server } = require('proxy-chain');
  const hits = [];
  const seen = [];
  let target;
  let upstream;
  let upstreamUrl;
  before(async () => {
    target = await listen((req, res) => {
      hits.push(req.url);
      if (req.url === '/doc') {
        res.setHeader('content-type', 'text/html');
        return res.end('<p>doc</p>');
      }
      res.setHeader('content-type', 'image/gif');
      res.end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'));
    });
    upstream = new Server({
      host: '127.0.0.1',
      port: 0,
      prepareRequestFunction: ({ hostname, username }) => {
        seen.push(`${hostname} ${username}`);
        return {};
      },
    });
    await upstream.listen();
    upstreamUrl = `http://127.0.0.1:${upstream.port}`;
  });
  after(async () => {
    target?.close();
    await upstream?.close(true);
  });
  const request = (server, method, path, auth) =>
    new Promise(resolve => {
      const { hostname, port } = new URL(server);
      const headers = { host: method === 'CONNECT' ? path : new URL(path).host };
      if (auth) headers['proxy-authorization'] = `Basic ${Buffer.from(auth).toString('base64')}`;
      const req = http.request({ host: hostname, port, method, path, headers });
      req.on('connect', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      req.on('response', res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', () => resolve('error'));
      req.end();
    });
  const url = () => `http://127.0.0.1:${target.address().port}/x`;
  const authority = () => `127.0.0.1:${target.address().port}`;

  test('with a credentialed operator proxy, requests without the per-process credentials get 407 and go nowhere', async () => {
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const { proxy } = await withEgressProxy({ proxy: { server: upstreamUrl, username: 'op', password: 'secret' } }, true);
    assert.match(proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(proxy.username && proxy.password);
    assert.notEqual(proxy.username, 'op');
    const { proxy: other } = await withEgressProxy({ proxy: { server: upstreamUrl, username: 'op2', password: 'secret' } }, true);
    assert.notEqual(other.password, proxy.password);
    hits.length = 0;
    seen.length = 0;
    for (const auth of [undefined, 'op:secret', `${proxy.username}:wrong`, `${proxy.username}:${proxy.password}x`, `${other.username}:${other.password}`]) {
      assert.equal(await request(proxy.server, 'GET', url(), auth), 407, `${auth}`);
      assert.equal(await request(proxy.server, 'CONNECT', authority(), auth), 407, `${auth}`);
    }
    assert.deepEqual(hits, []);
    assert.deepEqual(seen, []);
    const good = `${proxy.username}:${proxy.password}`;
    assert.equal(await request(proxy.server, 'GET', url(), good), 200);
    assert.equal(await request(proxy.server, 'CONNECT', authority(), good), 200);
    assert.deepEqual(hits, ['/x']);
    assert.deepEqual(seen, ['127.0.0.1 op', '127.0.0.1 op']);
  });

  test('without operator credentials there is nothing to borrow, and no challenge', async () => {
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    for (const launch of [{}, { proxy: { server: upstreamUrl } }]) {
      const { proxy } = await withEgressProxy(launch, true);
      assert.deepEqual(Object.keys(proxy), ['server']);
      assert.equal(await request(proxy.server, 'GET', url()), 200);
    }
  });

  test('Playwright answers the challenge, and images-first pages still load without operator credentials', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const doc = `http://127.0.0.1:${target.address().port}/doc`;
    const authed = await chromium.launch(await withEgressProxy({ proxy: { server: upstreamUrl, username: 'op', password: 'secret' } }, true));
    try {
      seen.length = 0;
      assert.equal((await (await authed.newPage()).goto(doc)).status(), 200);
      assert.ok(seen.includes('127.0.0.1 op'), JSON.stringify(seen));
    } finally {
      await authed.close();
    }
    // Chromium does not answer a proxy 407 for an image, so this needs an
    // unchallenged listener.
    const plain = await chromium.launch(await withEgressProxy({}, true));
    try {
      hits.length = 0;
      const page = await plain.newPage();
      await page.setContent(`<img src="http://localhost:${target.address().port}/first.gif">`, { waitUntil: 'networkidle' });
      assert.deepEqual(hits, ['/first.gif']);
    } finally {
      await plain.close();
    }
  });
});
