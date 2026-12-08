// Tests for the asgard 01a253d6 scan fixes. Runs against dist/:
// `npm run build && npm test`. Browser tests are skipped when no Playwright Chromium is installed.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const require = createRequire(path.join(root, 'package.json'));

const listen = async handler => {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
};

// Node sends header strings as latin1, so these code units go out as the raw
// UTF-8 bytes of "²" (C2 B2) and "ü" (C3 BC).
const RAW_SUPERSCRIPT_TWO = 'Â²';
const RAW_U_UMLAUT = 'Ã¼';

describe('01a253d6-asgard-0001: PDF redirects are checked as got decodes them', async () => {
  const { createPdfEgressGuards } = await load('crawlers/pdfScanFunc.js');
  const refused = e => e.code === 'EOOBEE_REFUSED_ADDR';

  test('a raw-UTF-8 numeric host that got reads as 127.0.0.1 / 169.254.169.254 is refused', () => {
    for (const entryIsInternal of [false, true]) {
      const g = createPdfEgressGuards(entryIsInternal);
      assert.throws(
        () => g.followRedirect({ url: 'https://pub.example/a.pdf', headers: { location: `http://${RAW_SUPERSCRIPT_TWO}852039166/latest` } }),
        refused,
        `metadata, entryIsInternal=${entryIsInternal}`,
      );
    }
    const g = createPdfEgressGuards(false);
    assert.throws(
      () => g.followRedirect({ url: 'https://pub.example/a.pdf', headers: { location: `http://${RAW_SUPERSCRIPT_TWO}130706433/admin` } }),
      refused,
    );
  });

  test('a raw-UTF-8 IDN redirect to a public host is still followed', () => {
    const g = createPdfEgressGuards(false);
    assert.equal(g.followRedirect({ url: 'https://pub.example/a.pdf', headers: { location: `https://b${RAW_U_UMLAUT}cher.example/b.pdf` } }), true);
  });

  test('got never sends the request to the internal listener', async () => {
    const { GotScrapingHttpClient } = require('@crawlee/core');
    const hits = [];
    const target = await listen((req, res) => {
      hits.push(req.url);
      res.end('%PDF-1.4');
    });
    const attacker = await listen((req, res) => {
      res.writeHead(302, { Location: `http://${RAW_SUPERSCRIPT_TWO}130706433:${target.address().port}/admin/reset` });
      res.end();
    });
    try {
      const g = createPdfEgressGuards(false);
      await assert.rejects(
        new GotScrapingHttpClient()
          .stream({ url: `http://127.0.0.1:${attacker.address().port}/doc.pdf`, method: 'GET', followRedirect: g.followRedirect })
          .then(r => r.stream.destroy()),
        e => refused(e) || /internal\/metadata/.test(e.message),
      );
    } finally {
      attacker.close();
      target.close();
    }
    assert.deepEqual(hits, []);
  });
});

describe('01a253d6-asgard-0002: page-capture caps are not measured by the page', async () => {
  const { captureComputedStyles, readBoundedDom, takeBoundedFullPageScreenshot } = await load('crawlers/pageCapture.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { chromium } = require('playwright');
  let browser = null;
  let skip = false;
  try {
    browser = await chromium.launch();
  } catch {
    skip = 'no Playwright Chromium available';
  }
  const ENV_KEYS = ['OOBEE_CAPTURE_MAX_SCREENSHOT_PIXELS', 'OOBEE_CAPTURE_MAX_DOM_BYTES', 'OOBEE_CAPTURE_MAX_STYLES_BYTES'];
  const withPage = async (t, html, fn) => {
    if (skip) return t.skip(skip);
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(html);
      await fn(page);
    } finally {
      await page.close();
      for (const k of ENV_KEYS) delete process.env[k];
    }
  };
  const pngSize = file => {
    const b = fs.readFileSync(file);
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  };
  const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-cap-')), 'shot.png');

  test('a page faking scrollWidth/scrollHeight cannot get a full-page screenshot past the pixel cap', async t => {
    await withPage(
      t,
      `<body style="margin:0"><div style="width:10px;height:20000px"></div><script>
        for (const p of ['scrollHeight','scrollWidth','offsetHeight','offsetWidth','clientHeight','clientWidth'])
          Object.defineProperty(Element.prototype, p, { get: () => 1 });
        for (const p of ['offsetHeight','offsetWidth'])
          Object.defineProperty(HTMLElement.prototype, p, { get: () => 1 });
      </script></body>`,
      async page => {
        process.env.OOBEE_CAPTURE_MAX_SCREENSHOT_PIXELS = String(800 * 5000);
        const file = tmp();
        await assert.rejects(takeBoundedFullPageScreenshot(page, file), /Full-page screenshot too large/);
        assert.ok(!fs.existsSync(file));
      },
    );
  });

  test('a page that grows after the check is captured at the checked size', async t => {
    await withPage(t, '<body style="margin:0"><div id="d" style="height:1000px"></div></body>', async page => {
      // Stands in for page script that grows the document between the check and the capture.
      const racing = new Proxy(page, {
        get: (target, prop) =>
          prop === 'screenshot'
            ? async opts => {
                await target.evaluate(() => { document.getElementById('d').style.height = '30000px'; });
                return target.screenshot(opts);
              }
            : Reflect.get(target, prop, target),
      });
      const file = tmp();
      await takeBoundedFullPageScreenshot(racing, file);
      assert.deepEqual(pngSize(file), { width: 800, height: 1000 });
    });
  });

  test('a normal page screenshot is unchanged', async t => {
    await withPage(t, '<body style="margin:0"><div style="height:2500px"></div></body>', async page => {
      const file = tmp();
      await takeBoundedFullPageScreenshot(page, file);
      assert.deepEqual(pngSize(file), { width: 800, height: 2500 });
    });
  });

  test('a page faking outerHTML.length is refused before its DOM is copied into Node', async t => {
    await withPage(
      t,
      `<body>${'<p>hello</p>'.repeat(500)}<script>
        Object.defineProperty(Element.prototype, 'outerHTML', { get: () => '' });
      </script></body>`,
      async page => {
        process.env.OOBEE_CAPTURE_MAX_DOM_BYTES = '1000';
        // "chars" comes from the in-page pre-check; "bytes" would mean page.content() already ran.
        await assert.rejects(readBoundedDom(page), /DOM too large \(\d+ chars/);
      },
    );
  });

  test('a page overriding getPropertyValue cannot push oversized styles past the size cap', async t => {
    await withPage(
      t,
      `<body>${'<p>x</p>'.repeat(300)}<script>
        const big = 'x'.repeat(100000);
        CSSStyleDeclaration.prototype.getPropertyValue = () => ({ length: 0, big });
      </script></body>`,
      async page => {
        process.env.OOBEE_CAPTURE_MAX_STYLES_BYTES = '200000';
        const capture = await captureComputedStyles(page);
        const bytes = Buffer.byteLength(JSON.stringify(capture));
        assert.ok(bytes < 400000, `styles capture was ${bytes} bytes`);
        assert.equal(typeof capture.elements[0].styles.color, 'string');
      },
    );
  });

  test('after', async () => {
    if (browser) await browser.close();
  });
});
