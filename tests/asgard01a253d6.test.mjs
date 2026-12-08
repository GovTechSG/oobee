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
