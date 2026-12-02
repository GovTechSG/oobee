// Ids xPathToCss can't parse (e.g. OutSystems `$b1`, `b1-$b2`) used to yield
// selectors like " > div:first-of-type > a"; querySelector threw and axe failed
// for the whole page. Runs against dist/: `npm run build && npm test`. The
// browser test is skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const { default: xPathToCss } = await load('crawlers/custom/xPathToCss.js');
const { findElementByCssSelector } = await load('crawlers/custom/findElementByCssSelector.js');
const { framesCheck } = await load('crawlers/custom/framesCheck.js');
const { escapeCssSelector } = await load('crawlers/custom/escapeCssSelector.js');
const { flagUnlabelledClickableElements } = await load(
  'crawlers/custom/flagUnlabelledClickableElements.js',
);
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

const quiet = fn => {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  try {
    return fn();
  } finally {
    console.error = error;
    console.warn = warn;
  }
};

describe('xPathToCss', () => {
  test('supported xpaths convert as before', () => {
    const cases = {
      '/html/body/div[2]/a': 'html > body > div:nth-of-type(2) > a',
      '//*[@id="main"]/div[1]/a': '#main > div:first-of-type > a',
      '//*[@id="__next"]/div/span[last()]': '#__next > div > span:last-of-type',
      '//*[@id="radix-:r1:"]/button': '#radix-\\:r1\\: > button',
      '//*[@id="nav"]/html/body/div[1]/a': '#nav > html > body > div:first-of-type > a',
      '//div[@class="foo"]/a': 'div.foo > a',
      '//a[contains(@href, "x")]': 'a[href*="x"]',
    };
    for (const [xpath, css] of Object.entries(cases)) {
      assert.equal(quiet(() => xPathToCss(xpath)), css, xpath);
    }
  });

  test('throws instead of dropping an unparseable step', () => {
    for (const xpath of [
      '//*[@id="$b1"]/div[1]/a',
      '//*[@id="b1-$b2"]/a',
      '//*[@id="x@y"]/a',
      '//*[@id="-start"]/a',
      '//*[@id="ember(1)"]/a',
      '//*[@id="x$"]/a|//*[@id="y$"]/div[1]/span',
    ]) {
      assert.throws(() => quiet(() => xPathToCss(xpath)), /Invalid or unsupported XPath/, xpath);
    }
  });
});

describe('getXPath id shortcut', () => {
  const m = flagUnlabelledClickableElements
    .toString()
    .match(/element\.id && \/(.+?)\/\.test\(element\.id\)/);
  const idShortcut = m && new RegExp(m[1]);
  const win = new JSDOM('<!doctype html><html><body></body></html>').window;

  const roundTrips = id => {
    win.document.body.innerHTML = '';
    const div = win.document.createElement('div');
    div.id = id;
    const a = win.document.createElement('a');
    div.appendChild(a);
    win.document.body.appendChild(div);
    try {
      const css = escapeCssSelector(quiet(() => xPathToCss(`//*[@id="${id}"]/a`)));
      return win.document.querySelector(css) === a;
    } catch {
      return false;
    }
  };

  test('pattern is found in getXPath', () => {
    assert.ok(idShortcut, 'could not locate the id regex in getXPath');
  });

  test('digit-leading, colon (React useId) and dotted ids keep the shortcut and resolve', () => {
    for (const id of [
      'main', '__next', 'mat-input-0', '123button', '1', '9a-b',
      'prefix-:r0:', ':r0:', 'radix-:R2:', 'a.b', 'a.1b', '1.2', 'a:1',
    ]) {
      assert.ok(idShortcut.test(id), `"${id}" should use the id shortcut`);
      assert.ok(roundTrips(id), `"${id}" should round-trip to the same element`);
    }
  });

  test('ids the converter cannot handle fall back to a positional path', () => {
    for (const id of [
      '$b1', 'b1-$b2', 'b1-b3-$b2', '-start', '--x', '-1',
      'x@y', 'a b', 'ember(1)', 'a[0]', 'é', '«r1»',
    ]) {
      assert.ok(!idShortcut.test(id), `"${id}" should not use the id shortcut`);
      assert.ok(!roundTrips(id), `"${id}" unexpectedly round-trips; the shortcut could be widened`);
    }
  });
});

describe('findElementByCssSelector', () => {
  let saved;
  before(() => {
    saved = globalThis.document;
    globalThis.document = new JSDOM(
      '<!doctype html><html><body><div id="main"><a href="/x">x</a></div></body></html>',
    ).window.document;
  });
  after(() => {
    globalThis.document = saved;
  });

  test('returns null for an invalid selector instead of throwing', () => {
    for (const sel of [' > div:first-of-type > a', ' > a,  > div > span', '#$b1 > a']) {
      assert.equal(quiet(() => findElementByCssSelector(sel)), null, sel);
    }
  });

  test('still resolves valid selectors', () => {
    assert.equal(findElementByCssSelector('#main > a'), '<a href="/x">x</a>');
  });
});

describe('unlabelled clickables under unsafe ids (browser)', () => {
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

  test('every flagged element maps to a selector that finds it', async t => {
    if (skip) return t.skip(skip);
    await page.setContent(`<!doctype html><html lang="en">
      <head><style>a, button, [onclick] { display: inline-block; width: 20px; height: 20px; }</style></head><body>
      <div id="$b1"><div><button data-k="1"></button></div>
        <div id="b1-$b2"><a data-k="2" href="/y"></a></div></div>
      <div id="b1-b3-$b2"><div><div data-k="3" style="cursor:pointer" onclick="1"></div></div></div>
      <div id="ok"><a data-k="4" href="/x"></a></div>
      <div id="123button"><a data-k="5" href="/z"></a></div>
      <div id="prefix-:r0:"><button data-k="6"></button></div>
      <div id="a.1b"><a data-k="7" href="/w"></a></div>
    </body></html>`);

    const result = await page.evaluate(
      async ({ flag, toCss, find, frames, esc }) => {
        console.error = console.warn = () => {};
        eval(frames);
        eval(find);
        const xPathToCss = eval(`(${toCss})`);
        const escapeCssSelector = eval(`(${esc})`);
        const flagged = await eval(`(${flag})`)();
        return flagged.map(({ xpath, code }) => {
          let css = '';
          try {
            css = escapeCssSelector(xPathToCss(xpath));
          } catch {}
          return { xpath, css, code, html: css ? findElementByCssSelector(css) : null };
        });
      },
      {
        flag: flagUnlabelledClickableElements.toString(),
        toCss: xPathToCss.toString(),
        find: findElementByCssSelector.toString(),
        frames: framesCheck.toString(),
        esc: escapeCssSelector.toString(),
      },
    );

    assert.ok(result.length >= 7, `expected the 7 clickables to be flagged, got ${result.length}`);
    const xpaths = result.map(r => r.xpath);
    for (const id of ['ok', '123button', 'prefix-:r0:', 'a.1b']) {
      assert.ok(
        xpaths.some(x => x.startsWith(`//*[@id="${id}"]/`)),
        `convertible id "${id}" should keep the id shortcut: ${JSON.stringify(xpaths)}`,
      );
    }
    for (const r of result) {
      assert.ok(!r.xpath.includes('$'), `unsafe id leaked into xpath: ${r.xpath}`);
      assert.ok(r.css && !r.css.trim().startsWith('>'), `bad selector for ${r.xpath}: "${r.css}"`);
      const strip = s => s && s.replace(/ data-flagged="true"/g, '');
      assert.equal(strip(r.html), strip(r.code), `selector ${r.css} resolved to the wrong element`);
    }
  });
});
