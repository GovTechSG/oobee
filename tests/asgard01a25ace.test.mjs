// Tests for the asgard 01a25ace scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a25ace.test.mjs`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25ace-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);

describe('01a25ace-asgard-0001: WebRTC UDP is proxied only', () => {
  test('launch args carry disable_non_proxied_udp', async () => {
    const { getPlaywrightLaunchOptions } = await load('constants/common.js');
    const args = getPlaywrightLaunchOptions('chromium').args;
    assert.ok(args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'), args.join(' '));
  });
});

describe('01a25ace-asgard-0002: PDF structure tree is parsed once and released', () => {
  const pdf = path.join(root, 'tests', 'fixtures', 'table.pdf');
  test('loadStructureTree exists and does not throw on a real or missing file', async () => {
    const { loadStructureTree } = await load('screenshotFunc/pdfScreenshotFunc.js');
    assert.equal(typeof loadStructureTree, 'function');
    await loadStructureTree(pdf);
    assert.equal(await loadStructureTree(path.join(os.tmpdir(), 'does-not-exist.pdf')), null);
  });
  test('getPageFromContext accepts a cached tree (context, path, tree)', async () => {
    const { getPageFromContext } = await load('screenshotFunc/pdfScreenshotFunc.js');
    assert.equal(getPageFromContext.length, 3);
  });
  test('the loading task is destroyed after use', () => {
    const src = fs.readFileSync(path.join(root, 'dist', 'screenshotFunc', 'pdfScreenshotFunc.js'), 'utf8');
    assert.ok((src.match(/loadingTask\.destroy\(\)/g) || []).length >= 2);
  });
});

describe('01a25ace-asgard-0004: page-controlled screenshotPath is dropped', () => {
  test('only generated element screenshot names survive', async () => {
    const { filterAxeResults } = await load('crawlers/commonCrawlerFunc.js');
    const good = `elemScreenshots/html/${'a'.repeat(64)}.jpeg`;
    const paths = [good, 'https://attacker.example/x.png', '//attacker.example/x.png', 'elemScreenshots/../x.png', 'data:image/png;base64,AA=='];
    const results = {
      url: 'https://a.test/',
      violations: [
        {
          id: 'image-alt',
          help: 'h',
          helpUrl: 'https://dequeuniversity.com/x',
          impact: 'critical',
          tags: ['wcag2a'],
          nodes: paths.map(p => ({ html: '<img>', target: ['img'], failureSummary: 'Fix', impact: 'critical', screenshotPath: p })),
        },
      ],
      passes: [],
      incomplete: [],
    };
    const filtered = filterAxeResults(results, 't');
    const rule = filtered.mustFix.rules['image-alt'] ?? filtered.goodToFix.rules['image-alt'];
    assert.deepEqual(rule.items.map(i => i.screenshotPath), [good, undefined, undefined, undefined, undefined]);
  });
});

describe('01a25ace-asgard-0005: SVG presentation attributes with external url()', () => {
  const ejs = fs.readFileSync(path.join(root, 'src/static/ejs/partials/scripts/ruleModal/utilities.ejs'), 'utf8');
  const start = ejs.indexOf('const RESOURCE_ATTRS');
  const end = ejs.indexOf('// Helper function to extract element context');
  const sanitize = new Function(`${ejs.slice(start, end)}; return sanitizeElementForContext;`)();
  const run = svg => {
    const doc = new JSDOM(`<body>${svg}</body>`).window.document;
    const el = doc.body.firstElementChild;
    sanitize(el);
    return el;
  };

  test('external url() in mask/filter/fill/cursor is removed', () => {
    const el = run(
      '<svg><rect mask="url(https://evil.example/m.png)" filter="url(\'//evil.example/f.svg#x\')" fill="u\\72l(https://evil.example/a)" cursor="image-set(\'https://evil.example/c.png\' 1x)" width="1"/></svg>',
    );
    const rect = el.querySelector('rect');
    for (const a of ['mask', 'filter', 'fill', 'cursor']) assert.equal(rect.hasAttribute(a), false, a);
    assert.equal(rect.getAttribute('width'), '1');
  });
  test('same-document fragment references and plain values are kept', () => {
    const el = run('<svg><rect clip-path="url(#c)" fill="red" stroke="blue"/></svg>');
    const rect = el.querySelector('rect');
    assert.equal(rect.getAttribute('clip-path'), 'url(#c)');
    assert.equal(rect.getAttribute('fill'), 'red');
  });
});

