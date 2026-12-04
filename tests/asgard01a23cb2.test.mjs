// Tests for the asgard 01a23cb2 scan fixes. Runs against dist/:
// `npm run build && npm test`. Skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
// Keep Crawlee's dataset out of the repo's ./storage.
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cb2-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const { addUrlGuardScript } = await load('crawlers/guards/urlGuard.js');
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

describe('01a23cb2-asgard-0001 urlGuard applies egress policy to sub-resources (browser)', () => {
  let browser = null;
  let skip = false;
  let pub;
  let internal;
  let pubBase;
  let internalBase;
  const internalHits = [];
  const pubHits = [];
  before(async () => {
    try {
      browser = await chromium.launch();
    } catch {
      skip = 'no Playwright Chromium available';
      return;
    }
    internal = http.createServer((req, res) => {
      internalHits.push(req.url);
      res.setHeader('access-control-allow-origin', '*');
      res.end('SECRET');
    });
    await new Promise(r => internal.listen(0, '127.0.0.1', r));
    internalBase = `http://localhost:${internal.address().port}`;
    pub = http.createServer((req, res) => {
      pubHits.push(req.url);
      if (req.url.startsWith('/many')) {
        const imgs = Array.from({ length: 40 }, (_, i) => `<img src="${internalBase}/img${i}">`);
        res.setHeader('content-type', 'text/html');
        return res.end(`<h1>many</h1>${imgs.join('')}`);
      }
      if (req.url === '/') {
        res.setHeader('content-type', 'text/html');
        return res.end(`<h1>pub</h1>
<img src="/ok.png"><img src="${internalBase}/img">
<link rel="stylesheet" href="${internalBase}/css">
<script src="${internalBase}/script"></script>
<script>
  window.results = {};
  fetch('${internalBase}/fetch').then(r => r.text()).then(t => { results.fetch = t; }, () => { results.fetch = 'blocked'; });
  const x = new XMLHttpRequest();
  x.onload = () => { results.xhr = x.responseText; };
  x.onerror = () => { results.xhr = 'blocked'; };
  x.open('GET', '${internalBase}/xhr'); x.send();
  fetch('/same').then(r => r.text()).then(t => { results.same = t; });
</script>`);
      }
      res.end('ok');
    });
    await new Promise(r => pub.listen(0, '127.0.0.1', r));
    pubBase = `http://127.0.0.1:${pub.address().port}`;
  });
  after(async () => {
    if (browser) await browser.close();
    pub?.close();
    internal?.close();
  });

  test('fetch, XHR, img, css and script requests never reach a refused host', async t => {
    if (skip) return t.skip(skip);
    internalHits.length = 0;
    pubHits.length = 0;
    const ctx = await browser.newContext();
    addUrlGuardScript(ctx, {
      fallbackUrl: `${pubBase}/`,
      refuseNavigation: async u => new URL(u).hostname === 'localhost',
    });
    const page = await ctx.newPage();
    await page.goto(`${pubBase}/`);
    await page.waitForFunction(
      () => window.results && results.fetch && results.xhr && results.same,
    );
    const results = await page.evaluate(() => window.results);
    assert.deepEqual(internalHits, []);
    assert.equal(results.fetch, 'blocked');
    assert.equal(results.xhr, 'blocked');
    assert.equal(results.same, 'ok');
    assert.ok(pubHits.includes('/ok.png'), pubHits.join(','));
    assert.equal(new URL(page.url()).pathname, '/');
    await ctx.close();
  });

  test('sub-resource checks are flagged and share one lookup per host', async t => {
    if (skip) return t.skip(skip);
    internalHits.length = 0;
    const calls = [];
    const ctx = await browser.newContext();
    addUrlGuardScript(ctx, {
      fallbackUrl: `${pubBase}/`,
      refuseNavigation: async (u, opts) => {
        calls.push({ host: new URL(u).hostname, sub: !!opts?.subresource });
        await new Promise(r => setTimeout(r, 20));
        return new URL(u).hostname === 'localhost';
      },
    });
    const page = await ctx.newPage();
    await page.goto(`${pubBase}/many`);
    await page.waitForLoadState('load');
    assert.deepEqual(internalHits, []);
    const subCalls = calls.filter(c => c.sub && c.host === 'localhost');
    assert.ok(subCalls.length >= 1 && subCalls.length <= 3, `lookups=${subCalls.length}`);
    assert.ok(
      calls.some(c => !c.sub && c.host === '127.0.0.1'),
      'navigation checks are not flagged',
    );
    await ctx.close();
  });

  test('without refuseNavigation, sub-resources are not filtered', async t => {
    if (skip) return t.skip(skip);
    internalHits.length = 0;
    const ctx = await browser.newContext();
    addUrlGuardScript(ctx, { fallbackUrl: `${pubBase}/` });
    const page = await ctx.newPage();
    await page.goto(`${pubBase}/`);
    await page.waitForFunction(() => window.results && results.fetch && results.xhr);
    assert.ok(internalHits.includes('/fetch'), internalHits.join(','));
    await ctx.close();
  });

  test('a local file loading internal assets is still scanned, without reaching them', async t => {
    if (skip) return t.skip(skip);
    process.env.CRAWLEE_HEADLESS = '1';
    const { crawlLocalFile } = await load('crawlers/crawlLocalFile.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb2-lf-'));
    const file = path.join(dir, 'assets.html');
    fs.writeFileSync(
      file,
      `<html lang="en"><head><title>assets</title></head><body><main><h1>assets</h1>
<img src="${internalBase}/img" alt="">
<script>fetch('${internalBase}/fetch', { mode: 'no-cors' }).catch(() => {});</script>
</main></body></html>`,
    );
    const token = `cb2_lf_${Date.now()}`;
    internalHits.length = 0;
    try {
      const r = await crawlLocalFile({
        url: file,
        randomToken: token,
        host: '',
        viewportSettings: { playwrightDeviceDetailsObject: {} },
        maxRequestsPerCrawl: 1,
        browser: 'chromium',
        userDataDirectory: path.join(dir, 'ud'),
        specifiedMaxConcurrency: 1,
        fileTypes: 'html-only',
        blacklistedPatterns: [],
        includeScreenshots: false,
        extraHTTPHeaders: {},
      });
      const crawled = r.urlsCrawled || r;
      assert.deepEqual(internalHits, []);
      assert.equal(crawled.userExcluded.length, 0, 'a blocked asset must not exclude the page');
      assert.equal(crawled.scanned.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(path.join(root, 'results', token), { recursive: true, force: true });
    }
  });
});

