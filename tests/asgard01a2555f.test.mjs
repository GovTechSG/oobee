// Tests for the asgard 01a2555f scan fixes. Runs against dist/:
// `npm run build && npm test`. Browser tests are skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a2555f-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');
const { Server } = require('proxy-chain');

// pub.test stands in for a public host: the egress proxy resolves it to a
// documentation address, which (like the name) is redirected to 127.0.0.1.
const PUB_IP = '198.51.100.7';
const lookup = dns.promises.lookup;
dns.promises.lookup = (host, opts) =>
  host === 'pub.test' ? Promise.resolve([{ address: PUB_IP, family: 4 }]) : lookup(host, opts);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (o && typeof o === 'object' && (o.host === 'pub.test' || o.host === PUB_IP)) {
    o.host = '127.0.0.1';
    delete o.lookup;
  }
  return connect.apply(this, args);
};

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
const viaProxy = (proxy, target) =>
  new Promise(resolve => {
    const { hostname, port } = new URL(proxy.server);
    const auth = proxy.username ? { 'proxy-authorization': `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}` } : {};
    const req = http.request({ host: hostname, port, path: target, headers: { host: new URL(target).host, ...auth } });
    req.on('response', res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', () => resolve('error'));
    req.end();
  });

describe('01a2555f-asgard-0001: manual operator proxies are chained behind the egress proxy', () => {
  const hits = [];
  const seen = [];
  let target;
  let upstream;
  let upstreamUrl;
  before(async () => {
    target = await listen((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.end('SECRET');
    });
    upstream = new Server({
      host: '127.0.0.1',
      port: 0,
      prepareRequestFunction: ({ hostname, username, password }) => {
        seen.push(`${hostname} ${username}:${password}`);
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

  test('bypass list follows Chromium semantics', async () => {
    const { createBypassMatcher } = await load('crawlers/guards/egressProxy.js');
    const m = createBypassMatcher('intra.corp;.example.com,*.svc:8443 <local> 10.0.0.0/8 [fd00::]/8 https://x.test <-loopback>');
    assert.equal(m('intra.corp', 80), true);
    assert.equal(m('INTRA.corp', 80), true);
    assert.equal(m('a.intra.corp', 80), false);
    assert.equal(m('a.example.com', 443), true);
    assert.equal(m('api.svc', 8443), true);
    assert.equal(m('api.svc', 443), false);
    assert.equal(m('printer', 80), true);
    assert.equal(m('10.1.2.3', 80), true);
    assert.equal(m('11.1.2.3', 80), false);
    assert.equal(m('fd12::1', 80), true);
    assert.equal(m('x.test', 80), true);
    assert.equal(m('example.org', 80), false);
    assert.equal(createBypassMatcher('*')('anything.test', 1), true);
    assert.equal(createBypassMatcher(undefined)('anything', 1), false);
  });

  test('internal targets are refused before the operator proxy sees them; public ones go through it with credentials', async () => {
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const opts = await withEgressProxy({ proxy: { server: upstreamUrl, username: 'op', password: 'p@ss:w/rd' } }, false);
    assert.notEqual(opts.proxy.server, upstreamUrl);
    assert.notEqual(opts.proxy.username, 'op');
    const port = target.address().port;
    hits.length = 0;
    seen.length = 0;
    for (const h of ['127.0.0.1', 'localhost', '[::ffff:127.0.0.1]', '0.0.0.0']) {
      assert.notEqual(await viaProxy(opts.proxy, `http://${h}:${port}/internal`), 200, h);
    }
    assert.deepEqual(hits, []);
    assert.deepEqual(seen, []);
    assert.equal(await viaProxy(opts.proxy, `http://pub.test:${port}/public`), 200);
    assert.deepEqual(hits, ['GET /public']);
    assert.deepEqual(seen, [`${PUB_IP} op:p@ss:w/rd`]);
  });

  test('bypassed hosts connect directly and are still checked', async () => {
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const opts = await withEgressProxy({ proxy: { server: upstreamUrl, bypass: 'pub.test;127.0.0.1;localhost' } }, false);
    const port = target.address().port;
    hits.length = 0;
    seen.length = 0;
    assert.equal(await viaProxy(opts.proxy, `http://pub.test:${port}/direct`), 200);
    assert.notEqual(await viaProxy(opts.proxy, `http://127.0.0.1:${port}/internal`), 200);
    assert.notEqual(await viaProxy(opts.proxy, `http://localhost:${port}/internal`), 200);
    assert.deepEqual(hits, ['GET /direct']);
    assert.deepEqual(seen, []);
  });

  test("oobee's own tunnel and PAC configurations are left as they are", async () => {
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const { proxyInfoToResolution } = await load('proxyService.js');
    const tunnel = proxyInfoToResolution({ localTunnel: true, http: '127.0.0.1:1', username: 'u', password: 'p' });
    const launch = { proxy: tunnel.settings };
    assert.equal(await withEgressProxy(launch, false), launch);
    const pac = { args: ['--proxy-pac-url=http://corp/pac'] };
    assert.equal(await withEgressProxy(pac, false), pac);
  });

  test('sub-resource redirects to internal hosts are refused with an operator proxy', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const port = target.address().port;
    const site = await listen((req, res) => {
      if (req.url.startsWith('/r-')) {
        const host = req.url.includes('name') ? 'localhost' : '127.0.0.1';
        res.statusCode = 307;
        res.setHeader('location', `http://${host}:${port}/hop${req.url}`);
        return res.end();
      }
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><title>t</title><img src="/r-img"><img src="/r-img-name"><iframe src="/r-frame"></iframe>
<script>fetch('/r-post', { method: 'POST', mode: 'no-cors', body: 'confirm=1' }).catch(() => {});</script>`);
    });
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const browser = await chromium.launch(await withEgressProxy({ proxy: { server: upstreamUrl } }, false));
    try {
      hits.length = 0;
      seen.length = 0;
      const page = await browser.newPage();
      await page.goto(`http://pub.test:${site.address().port}/`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(500);
      assert.deepEqual(hits, []);
      assert.ok(seen.some(s => s.startsWith(`${PUB_IP} `)), 'page did not load through the operator proxy');
    } finally {
      await browser.close();
      site.close();
    }
  });
});

describe('01a2555f-asgard-0002: the scan duration bounds PDF downloads and veraPDF', () => {
  const { GotScrapingHttpClient } = require('crawlee');
  const requests = [];
  let server;
  let dir;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2555f-pdf-'));
    // Every PDF starts streaming and never finishes.
    server = await listen((req, res) => {
      requests.push(req.url);
      res.setHeader('content-type', 'application/pdf');
      res.write('%PDF-1.4\n');
    });
  });
  after(() => {
    server?.closeAllConnections();
    server?.close();
  });

  test('downloads still running at the deadline are cancelled, queued ones never start, and nothing is left on disk', async () => {
    const { handlePdfDownload, waitForPdfDownloads } = await load('crawlers/pdfScanFunc.js');
    const urlsCrawled = { scanned: [], userExcluded: [], error: [], invalid: [] };
    const pdfDownloads = [];
    const settled = [];
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      requests.length = 0;
      for (let i = 0; i < 6; i += 1) {
        handlePdfDownload(
          'tok',
          pdfDownloads,
          { url: `http://127.0.0.1:${server.address().port}/doc-${i}.pdf`, headers: {} },
          new GotScrapingHttpClient(),
          urlsCrawled,
          undefined,
          true,
          { onScanned: () => settled.push('scanned'), onNotScanned: () => settled.push('not') },
        );
      }
      const started = Date.now();
      await waitForPdfDownloads(pdfDownloads, Date.now() + 1000);
      assert.ok(Date.now() - started < 5000, `waited ${Date.now() - started}ms`);
      await new Promise(r => setTimeout(r, 300));
      assert.equal(requests.length, 4);
      assert.deepEqual(settled, Array(6).fill('not'));
      assert.deepEqual(urlsCrawled.error, []);
      assert.deepEqual(urlsCrawled.scanned, []);
      const pdfs = fs.readdirSync(path.join(dir, 'results', 'tok', 'pdfs'), { recursive: true }).filter(f => f.endsWith('.pdf'));
      assert.deepEqual(pdfs, []);
    } finally {
      process.chdir(cwd);
    }
  });

  test('veraPDF is killed at the deadline and skipped once it has passed', { skip: process.platform === 'win32' && 'POSIX launcher' }, async () => {
    const { runPdfScan, mapPdfScanResults } = await load('crawlers/pdfScanFunc.js');
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'a2555f-bin-'));
    const marker = path.join(bin, 'ran');
    fs.writeFileSync(path.join(bin, 'verapdf'), `#!/bin/sh\ntouch "${marker}"\nexec sleep 30\n`, { mode: 0o755 });
    const { PATH } = process.env;
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const started = Date.now();
      // Leaves time for the veraPDF lookup, which globs the install root.
      await runPdfScan('tok', Date.now() + 3000);
      assert.ok(fs.existsSync(marker), 'the test verapdf was not the one run');
      assert.ok(Date.now() - started < 10000, `veraPDF ran for ${Date.now() - started}ms`);
      assert.deepEqual(await mapPdfScanResults('tok', {}), []);
      fs.rmSync(marker);
      await runPdfScan('tok', Date.now() - 1);
      assert.equal(fs.existsSync(marker), false);
      assert.deepEqual(await mapPdfScanResults('tok', {}), []);
    } finally {
      process.env.PATH = PATH;
      process.chdir(cwd);
    }
  });

  test('crawlDomain and crawlSitemap pass the scan deadline to the PDF stage', () => {
    for (const f of ['crawlDomain.ts', 'crawlSitemap.ts']) {
      const src = fs.readFileSync(path.join(root, 'src', 'crawlers', f), 'utf8');
      assert.match(src, /const pdfDeadlineMs = scanDuration > 0 \? crawlStartTime \+ scanDuration \* 1000 : 0;/, f);
      assert.match(src, /await waitForPdfDownloads\(pdfDownloads, pdfDeadlineMs\);/, f);
      assert.match(src, /await runPdfScan\(randomToken, pdfDeadlineMs\);/, f);
    }
  });
});

