// Tests for the asgard 01a25a5c scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a25a5c.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25a5c-storage-'));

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

describe('01a25a5c-asgard-0001: sub-resource redirect hops in PAC mode', () => {
  const setup = async opts => {
    const { addUrlGuardScript } = await load('crawlers/guards/urlGuard.js');
    let handler;
    addUrlGuardScript(
      { route: async (_p, h) => { handler = h; }, pages: () => [], on: () => {} },
      { refuseNavigation: url => url.includes('169.254.169.254'), ...opts },
    );
    await new Promise(r => setImmediate(r));
    return handler;
  };
  const makeRoute = respond => {
    const calls = { aborted: 0, fulfilled: 0, fallback: 0, fetched: [] };
    return {
      calls,
      route: {
        abort: async () => { calls.aborted += 1; },
        fulfill: async () => { calls.fulfilled += 1; },
        fallback: async () => { calls.fallback += 1; },
        fetch: async o => { calls.fetched.push(o.url); return respond(o.url); },
      },
    };
  };
  const request = url => ({
    url: () => url,
    method: () => 'GET',
    postDataBuffer: () => null,
    isNavigationRequest: () => false,
  });
  const resp = (status, headers = {}) => ({ status: () => status, headers: () => headers, dispose: async () => {} });

  test('a redirect hop to a metadata address is aborted', async () => {
    const handler = await setup({ checkSubresourceHops: true });
    const { calls, route } = makeRoute(u =>
      u === 'https://public.example/r' ? resp(302, { location: 'http://169.254.169.254/latest/' }) : resp(200));
    await handler(route, request('https://public.example/r'));
    assert.equal(calls.aborted, 1);
    assert.equal(calls.fulfilled, 0);
    assert.deepEqual(calls.fetched, ['https://public.example/r']);
  });

  test('an allowed redirect chain is followed and fulfilled', async () => {
    const handler = await setup({ checkSubresourceHops: true });
    const { calls, route } = makeRoute(u =>
      u === 'https://public.example/r' ? resp(302, { location: '/final' }) : resp(200));
    await handler(route, request('https://public.example/r'));
    assert.equal(calls.fulfilled, 1);
    assert.equal(calls.aborted, 0);
  });

  test('without PAC mode the cheap route.fallback path is kept', async () => {
    const handler = await setup({ checkSubresourceHops: false });
    const { calls, route } = makeRoute(() => resp(200));
    await handler(route, request('https://public.example/a.js'));
    assert.equal(calls.fallback, 1);
    assert.equal(calls.fetched.length, 0);
  });

  test('withEgressProxy records PAC mode', async () => {
    const eg = await load('crawlers/guards/egressProxy.js');
    eg.resetPacModeForTests();
    assert.equal(eg.isPacModeWithoutEgressProxy(), false);
    const opts = { args: ['--proxy-pac-url=http://pac.example/p.pac'] };
    assert.equal(await eg.withEgressProxy(opts, false), opts);
    assert.equal(eg.isPacModeWithoutEgressProxy(), true);
    eg.resetPacModeForTests();
  });
});

describe('01a25a5c-asgard-0002: PDF redirect hops use the guarded ALPN probe', () => {
  test('beforeRedirect re-installs resolveProtocol', async () => {
    const { createPdfEgressGuards } = await load('crawlers/pdfScanFunc.js');
    const { hooks } = createPdfEgressGuards(false);
    assert.equal(hooks.beforeRedirect?.length, 1);
    const options = {};
    hooks.beforeRedirect[0](options);
    assert.equal(typeof options.resolveProtocol, 'function');
  });
});

describe('01a25a5c-asgard-0003: robots.txt Sitemap: directives are bounded', () => {
  let site;
  let origin;
  let robotsTxt = '';
  let dataDir;
  before(async () => {
    site = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end(req.url === '/robots.txt' ? robotsTxt : 'ok');
    });
    await new Promise(r => site.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${site.address().port}`;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25a5c-robots-'));
  });
  after(() => site?.close());

  test('caps, dedups and keeps only http(s) entries', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { getSitemapsFromRobotsTxt } = await load('constants/common.js');
    const lines = [];
    for (let i = 0; i < 500; i += 1) lines.push(`Sitemap: https://example.com/s${i}.xml`);
    lines.push('Sitemap: https://example.com/s0.xml', 'Sitemap: ftp://example.com/x.xml');
    robotsTxt = lines.join('\n');
    const result = await getSitemapsFromRobotsTxt(`${origin}/`, 'chromium', dataDir, {});
    assert.equal(result.length, 50);
    assert.equal(new Set(result).size, 50);
  });

  test('drops duplicates and non-http(s) entries below the cap', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { getSitemapsFromRobotsTxt } = await load('constants/common.js');
    robotsTxt = [
      'Sitemap: https://example.com/a.xml',
      'Sitemap: https://example.com/a.xml',
      'Sitemap: file:///etc/passwd',
      'Sitemap: http://example.com/b.xml',
    ].join('\n');
    const result = await getSitemapsFromRobotsTxt(`${origin}/`, 'chromium', dataDir, {});
    assert.deepEqual(result, ['https://example.com/a.xml', 'http://example.com/b.xml']);
  });

  test('the intelligent crawl shares one scanned-sitemaps set', () => {
    const read = f => fs.readFileSync(path.join(root, 'dist', 'crawlers', f), 'utf8');
    assert.match(read('crawlIntelligentSitemap.js'), /scannedSitemapsFromIntelligent:\s*sharedScannedSitemaps/);
    assert.match(read('crawlSitemap.js'), /scannedSitemapsFromIntelligent/);
  });
});

describe('01a25a5c-asgard-0004: scanDuration is enforced by a timer in crawlDomain', () => {
  test('a deadline timer exists and failedRequestHandler checks the duration', () => {
    const src = fs.readFileSync(path.join(root, 'dist', 'crawlers', 'crawlDomain.js'), 'utf8');
    assert.match(src, /clearTimeout\(deadlineTimer\)/);
    const failed = src.slice(src.indexOf('failedRequestHandler:'));
    assert.match(failed.slice(0, 1500), /scanDuration > 0 && Date\.now\(\) - crawlStartTime > scanDuration \* 1000/);
  });
});

describe('01a25a5c-asgard-0005: oobeeAiHtmlETL attribute regex is linear', () => {
  test('a long attribute-name run finishes quickly', async () => {
    const { oobeeAiHtmlETL } = await load('constants/oobeeAi.js');
    const start = Date.now();
    oobeeAiHtmlETL(`<div ${'a'.repeat(60000)}>x</div>`);
    assert.ok(Date.now() - start < 1000, `took ${Date.now() - start}ms`);
  });
});

describe('01a25a5c-asgard-0006: no C:\\data / C:\\opt zips on Windows', () => {
  test('findPrePopulatedSource does not probe /data or /opt on win32', async () => {
    const { findPrePopulatedSource } = await load('safeBrowsingProfile.js');
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const realExists = fs.existsSync;
    const probed = [];
    fs.existsSync = p => {
      probed.push(String(p));
      return realExists(p);
    };
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await findPrePopulatedSource().catch(() => null);
    } finally {
      Object.defineProperty(process, 'platform', original);
      fs.existsSync = realExists;
    }
    assert.deepEqual(probed.filter(p => /^[/\\](data|opt)[/\\]/.test(p)), []);
  });
});

