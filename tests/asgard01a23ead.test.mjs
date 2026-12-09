// Tests for the asgard 01a23ead scan fixes. Runs against dist/:
// `npm run build && npm test`. Skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ead-storage-'));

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

// Each crawl gets a fresh process: Crawlee caches its dataset and queue globally.
const crawlWorker = `
  import path from 'node:path';
  import { pathToFileURL } from 'node:url';
  const config = JSON.parse(process.env.OOBEE_EAD_CASE);
  const load = p => import(pathToFileURL(path.resolve('dist', p)).href);
  const { default: constants, FileTypes } = await load('constants/constants.js');
  const { default: crawlSitemap } = await load('crawlers/crawlSitemap.js');
  const { default: crawlDomain } = await load('crawlers/crawlDomain.js');
  constants.exportDirectory = path.join(config.dir, 'results');
  process.env.CRAWLEE_STORAGE_DIR = constants.exportDirectory;
  const common = {
    randomToken: 'ead-test', host: '',
    viewportSettings: { playwrightDeviceDetailsObject: { viewport: { width: 1280, height: 720 } } },
    maxRequestsPerCrawl: 5, browser: 'chromium',
    userDataDirectory: path.join(config.dir, 'profile'), specifiedMaxConcurrency: 1,
    fileTypes: FileTypes.HtmlOnly, blacklistedPatterns: [],
    includeScreenshots: false, extraHTTPHeaders: config.headers,
  };
  if (config.sitemapBody) {
    // Remote sitemaps on loopback are refused, so list the pages from a file.
    const sitemap = path.join(config.dir, 'sitemap.xml');
    (await import('node:fs')).writeFileSync(sitemap, config.sitemapBody);
    await crawlSitemap({ ...common, sitemapUrl: sitemap, userUrl: config.url, crawledFromLocalFile: true });
  }
  else await crawlDomain({ ...common, url: config.url, safeMode: true });
  process.exit(0);
`;

