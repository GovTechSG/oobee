// Tests for the asgard 01a25de4 scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a25de4.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25de4-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const readDist = f => fs.readFileSync(path.join(root, 'dist', 'crawlers', f), 'utf8');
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

describe('01a25de4-asgard-0001: no relative node_modules/.bin on the PowerShell PATH', () => {
  test('only absolute entries are added', () => {
    const ps = fs.readFileSync(path.join(root, 'scripts', 'oobee_shell_ps.ps1'), 'utf8');
    const pathLines = ps.split('\n').filter(l => /\$env:Path\s*=/.test(l));
    assert.ok(pathLines.length > 0);
    for (const line of pathLines) {
      assert.doesNotMatch(line, /(^|[;"])\.[\\/]/, line);
      assert.doesNotMatch(line, /\.\/node_modules/, line);
    }
    assert.match(ps, /\$path_to_oobee\\node_modules\\\.bin/);
  });
});

describe('01a25de4-asgard-0002: Cookie is not carried from https to http on a PDF redirect', () => {
  test('beforeRedirect drops Cookie on a downgrade only', async () => {
    const { createPdfEgressGuards } = await load('crawlers/pdfScanFunc.js');
    const { hooks } = createPdfEgressGuards(false);
    const hook = hooks.beforeRedirect[0];

    const down = { url: new URL('http://host.example/b.pdf'), headers: { Cookie: 'sid=1', accept: 'x' } };
    hook(down, { url: 'https://host.example/a.pdf' });
    assert.deepEqual(down.headers, { accept: 'x' });

    const lower = { url: new URL('http://host.example/b.pdf'), headers: { cookie: 'sid=1' } };
    hook(lower, { url: 'https://host.example/a.pdf' });
    assert.deepEqual(lower.headers, {});

    const same = { url: new URL('https://host.example/b.pdf'), headers: { Cookie: 'sid=1' } };
    hook(same, { url: 'https://host.example/a.pdf' });
    assert.equal(same.headers.Cookie, 'sid=1');

    const plain = { url: new URL('http://host.example/b.pdf'), headers: { Cookie: 'sid=1' } };
    hook(plain, { url: 'http://host.example/a.pdf' });
    assert.equal(plain.headers.Cookie, 'sid=1');
  });
  test('the ALPN probe is still installed on redirect hops', async () => {
    const { createPdfEgressGuards } = await load('crawlers/pdfScanFunc.js');
    const { hooks } = createPdfEgressGuards(false);
    const o = { url: new URL('https://h.example/'), headers: {} };
    hooks.beforeRedirect[0](o, { url: 'https://h.example/a' });
    assert.equal(typeof o.resolveProtocol, 'function');
  });
});

describe('01a25de4-asgard-0004: operator exclusions apply to sitemap-listed URLs', () => {
  test('crawlSitemap filters the list, the loaded URL and enqueued links', () => {
    const src = readDist('crawlSitemap.js');
    assert.ok((src.match(/isExcludedByOperator\(/g) || []).length >= 4);
    assert.match(src, /notScannedSources\.filter\(/);
    assert.doesNotMatch(src, /isRedirected && blacklistedPatterns && isSkippedUrl/);
  });
});

describe('01a25de4-asgard-0003: page-initiated top-level navigations carry no operator credentials', async () => {
  const skip = !(await hasChromium());
  let fns;
  let seen;
  let entry;
  let other;
  let entryOrigin;
  let otherOrigin;
  let browser;

  before(async () => {
    if (skip) return;
    fns = await load('crawlers/commonCrawlerFunc.js');
    seen = [];
    // "other" is reached as localhost, a different site from the 127.0.0.1 entry.
    other = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<p>off-site</p>');
    });
    otherOrigin = `http://localhost:${other.address().port}`;
    entry = await listen((req, res) => {
      seen.push({ url: req.url, method: req.method, auth: req.headers.authorization || null });
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<p>entry</p>');
    });
    entryOrigin = `http://127.0.0.1:${entry.address().port}`;
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    entry?.close();
    other?.close();
  });

  const ctxWithCredentials = async () => {
    const ctx = await browser.newContext();
    await fns.addAuthRouteHandler(ctx, `${entryOrigin}/`, 'Bearer SECRET');
    return ctx;
  };
  const authFor = url => seen.filter(s => s.url === url).map(s => s.auth);

  test('the crawler\'s own goto from a blank page still gets credentials', { skip }, async () => {
    seen.length = 0;
    const ctx = await ctxWithCredentials();
    const page = await ctx.newPage();
    await page.goto(`${entryOrigin}/crawler`);
    await ctx.close();
    assert.deepEqual(authFor('/crawler'), ['Bearer SECRET']);
  });

  test('a navigation started by script on an off-site page gets none', { skip }, async () => {
    seen.length = 0;
    const ctx = await ctxWithCredentials();
    const page = await ctx.newPage();
    await page.goto(`${otherOrigin}/`);
    await page.evaluate(u => { window.location.href = u; }, `${entryOrigin}/by-location`);
    await page.waitForURL(`${entryOrigin}/by-location`);
    await page.goto(`${otherOrigin}/`);
    await page.evaluate(u => {
      const f = document.createElement('form');
      f.method = 'POST';
      f.action = u;
      document.body.appendChild(f);
      f.submit();
    }, `${entryOrigin}/by-form`);
    await page.waitForURL(`${entryOrigin}/by-form`);
    await ctx.close();
    assert.deepEqual(authFor('/by-location'), [null]);
    assert.deepEqual(authFor('/by-form'), [null]);
  });

  test('a popup opened by an off-site page gets none', { skip }, async () => {
    seen.length = 0;
    const ctx = await ctxWithCredentials();
    const page = await ctx.newPage();
    await page.goto(`${otherOrigin}/`);
    const popup = page.waitForEvent('popup');
    await page.evaluate(u => { window.open(u); }, `${entryOrigin}/by-popup`);
    await (await popup).waitForLoadState();
    await ctx.close();
    assert.deepEqual(authFor('/by-popup'), [null]);
  });

  test('a navigation from an in-scope page keeps its credentials', { skip }, async () => {
    seen.length = 0;
    const ctx = await ctxWithCredentials();
    const page = await ctx.newPage();
    await page.goto(`${entryOrigin}/first`);
    await page.goto(`${entryOrigin}/second`);
    await page.evaluate(() => { window.location.href = '/third'; });
    await page.waitForURL(`${entryOrigin}/third`);
    await ctx.close();
    assert.deepEqual(authFor('/second'), ['Bearer SECRET']);
    assert.deepEqual(authFor('/third'), ['Bearer SECRET']);
  });
});

