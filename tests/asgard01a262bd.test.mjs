// Tests for the asgard 01a262bd scan fix. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a262bd.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { captureComputedStyles } = await import(pathToFileURL(path.join(root, 'dist', 'crawlers', 'pageCapture.js')).href);
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

describe('01a262bd-asgard-0002: computed-style capture is not quadratic in nesting depth', () => {
  let browser = null;
  let page = null;
  let skip = false;
  before(async () => {
    try {
      browser = await chromium.launch();
      page = await browser.newPage();
    } catch {
      skip = 'no Playwright Chromium available';
    }
  });
  after(async () => {
    if (browser) await browser.close();
  });

  test('a deep chain wrapping a large text node is captured quickly', async t => {
    if (skip) return t.skip(skip);
    await page.setContent('<body></body>');
    // 1500 nested divs around a 1 MB text node: serialising each ancestor's
    // subtree would be about 1.5 GB of string work.
    await page.evaluate(() => {
      let node = document.createElement('p');
      node.textContent = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 1500; i += 1) {
        const d = document.createElement('div');
        d.appendChild(node);
        node = d;
      }
      document.body.appendChild(node);
    });
    const t0 = performance.now();
    const { elements } = await captureComputedStyles(page);
    const ms = performance.now() - t0;
    assert.ok(elements.length > 1500);
    assert.ok(ms < 8000, `took ${Math.round(ms)} ms`);
  });

  test('outerHtmlPrefix is still the element\'s own opening tag, at most 200 characters', async t => {
    if (skip) return t.skip(skip);
    await page.setContent(`<body><section id="s" class="${'c '.repeat(150)}"><p>child text</p></section></body>`);
    const { elements } = await captureComputedStyles(page);
    const s = elements.find(e => e.id === 's' || (e.selector && e.selector.endsWith('#s')));
    assert.ok(s, 'section captured');
    assert.ok(s.outerHtmlPrefix.startsWith('<section id="s"'));
    assert.ok(s.outerHtmlPrefix.length <= 200);
    assert.ok(!s.outerHtmlPrefix.includes('child text'));
    const p = elements.find(e => e.tag === 'p');
    assert.equal(p.outerHtmlPrefix, '<p></p>');
  });
});