describe('01a23cb2-asgard-0002 custom flow closes its browser when it fails', () => {
  const noDisplay = process.platform === 'linux' && !process.env.DISPLAY;
  const noLock = process.platform === 'win32';

  test('a failed headed navigation closes the browser context before rejecting', async t => {
    if (noDisplay) return t.skip('headed browser needs a display');
    if (noLock) return t.skip('SingletonLock is not used on Windows');
    try {
      await (await chromium.launch()).close();
    } catch {
      return t.skip('no Playwright Chromium available');
    }
    const { default: runCustom } = await load('crawlers/runCustom.js');
    const { ViewportSettingsClass } = await load('combine.js');

    // A port nothing listens on, so the headed page.goto fails.
    const probe = net.createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const deadPort = probe.address().port;
    await new Promise(r => probe.close(r));

    // Chrome holds SingletonLock in its profile dir until the browser exits.
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'cb2-cf-'));
    const lock = path.join(ud, 'SingletonLock');
    const lockHeld = () => {
      try {
        fs.lstatSync(lock);
        return true;
      } catch {
        return false;
      }
    };
    const token = `cb2_cf_${Date.now()}`;
    let ready = false;
    try {
      await assert.rejects(
        runCustom(
          `http://127.0.0.1:${deadPort}/`,
          token,
          'chromium',
          ud,
          new ViewportSettingsClass('', '', 0, undefined),
          [],
          false,
          undefined,
          {},
          {
            exitOnError: false,
            onReady: () => {
              ready = true;
            },
          },
        ),
      );
      assert.equal(ready, false);
      assert.equal(lockHeld(), false, 'the headed browser is still running');
    } finally {
      if (lockHeld()) {
        const { execFileSync } = await import('node:child_process');
        try {
          execFileSync('pkill', ['-f', ud]);
        } catch {
          // nothing to kill
        }
      }
      fs.rmSync(ud, { recursive: true, force: true });
      fs.rmSync(path.join(root, 'results', token), { recursive: true, force: true });
    }
  });
});