describe('01a2555f-asgard-0003: operator credentials only ride on requests in-scope pages start', () => {
  const seen = [];
  let entry;
  let evil;
  let browser;
  let skip = false;
  before(async () => {
    if (!(await hasChromium())) {
      skip = 'no Playwright Chromium available';
      return;
    }
    const html = (res, body) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>t</title>${body}`);
    };
    // A different site (localhost vs 127.0.0.1), embedded by the entry page.
    evil = await listen((req, res) => {
      const e = `http://127.0.0.1:${entry.address().port}`;
      html(res, `<img src="${e}/x-img"><script>fetch("${e}/x-fetch", { method: "POST", mode: "no-cors", body: "a=1" }).catch(() => {});</script>
<form method="post" action="${e}/x-form"><input name="confirm" value="1"></form><script>setTimeout(() => document.forms[0].submit(), 300)</script>`);
    });
    entry = await listen((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push({ url: req.url, auth: req.headers.authorization ?? null, op: req.headers['x-op-token'] ?? null });
        if (req.url === '/page') {
          return html(res, `<img src="/own-img"><iframe src="/child"></iframe><iframe srcdoc="<img src='/srcdoc-img'>"></iframe>
<iframe src="http://localhost:${evil.address().port}/frame"></iframe><script>fetch("/own-fetch", { method: "POST", body: "a=1" })</script>`);
        }
        if (req.url === '/child') return html(res, '<img src="/child-img">');
        res.end('ok');
      });
    });
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    entry?.close();
    evil?.close();
  });

  test('a cross-site frame on an in-scope page gets no credentials; the page, its own frames and srcdoc frames do', async t => {
    if (skip) return t.skip(skip);
    const fns = await load('crawlers/commonCrawlerFunc.js');
    const entryOrigin = `http://127.0.0.1:${entry.address().port}`;
    const ctx = await browser.newContext();
    await fns.addAuthRouteHandler(ctx, `${entryOrigin}/`, 'Bearer SECRET');
    await fns.addScopedHeaderRoute(ctx, `${entryOrigin}/`, { 'X-Op-Token': 'op' }, 'site');
    seen.length = 0;
    const page = await ctx.newPage();
    await page.goto(`${entryOrigin}/page`);
    const expected = ['/page', '/own-img', '/own-fetch', '/child', '/child-img', '/srcdoc-img', '/x-img', '/x-fetch', '/x-form'];
    for (let i = 0; i < 50 && !expected.every(u => seen.some(s => s.url === u)); i += 1) {
      await page.waitForTimeout(100);
    }
    await ctx.close();
    const byUrl = Object.fromEntries(seen.map(s => [s.url, s]));
    assert.deepEqual(expected.filter(u => !byUrl[u]), [], JSON.stringify(seen));
    for (const u of expected) {
      const cross = u.startsWith('/x-');
      assert.equal(byUrl[u].auth, cross ? null : 'Bearer SECRET', `Authorization on ${u}`);
      assert.equal(byUrl[u].op, cross ? null : 'op', `operator header on ${u}`);
    }
  });
});
