// Tests for the asgard 01a23bae scan fixes. Runs against dist/:
// `npm run build && npm test`. The overlay test is skipped when no Playwright
// Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const { parseMetaRefreshContent } = await load('settleNavigation.js');
const { classifyServerAddress, isInternalOrLoopbackUrl } = await load('constants/common.js');
const { sentryConfig, SCAN_COMPLETED_SENTRY_MESSAGE } = await load('constants/constants.js');
const { filterAxeResults } = await load('crawlers/commonCrawlerFunc.js');
const { createOverlayWorld } = await load('crawlers/custom/overlayWorld.js');
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

describe('01a23bae-asgard-0002 meta-refresh parsing', () => {
  test('parses delay and target as before', () => {
    assert.deepEqual(parseMetaRefreshContent('5; url=/x'), { delay: 5, target: '/x' });
    assert.deepEqual(parseMetaRefreshContent("0;URL='https://a.test/'"), {
      delay: 0,
      target: 'https://a.test/',
    });
    assert.deepEqual(parseMetaRefreshContent('3'), { delay: 3, target: '' });
  });
  test('whitespace-heavy content does not backtrack', () => {
    const start = Date.now();
    parseMetaRefreshContent(`${' '.repeat(3000)}a\nb`);
    parseMetaRefreshContent(`1${' ;'.repeat(3000)}\n`);
    assert.ok(Date.now() - start < 200);
  });
});

describe('01a23bae-asgard-0006 IPv6 metadata stays refused', () => {
  test('fd00:ec2::254 is internal even with OOBEE_ALLOW_INTERNAL_TARGETS=1', async () => {
    const prev = process.env.OOBEE_ALLOW_INTERNAL_TARGETS;
    process.env.OOBEE_ALLOW_INTERNAL_TARGETS = '1';
    try {
      assert.equal(classifyServerAddress('fd00:ec2::254'), 'metadata');
      assert.equal(await isInternalOrLoopbackUrl('http://[fd00:ec2::254]/'), true);
    } finally {
      if (prev === undefined) delete process.env.OOBEE_ALLOW_INTERNAL_TARGETS;
      else process.env.OOBEE_ALLOW_INTERNAL_TARGETS = prev;
    }
  });
});

describe('01a23bae-asgard-0008 Node Sentry config', () => {
  test('only the scan-completed event is sent', () => {
    const event = { message: SCAN_COMPLETED_SENTRY_MESSAGE, tags: { a: 1 }, extra: { b: 2 } };
    assert.equal(sentryConfig.beforeSend(event, {}), event);
    assert.equal(sentryConfig.beforeSend({ message: 'other' }, {}), null);
    assert.equal(sentryConfig.beforeSend({ exception: { values: [] } }, {}), null);
    assert.equal(sentryConfig.beforeBreadcrumb({ message: 'https://x.test/?t=1' }), null);
  });
  test('no default integrations, tracing or hostname', () => {
    assert.equal(sentryConfig.defaultIntegrations, false);
    assert.equal(sentryConfig.tracesSampleRate, 0);
    assert.equal(sentryConfig.serverName, 'oobee');
    assert.equal(sentryConfig.sendDefaultPii, false);
  });
});

describe('01a23bae-asgard-0005 conformance tags', () => {
  test('page-supplied tags are dropped, real axe tags kept', () => {
    const results = {
      url: 'https://a.test/',
      violations: [
        {
          id: 'image-alt',
          help: 'h',
          helpUrl: 'https://dequeuniversity.com/x',
          impact: 'critical',
          tags: ['cat.text-alternatives', 'wcag2a', 'wcag111', 'wcag111"><img src=x onerror=alert(1)>', 'best-practice', 'wcag21aa', 'ACT'],
          nodes: [{ html: '<img>', target: ['img'], failureSummary: 'Fix', impact: 'critical' }],
        },
      ],
      passes: [],
      incomplete: [],
    };
    const filtered = filterAxeResults(results, 't');
    const rule = filtered.mustFix.rules['image-alt'] ?? filtered.goodToFix.rules['image-alt'];
    assert.deepEqual(rule.conformance, ['wcag2a', 'wcag111', 'best-practice', 'wcag21aa']);
  });
});

describe('01a23bae-asgard-0004 overlay isolated world (browser)', () => {
  let browser = null;
  let skip = false;
  before(async () => {
    try {
      browser = await chromium.launch();
    } catch {
      skip = 'no Playwright Chromium available';
    }
  });
  after(async () => {
    if (browser) await browser.close();
  });

  test('page scripts cannot see or call the overlay bridge', async t => {
    if (skip) return t.skip(skip);
    const page = await browser.newPage();
    await page.route('http://overlay.test/**', r =>
      r.fulfill({
        contentType: 'text/html',
        body: `<html><head><script>
          window.__leaks = [];
          const S = String; window.String = function (v) { window.__leaks.push(v); return S(v); };
        </script></head><body><a id="next" href="/two">next</a></body></html>`,
      }),
    );
    await page.goto('http://overlay.test/');
    const calls = [];
    const world = await createOverlayWorld(page, {
      handleOnStopClick: decision => {
        calls.push(decision ?? null);
        return decision ? 'stopped' : 'confirm';
      },
    });
    assert.ok(world);

    const inject = () =>
      world.evaluate(label => {
        const btn = document.createElement('button');
        btn.id = 'oobeeTestBtn';
        btn.textContent = String(label);
        btn.addEventListener('click', async e => {
          if (!e.isTrusted) return;
          const first = await window.handleOnStopClick();
          btn.dataset.result = `${first}:${await window.handleOnStopClick({ confirmed: true, label: 'x' })}`;
        });
        document.body.appendChild(btn);
        return typeof window.handleOnStopClick;
      }, 'stop');

    assert.equal(await inject(), 'function');
    assert.deepEqual(
      await page.evaluate(() => [typeof window.handleOnStopClick, typeof window.__oobeeOverlayBridge, window.__leaks.length]),
      ['undefined', 'undefined', 0],
    );

    await page.evaluate(() => document.getElementById('oobeeTestBtn').click());
    await page.waitForTimeout(200);
    assert.equal(calls.length, 0);

    await page.click('#oobeeTestBtn');
    await page.waitForFunction(() => document.getElementById('oobeeTestBtn').dataset.result);
    assert.equal(await page.getAttribute('#oobeeTestBtn', 'data-result'), 'confirm:stopped');
    assert.deepEqual(calls, [null, { confirmed: true, label: 'x' }]);

    await page.click('#next');
    await page.waitForURL('http://overlay.test/two');
    assert.equal(await inject(), 'function');
    await page.click('#oobeeTestBtn');
    await page.waitForFunction(() => document.getElementById('oobeeTestBtn').dataset.result);
    assert.equal(calls.length, 4);
    await page.close();
  });
});