const runCrawl = async config => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-ead-'));
  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', crawlWorker], {
      cwd: root,
      env: {
        ...process.env,
        CRAWLEE_HEADLESS: '1',
        ...config.env,
        OOBEE_EAD_CASE: JSON.stringify({ ...config, dir }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    const code = await new Promise(r => child.on('exit', r));
    assert.equal(code, 0, output.slice(-2000));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('01a23ead-asgard-0001/0002 Authorization stays on the entry origin', () => {
  let skip = false;
  let entry;
  let third;
  let entryBase;
  let thirdBase;
  const seen = [];
  before(async () => {
    if (!(await hasChromium())) {
      skip = 'no Playwright Chromium available';
      return;
    }
    third = await listen((req, res) => {
      seen.push(['third', req.url, req.headers.authorization || null, req.headers['x-team'] || null]);
      res.end('x');
    });
    // Different origin (host differs), same machine.
    thirdBase = `http://localhost:${third.address().port}`;
    entry = await listen((req, res) => {
      seen.push(['entry', req.url, req.headers.authorization || null, req.headers['x-team'] || null]);
      if (req.url === '/' || req.url === '/two') {
        res.setHeader('content-type', 'text/html');
        return res.end(`<!doctype html><html lang="en"><title>t</title><main><h1>Page</h1>
<img src="${thirdBase}/img${req.url}" alt="x"><img src="/same.png" alt="y">
<a href="/two">two</a></main></html>`);
      }
      res.end('ok');
    });
    entryBase = `http://127.0.0.1:${entry.address().port}`;
  });
  after(() => {
    entry?.close();
    third?.close();
  });

  for (const [mode, legacy] of [['crawlDomain', false], ['crawlSitemap', false], ['crawlDomain', true]]) {
    const label = legacy ? ' (OOBEE_UNSCOPED_OPERATOR_HEADERS=1)' : '';
    test(`${mode}${label}: third-party sub-resources never receive Authorization`, async t => {
      if (skip) return t.skip(skip);
      seen.length = 0;
      await runCrawl({
        url: `${entryBase}/`,
        env: legacy ? { OOBEE_UNSCOPED_OPERATOR_HEADERS: '1' } : {},
        ...(mode === 'crawlSitemap' && {
          sitemapBody: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${entryBase}/</loc></url><url><loc>${entryBase}/two</loc></url></urlset>`,
        }),
        headers: { Authorization: 'Bearer T', 'X-Team': 'a11y' },
      });
      const entryPages = seen.filter(([who, u]) => who === 'entry' && (u === '/' || u === '/two'));
      assert.ok(entryPages.length > 0, JSON.stringify(seen));
      assert.ok(entryPages.every(([, , auth]) => auth === 'Bearer T'), JSON.stringify(seen));
      assert.ok(
        seen.some(([who, u, auth]) => who === 'entry' && u === '/same.png' && auth === 'Bearer T'),
        JSON.stringify(seen),
      );
      const thirdHits = seen.filter(([who]) => who === 'third');
      assert.ok(thirdHits.length > 0, JSON.stringify(seen));
      assert.deepEqual(thirdHits.filter(([, , auth]) => auth), [], JSON.stringify(seen));
      // Other operator headers keep their scope rules: site-scoped by default,
      // everywhere in legacy mode.
      assert.ok(entryPages.every(([, , , team]) => team === 'a11y'), JSON.stringify(seen));
      assert.equal(thirdHits.every(([, , , team]) => team === 'a11y'), legacy, JSON.stringify(seen));
    });
  }
});

describe('01a23ead-asgard-0003 rule ids cannot inject report markup', async () => {
  const { filterAxeResults } = await load('crawlers/commonCrawlerFunc.js');
  const payload = 'x"><img src=x onerror=alert(1)>';
  const node = html => ({ html, target: ['/html/body/img'], impact: 'serious', failureSummary: 'Fix:\n  thing' });
  const item = id => ({ id, help: 'h', helpUrl: 'u', tags: ['wcag2a'], nodes: [node('<img>')] });

  test('filterAxeResults drops rule ids that are not axe-shaped', () => {
    const r = filterAxeResults({
      url: 'http://t.test/',
      violations: [item(payload), item('image-alt'), item('constructor'), item({ toString: () => 'x' })],
      incomplete: [item(payload)],
      passes: [item(payload), item('html-has-lang'), item('__proto__')],
    }, 't');
    assert.deepEqual(Object.keys(r.mustFix.rules).sort(), ['constructor', 'image-alt']);
    assert.equal(r.mustFix.rules.constructor.totalItems, 1);
    assert.deepEqual(Object.keys(r.needsReview.rules), []);
    assert.ok(Object.prototype.hasOwnProperty.call(r.passed.rules, 'html-has-lang'));
    assert.ok(!JSON.stringify(r).includes('onerror'));
  });

  test('report templates build DOM ids and onClick args through the sanitisers', () => {
    const ejs = path.join(root, 'src', 'static', 'ejs', 'partials', 'scripts');
    const utils = fs.readFileSync(path.join(ejs, 'utils.ejs'), 'utf8');
    const body = utils.match(/function toSafeDomId\(value\) \{([\s\S]*?)\n  \}/)[1];
    // eslint-disable-next-line no-new-func
    const toSafeDomId = new Function('value', body);
    assert.equal(toSafeDomId(payload), 'x___img_src_x_onerror_alert_1__');
    assert.equal(toSafeDomId('pdf-ua1-7.1-3'), 'pdf-ua1-7_1-3');
    const files = ['categorySummary.ejs', 'ruleModal/itemCardRenderer.ejs', 'ruleModal/pageAccordionBuilder.ejs'];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ejs, ...f.split('/')), 'utf8');
      assert.doesNotMatch(src, /`\$\{(?:rule|ruleInCategory)\.rule\}-/, f);
      assert.doesNotMatch(src, /'\$\{ruleInCategory\.rule\}'/, f);
    }
  });
});

describe('01a23ead-asgard-0004 redirect hops cannot reach refused hosts', () => {
  let skip = false;
  let target;
  let entry;
  let entryBase;
  let targetPort;
  const hits = [];
  before(async () => {
    if (!(await hasChromium())) {
      skip = 'no Playwright Chromium available';
      return;
    }
    target = await listen((req, res) => {
      hits.push(`${req.headers.host}${req.url}`);
      res.end('SECRET');
    });
    targetPort = target.address().port;
    entry = await listen((req, res) => {
      if (req.url.startsWith('/r')) {
        res.statusCode = 302;
        res.setHeader('location', `http://0.0.0.0:${targetPort}/hop${req.url}`);
        return res.end();
      }
      if (req.url !== '/') {
        res.statusCode = 404;
        return res.end();
      }
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html lang="en"><title>t</title><main><h1>Page</h1>
<img src="/r-img" alt="x"><iframe title="f" src="/r-frame"></iframe>
<script>fetch('/r-fetch', { mode: 'no-cors' }).catch(() => {});</script></main></html>`);
    });
    entryBase = `http://127.0.0.1:${entry.address().port}`;
  });
  after(() => {
    entry?.close();
    target?.close();
  });

  for (const mode of ['crawlDomain', 'crawlSitemap']) {
    test(`${mode}: sub-resource redirects to 0.0.0.0 are not followed`, async t => {
      if (skip) return t.skip(skip);
      hits.length = 0;
      await runCrawl({
        url: `${entryBase}/`,
        ...(mode === 'crawlSitemap' && {
          sitemapBody: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${entryBase}/</loc></url></urlset>`,
        }),
        headers: {},
      });
      assert.deepEqual(hits, []);
    });
  }

  test('the egress proxy refuses loopback for public entries, including names that resolve there', async t => {
    if (skip) return t.skip(skip);
    const { getEgressProxy, withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const viaProxy = (proxy, target, method = 'GET') => new Promise(resolve => {
      const { hostname, port } = new URL(proxy.server);
      const t = new URL(target);
      const auth = proxy.username ? { 'proxy-authorization': `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}` } : {};
      const req = http.request({ host: hostname, port, method, path: method === 'CONNECT' ? t.host : target, headers: { host: t.host, ...auth } });
      req.on('connect', res => { res.socket?.destroy?.(); resolve(res.statusCode); });
      req.on('response', res => { res.resume(); resolve(res.statusCode); });
      req.on('error', () => resolve('error'));
      req.end();
    });
    const targets = ['127.0.0.1', 'localhost', '[::ffff:127.0.0.1]', '0.0.0.0'].map(h => `http://${h}:${targetPort}/via`);
    hits.length = 0;
    const pub = await getEgressProxy(false);
    for (const u of targets) {
      assert.notEqual(await viaProxy(pub, u), 200, u);
      assert.notEqual(await viaProxy(pub, u, 'CONNECT'), 200, u);
    }
    assert.deepEqual(hits, []);
    const internal = await getEgressProxy(true);
    assert.equal(await viaProxy(internal, targets[0]), 200);
    assert.notEqual(await viaProxy(internal, targets[3]), 200);
    assert.deepEqual(hits, ['127.0.0.1:' + targetPort + '/via']);
    assert.match((await withEgressProxy({}, false)).proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
    const manual = { proxy: { server: 'http://corp:3128' } };
    assert.match((await withEgressProxy(manual, false)).proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
    const pac = { args: ['--proxy-pac-url=http://corp/pac'] };
    assert.equal(await withEgressProxy(pac, false), pac);
  });
});

describe('01a23ead-asgard-0008 crawlSitemap refuses sub-resources to refused hosts', () => {
  let skip = false;
  let target;
  let entry;
  let operatorProxy;
  const hits = [];
  const forwarded = [];
  before(async () => {
    if (!(await hasChromium())) {
      skip = 'no Playwright Chromium available';
      return;
    }
    target = await listen((req, res) => {
      hits.push(`${req.headers.host}${req.url}`);
      res.end('SECRET');
    });
    const t = `http://0.0.0.0:${target.address().port}`;
    entry = await listen((req, res) => {
      if (req.url !== '/') {
        res.statusCode = 404;
        return res.end();
      }
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html lang="en"><title>t</title><main><h1>Page</h1>
<img src="${t}/img" alt="x"><script>fetch('${t}/fetch', { mode: 'no-cors' }).catch(() => {});</script></main></html>`);
    });
    // An unguarded operator proxy: the egress proxy steps aside, so only the route guard applies.
    const { Server, RequestError } = require('proxy-chain');
    operatorProxy = new Server({ host: '127.0.0.1', port: 0, prepareRequestFunction: ({ hostname }) => {
      forwarded.push(hostname);
      // Keep browser background traffic off the network.
      if (hostname !== '127.0.0.1' && hostname !== '0.0.0.0') throw new RequestError('test proxy', 403);
      return {};
    } });
    await operatorProxy.listen();
  });
  after(async () => {
    await operatorProxy?.close(true);
    for (const s of [entry, target]) {
      s?.closeAllConnections();
      s?.close();
    }
  });

  test('direct img/fetch to 0.0.0.0 are aborted behind an operator proxy', async t => {
    if (skip) return t.skip(skip);
    const entryBase = `http://127.0.0.1:${entry.address().port}`;
    const proxy = `http://127.0.0.1:${operatorProxy.port}`;
    await runCrawl({
      url: `${entryBase}/`,
      env: { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: '', no_proxy: '' },
      sitemapBody: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${entryBase}/</loc></url></urlset>`,
      headers: {},
    });
    assert.ok(forwarded.includes('127.0.0.1'), `operator proxy unused: ${JSON.stringify(forwarded)}`);
    assert.deepEqual(hits, []);
  });
});

describe('01a23ead-asgard-0006 client scanner telemetry never touches the host page Sentry', () => {
  let skip = false;
  let dir;
  let bundle;
  let site;
  // Same shape as the CDN bundle: merges its API into any existing window.Sentry.
  const stubSdk = `var Sentry=function(t){t=window.Sentry||{};var log=window.top.__oobeeSdkCalls;
t.init=function(o){log.push(['init',o.dsn,o.defaultIntegrations,window===window.top])};
t.setUser=function(u){log.push(['setUser',u])};
t.captureEvent=function(e){log.push(['event',e.message,e.tags])};
t.flush=function(){return Promise.resolve(true)};return t}({});`;
  before(async () => {
    if (!(await hasChromium())) {
      skip = 'no Playwright Chromium available';
      return;
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-ead6-'));
    const out = path.join(dir, 'scanner.js');
    const { createHash } = await import('node:crypto');
    const sri = `sha384-${createHash('sha384').update(stubSdk).digest('base64')}`;
    const r = spawn(process.execPath, [path.join(root, 'dist', 'generateOobeeClientScanner.js'), out], {
      env: { ...process.env, OOBEE_SENTRY_SDK_SRI: sri, OOBEE_CLIENT_SENTRY_DSN: 'https://k@o1.ingest.sentry.io/1' },
      stdio: 'ignore',
    });
    assert.equal(await new Promise(res => r.on('exit', res)), 0);
    bundle = fs.readFileSync(out, 'utf8');
    site = await listen((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html lang="en"><title>t</title><body><main><h1>Host</h1><img src="data:," ></main>
<script>window.__oobeeSdkCalls = []; window.__hostCalls = [];
window.Sentry = { init: function () { __hostCalls.push('init'); }, captureException: function () { __hostCalls.push('capture'); } };
window.__hostSentry = window.Sentry; window.__hostKeys = Object.keys(window.Sentry).join();</script></body></html>`);
    });
  });
  after(() => {
    site?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('telemetry is still captured, in an isolated SDK, across repeated scans', async t => {
    if (skip) return t.skip(skip);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.route('https://browser.sentry-cdn.com/**', route => route.fulfill({
        contentType: 'application/javascript',
        headers: { 'access-control-allow-origin': '*' },
        body: stubSdk,
      }));
      await page.goto(`http://127.0.0.1:${site.address().port}/q?token=secret#x`);
      await page.addScriptTag({ content: bundle });
      const scan = () => page.evaluate(async () => {
        const r = await window.oobee.scan({ userInfo: { email: 'a@b.c', name: 'N' } });
        return r.mustFix.totalItems;
      });
      assert.ok((await scan()) > 0);
      await page.waitForFunction(() => window.__oobeeSdkCalls.some(c => c[0] === 'event'));
      assert.ok((await scan()) > 0);
      await page.waitForFunction(() => window.__oobeeSdkCalls.filter(c => c[0] === 'event').length === 2);
      const state = await page.evaluate(() => ({
        calls: window.__oobeeSdkCalls,
        hostCalls: window.__hostCalls,
        sameObject: window.Sentry === window.__hostSentry,
        hostKeys: Object.keys(window.Sentry).join() === window.__hostKeys,
      }));
      assert.deepEqual(state.hostCalls, []);
      assert.ok(state.sameObject && state.hostKeys, 'host window.Sentry was modified');
      const inits = state.calls.filter(c => c[0] === 'init');
      assert.deepEqual(inits, [['init', 'https://k@o1.ingest.sentry.io/1', false, false]]);
      assert.deepEqual(state.calls.find(c => c[0] === 'setUser')[1], { email: 'a@b.c', username: 'N' });
      const [, message, tags] = state.calls.find(c => c[0] === 'event');
      assert.equal(message, 'Accessibility Scan Page');
      assert.equal(tags.entryUrl, `http://127.0.0.1:${site.address().port}/q`);
      assert.equal(tags.event_type, 'accessibility_scan');
      assert.ok(Number(tags['WCAG-MustFix-Occurrences']) > 0);
    } finally {
      await browser.close();
    }
  });
});

describe('01a23ead-asgard-0007 dot-only randomToken cannot select the results root', async () => {
  const { default: constants } = await load('constants/constants.js');
  const { getStoragePath } = await load('utils.js');
  const { scanCustomFlow } = await load('crawlers/scanCustomFlow.js');

  test('getStoragePath and scanCustomFlow reject ".", ".." and "..."', () => {
    const saved = constants.exportDirectory;
    constants.exportDirectory = undefined;
    try {
      for (const token of ['.', '..', '...']) {
        assert.throws(() => getStoragePath(token), /unsafe randomToken/, token);
        assert.throws(
          () => scanCustomFlow({ url: 'http://pub.test/', randomToken: token }),
          /Invalid randomToken/,
          token,
        );
      }
    } finally {
      constants.exportDirectory = saved;
    }
  });
});

// Internal sitemap URLs are refused up front, so the worker makes `pub.test`
// (unresolvable, hence "public" to the pre-checks) reach a loopback server.
const robotsSitemapWorker = `
  import net from 'node:net';
  import path from 'node:path';
  import { pathToFileURL } from 'node:url';
  const { port, dir } = JSON.parse(process.env.OOBEE_EAD_CASE);
  const load = p => import(pathToFileURL(path.resolve('dist', p)).href);
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const o = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (o && typeof o === 'object' && o.host === 'pub.test') { o.host = '127.0.0.1'; delete o.lookup; }
    return connect.apply(this, args);
  };
  const { default: constants } = await load('constants/constants.js');
  const common = await load('constants/common.js');
  const rules = '--host-resolver-rules=MAP pub.test 127.0.0.1';
  const launcher = constants.launcher;
  constants.launcher = {
    launch: o => launcher.launch({ ...o, args: [...(o.args || []), rules] }),
    launchPersistentContext: (d, o) => launcher.launchPersistentContext(d, { ...o, args: [...(o.args || []), rules] }),
  };
  const base = 'http://pub.test:' + port;
  const sitemaps = await common.getSitemapsFromRobotsTxt(base + '/', 'chromium', dir, {});
  const links = await common.getLinksFromSitemap(base + '/sitemap.xml', 10, 'chromium', dir, base + '/', false, {});
  console.log('RESULT' + JSON.stringify({ sitemaps, links: links.map(l => l.url ?? l) }));
  process.exit(0);
`;

describe('01a23ead-asgard-0005 robots.txt and sitemap fetches cannot load refused hosts', () => {
  let skip = false;
  let target;
  let pub;
  const hits = [];
  before(async () => {
    if (!(await hasChromium())) {
      skip = 'no Playwright Chromium available';
      return;
    }
    target = await listen((req, res) => {
      hits.push(`${req.headers.host}${req.url}`);
      res.end('SECRET');
    });
    const targetPort = target.address().port;
    pub = await listen((req, res) => {
      if (req.url.startsWith('/x-')) {
        res.statusCode = 302;
        res.setHeader('location', `http://0.0.0.0:${targetPort}/hop${req.url}`);
        return res.end();
      }
      const base = `http://pub.test:${pub.address().port}`;
      const bait = n => `<img src="/x-${n}-img"><iframe src="/x-${n}-frame"></iframe>`
        + `<script>fetch('/x-${n}-fetch', { mode: 'no-cors' }).catch(() => {})</script>`;
      res.setHeader('content-type', 'text/html');
      if (req.url === '/robots.txt') {
        return res.end(`<html><body>${bait('robots')}<pre>User-agent: *\nSitemap: ${base}/sitemap.xml\n</pre></body></html>`);
      }
      if (req.url === '/sitemap.xml') {
        return res.end(`<urlset><url><loc>${base}/page</loc></url></urlset>${bait('sitemap')}`);
      }
      res.statusCode = 404;
      res.end();
    });
  });
  after(() => {
    pub?.close();
    target?.close();
  });

  test('sub-resources and scripts in the fetched body never reach 0.0.0.0, parsing still works', async t => {
    if (skip) return t.skip(skip);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-ead5-'));
    try {
      const child = spawn(process.execPath, ['--input-type=module', '-e', robotsSitemapWorker], {
        cwd: root,
        env: { ...process.env, CRAWLEE_HEADLESS: '1', OOBEE_EAD_CASE: JSON.stringify({ port: pub.address().port, dir }) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', d => { output += d; });
      child.stderr.on('data', d => { output += d; });
      assert.equal(await new Promise(r => child.on('exit', r)), 0, output.slice(-2000));
      const base = `http://pub.test:${pub.address().port}`;
      assert.deepEqual(JSON.parse(output.match(/RESULT(.*)/)[1]), {
        sitemaps: [`${base}/sitemap.xml`],
        links: [`${base}/page`],
      });
      assert.deepEqual(hits, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('01a23ead-asgard-0009 PDF ALPN probe honours the egress lookup', () => {
  let srv;
  let conns = 0;
  let createPdfEgressGuards;
  let client;
  before(async () => {
    ({ createPdfEgressGuards } = await load('crawlers/pdfScanFunc.js'));
    const { GotScrapingHttpClient } = require('@crawlee/core');
    client = new GotScrapingHttpClient();
    const net = await import('node:net');
    srv = net.createServer(s => {
      conns += 1;
      s.destroy();
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
  });
  after(() => srv.close());

  const fetchPdf = entryIsInternal => {
    const g = createPdfEgressGuards(entryIsInternal);
    return client.stream({
      url: `https://localhost:${srv.address().port}/x.pdf`,
      method: 'GET',
      dnsLookup: g.dnsLookup,
      followRedirect: g.followRedirect,
      hooks: g.hooks,
    });
  };

  test('public entry: https PDF on a refused host opens no socket', async () => {
    conns = 0;
    await assert.rejects(fetchPdf(false), e =>
      [e.code, e.cause?.code].includes('EOOBEE_REFUSED_ADDR') || /internal\/metadata/.test(e.message));
    assert.equal(conns, 0);
  });

  test('internal entry: the probe still dials the allowed host', async () => {
    conns = 0;
    await assert.rejects(fetchPdf(true));
    assert.ok(conns >= 1);
  });
});

const sbWorker = `
  import fs from 'node:fs';
  import path from 'node:path';
  import { pathToFileURL } from 'node:url';
  const { findPrePopulatedSource } = await import(pathToFileURL(path.resolve('dist/safeBrowsingProfile.js')).href);
  const src = await findPrePopulatedSource();
  let content = null;
  let files = null;
  if (src) {
    files = fs.readdirSync(src.dir);
    // Swap the source after the check, as a co-tenant on the parent dir could.
    const db = process.env.SB_PREPOPULATED_DIR;
    fs.renameSync(db, db + '-moved');
    fs.mkdirSync(db);
    fs.writeFileSync(path.join(db, 'UrlMalware.store.4_1'), 'planted');
    content = fs.readFileSync(path.join(src.dir, 'UrlMalware.store.4_1'), 'utf8');
    if (src.cleanup) fs.rmSync(src.cleanup, { recursive: true, force: true });
  }
  process.stdout.write(JSON.stringify({ found: Boolean(src), content, files }));
`;

describe('01a23ead-asgard-0010 pre-populated Safe Browsing dir is snapshotted, not re-read', { skip: process.platform === 'win32' }, () => {
  const run = (setup) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-sb-')));
    try {
      const shared = path.join(dir, 'shared');
      const db = path.join(shared, 'sb');
      fs.mkdirSync(db, { recursive: true });
      fs.writeFileSync(path.join(db, 'UrlMalware.store.4_1'), 'trusted');
      fs.symlinkSync('/etc/hosts', path.join(db, 'UrlSoceng.store.4_1'));
      setup?.(shared);
      const home = path.join(dir, 'home');
      fs.mkdirSync(home);
      fs.mkdirSync(path.join(dir, 'profile'));
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', sbWorker], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          SB_PROFILE_DIR: path.join(dir, 'profile'),
          SB_PREPOPULATED_DIR: db,
          SB_PREPOPULATED_ZIP: path.join(dir, 'none.zip'),
        },
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout.trim().split('\n').pop());
    } finally {
      fs.chmodSync(path.join(dir, 'shared'), 0o755);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test('trusted dir: the copied DB is the bytes that were checked', () => {
    assert.deepEqual(run(), { found: true, content: 'trusted', files: ['UrlMalware.store.4_1'] });
  });

  test('group-writable parent: the dir is rejected', () => {
    const r = run(shared => fs.chmodSync(shared, 0o775));
    assert.equal(r.found, false);
  });
});
