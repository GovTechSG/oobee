// Tests for the asgard 01a25f23 scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a25f23.test.mjs`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25f23-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const readDist = f => fs.readFileSync(path.join(root, 'dist', f), 'utf8');
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

describe('01a25f23-asgard-0001: service workers are blocked only in PAC mode', () => {
  test('every crawler context sets serviceWorkers: block behind the PAC-mode check', () => {
    for (const f of ['crawlers/crawlDomain.js', 'crawlers/crawlSitemap.js', 'constants/common.js']) {
      assert.match(readDist(f), /isPacModeWithoutEgressProxy\(\)\s*&&\s*\{\s*serviceWorkers:\s*'block'/, f);
    }
  });
  test('the init script hides serviceWorker.register in PAC mode only', async t => {
    let browser;
    try {
      browser = await chromium.launch();
    } catch {
      return t.skip('no Playwright Chromium available');
    }
    // Service workers only exist in secure contexts, and 127.0.0.1 is one.
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end('<p>x</p>');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    try {
      const { addUrlGuardScript } = await load('crawlers/guards/urlGuard.js');
      const hidden = async pac => {
        const context = await browser.newContext();
        addUrlGuardScript(context, { refuseNavigation: () => false, checkSubresourceHops: pac });
        const page = await context.newPage();
        await page.goto(url);
        const r = await page.evaluate(() =>
          String(ServiceWorkerContainer.prototype.register).includes('disabled during a scan'),
        );
        await context.close();
        return r;
      };
      assert.equal(await hidden(true), true);
      assert.equal(await hidden(false), false);
    } finally {
      await browser.close();
      server.close();
    }
  });
});

describe('01a25f23-asgard-0002: cross-origin redirects on script-readable requests in PAC mode', () => {
  const setup = async () => {
    const { addUrlGuardScript } = await load('crawlers/guards/urlGuard.js');
    let handler;
    const hopFetch = async (_route, o) =>
      o.url === 'https://a.example/x'
        ? { status: 302, headers: { location: 'https://b.example/y' }, body: Buffer.alloc(0) }
        : { status: 200, headers: {}, body: Buffer.from('ok') };
    addUrlGuardScript(
      { route: async (_p, h) => { handler = h; }, pages: () => [], on: () => {} },
      { refuseNavigation: () => false, checkSubresourceHops: true, hopFetch },
    );
    await new Promise(r => setImmediate(r));
    return handler;
  };
  const run = async resourceType => {
    const handler = await setup();
    const calls = { aborted: 0, fulfilled: 0 };
    const route = { abort: async () => { calls.aborted += 1; }, fallback: async () => {}, fulfill: async () => { calls.fulfilled += 1; } };
    const request = {
      url: () => 'https://a.example/x',
      method: () => 'GET',
      isNavigationRequest: () => false,
      postDataBuffer: () => null,
      allHeaders: async () => ({}),
      ...(resourceType ? { resourceType: () => resourceType } : {}),
    };
    await handler(route, request);
    return calls;
  };

  test('fetch, xhr, websocket-like and unknown types are aborted', async () => {
    for (const type of ['fetch', 'xhr', 'other', undefined]) {
      const c = await run(type);
      assert.deepEqual(c, { aborted: 1, fulfilled: 0 }, String(type));
    }
  });
  test('image, stylesheet, script, font and media redirects are still fulfilled so pages render', async () => {
    for (const type of ['image', 'stylesheet', 'script', 'font', 'media']) {
      const c = await run(type);
      assert.deepEqual(c, { aborted: 0, fulfilled: 1 }, type);
    }
  });
});

describe('01a25f23-asgard-0003: custom properties and var() cannot hide a URL in style', () => {
  const ejs = fs.readFileSync(path.join(root, 'src/static/ejs/partials/scripts/ruleModal/utilities.ejs'), 'utf8');
  const code = ejs.slice(ejs.indexOf('const RESOURCE_ATTRS'), ejs.indexOf('// Helper function to extract element context'));
  const styleAfter = style => {
    const dom = new JSDOM('<body><div>x</div></body>');
    const sanitize = new Function('document', `${code}; return sanitizeElementForContext;`)(dom.window.document);
    const el = dom.window.document.body.firstElementChild;
    el.setAttribute('style', style);
    sanitize(el);
    return el.getAttribute('style');
  };
  test('a custom property or var() reference removes the style attribute', () => {
    for (const s of [
      '--a:"https://attacker.example/beacon"; background-image:image-set(var(--a) 1x)',
      'background:var( --b )',
      'color:red;--x:1',
      'color:red;\\2d\\2d a:"https://x.example/"',
    ]) {
      assert.equal(styleAfter(s), null, s);
    }
  });
  test('ordinary styles are kept', () => {
    assert.match(styleAfter('color:blue;font-weight:700'), /color:\s*blue/);
  });
});
