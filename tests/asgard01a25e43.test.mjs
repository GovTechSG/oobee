// Tests for the asgard 01a25e43 scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a25e43.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25e43-storage-'));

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

describe('01a25e43-asgard-0001: WebSockets in PAC mode', async () => {
  const skip = !(await hasChromium());
  let server;
  let port;
  let upgrades;
  let browser;
  before(async () => {
    if (skip) return;
    upgrades = [];
    server = http.createServer((req, res) => {
      if (req.url === '/w.js') {
        res.setHeader('content-type', 'text/javascript');
        res.end(
          `var r = []; try { new WebSocket('ws://127.0.0.1:${port}/from-worker'); r.push('opened'); } catch (e) { r.push('threw'); }` +
            "r.push(typeof Worker); postMessage(r.join(','));",
        );
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end('<p>root</p>');
    });
    server.on('upgrade', (req, sock) => {
      upgrades.push(req.url);
      sock.destroy();
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    server?.close();
  });

  const guardedPage = async checkSubresourceHops => {
    const { addUrlGuardScript } = await load('crawlers/guards/urlGuard.js');
    const context = await browser.newContext();
    addUrlGuardScript(context, { refuseNavigation: () => false, checkSubresourceHops });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    return { context, page };
  };
  const tryPageSocket = page =>
    page.evaluate(
      u =>
        new Promise(resolve => {
          const ws = new WebSocket(u);
          ws.onopen = () => resolve('open');
          ws.onerror = () => resolve('error');
          ws.onclose = () => resolve('close');
          setTimeout(() => resolve('timeout'), 2000);
        }),
      `ws://127.0.0.1:${port}/from-page`,
    );
  const runWorker = page =>
    page.evaluate(
      () =>
        new Promise(resolve => {
          const w = new Worker('/w.js');
          w.onmessage = e => resolve(e.data);
          w.onerror = () => resolve('worker-error');
          setTimeout(() => resolve('timeout'), 3000);
        }),
    );

  test('in PAC mode a page WebSocket never reaches the server', { skip }, async () => {
    upgrades.length = 0;
    const { context, page } = await guardedPage(true);
    const result = await tryPageSocket(page);
    await page.waitForTimeout(300);
    await context.close();
    assert.notEqual(result, 'open');
    assert.deepEqual(upgrades, []);
  });

  test('in PAC mode a worker still runs but its WebSocket throws and it cannot nest workers', { skip }, async () => {
    upgrades.length = 0;
    const { context, page } = await guardedPage(true);
    const msg = await runWorker(page);
    await page.waitForTimeout(300);
    await context.close();
    assert.equal(msg, 'threw,undefined');
    assert.deepEqual(upgrades, []);
  });

  test('outside PAC mode workers are left alone', { skip }, async () => {
    upgrades.length = 0;
    const { context, page } = await guardedPage(false);
    const msg = await runWorker(page);
    await context.close();
    assert.equal(msg, 'opened,function');
  });
});

describe('01a25e43-asgard-0002: file:// and other schemes are external in the Gen AI sanitizer', () => {
  const ejs = fs.readFileSync(path.join(root, 'src/static/ejs/partials/scripts/ruleModal/utilities.ejs'), 'utf8');
  const start = ejs.indexOf('const RESOURCE_ATTRS');
  const end = ejs.indexOf('// Helper function to extract element context');
  const sanitize = new Function(`${ejs.slice(start, end)}; return sanitizeElementForContext;`)();
  const run = html => {
    const doc = new JSDOM(`<body>${html}</body>`).window.document;
    const el = doc.body.firstElementChild;
    sanitize(el);
    return el;
  };

  test('file:// UNC and other absolute schemes are removed from resource attributes', () => {
    for (const src of [
      'file://attacker.example/share/a.png',
      'FILE://attacker.example/a.png',
      'file:////attacker.example/share/a.png',
      'ftp://attacker.example/a.png',
      '//attacker.example/a.png',
    ]) {
      const img = run(`<img src="${src}">`);
      assert.equal(img.hasAttribute('src'), false, src);
    }
  });
  test('file:// inside style url() is removed', () => {
    const el = run('<div style="color:red;background:url(file://attacker.example/s/x.png)">x</div>');
    const style = el.getAttribute('style');
    assert.ok(style === null || !/attacker\.example/.test(style), String(style));
  });
  test('data: URLs and fragments are kept', () => {
    const img = run('<img src="data:image/png;base64,AA==" alt="a">');
    assert.match(img.getAttribute('src'), /^data:image\/png/);
    const a = run('<a href="#section">x</a>');
    assert.equal(a.getAttribute('href'), '#section');
  });
});

