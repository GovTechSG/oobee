// Tests for the asgard 01a25e62 scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a25e62.test.mjs`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25e62-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);

describe('01a25e62-asgard-0001: cfProxyWorker isInternalIp covers NAT64 local-use and site-local', () => {
  test('64:ff9b:1::/48 and fec0::/10 are internal', async () => {
    const { isInternalIp } = await load('cfProxyWorker.js');
    for (const ip of ['64:ff9b:1::7f00:1', '64:ff9b:1::a9fe:a9fe', '64:ff9b:1:ffff::1', 'fec0::1', 'feff:ffff::1']) {
      assert.equal(isInternalIp(ip), true, ip);
    }
  });
  test('earlier forms stay internal and public addresses stay allowed', async () => {
    const { isInternalIp } = await load('cfProxyWorker.js');
    for (const ip of ['64:ff9b::7f00:1', '::1', 'fe80::1', 'fd00::1', '127.0.0.1', '169.254.169.254']) {
      assert.equal(isInternalIp(ip), true, ip);
    }
    for (const ip of ['2606:4700:4700::1111', '64:ff9b::808:808', '64:ff9b:2::1', '8.8.8.8', 'fe00::1']) {
      assert.equal(isInternalIp(ip), false, ip);
    }
  });
});

describe('01a25e62-asgard-0002: control characters cannot hide a network-path URL', () => {
  const ejs = fs.readFileSync(path.join(root, 'src/static/ejs/partials/scripts/ruleModal/utilities.ejs'), 'utf8');
  const start = ejs.indexOf('const RESOURCE_ATTRS');
  const end = ejs.indexOf('// Helper function to extract element context');
  const code = ejs.slice(start, end);
  // The bypass only works when the report is opened from disk, so the
  // sanitizer gets a document whose base URL is a file:// report.
  const survives = (baseUrl, src) => {
    const dom = new JSDOM('<body></body>', { url: baseUrl });
    const sanitize = new Function('document', `${code}; return sanitizeElementForContext;`)(dom.window.document);
    const img = dom.window.document.createElement('img');
    img.setAttribute('src', src);
    sanitize(img);
    return img.hasAttribute('src');
  };
  const FILE = 'file:///Users/me/report.html';
  const HTTPS = 'https://reports.example/report.html';

  test('leading controls, tabs and spaces do not hide //host or backslash-host from a file:// report', () => {
    const srcs = [
      '\u0001//evil.example/share/x.png',
      '\u001f\\\\evil.example\\share\\a.png',
      '/\t/evil.example/x',
      ' \n//evil.example/x',
      '//evil.example/x',
    ];
    for (const src of srcs) assert.equal(survives(FILE, src), false, JSON.stringify(src));
  });
  test('controls do not hide an http(s) host from an https report either', () => {
    for (const src of ['\u0001https://evil.example/x', '\u0001//evil.example/x']) {
      assert.equal(survives(HTTPS, src), false, JSON.stringify(src));
    }
  });
  test('local paths, relatives, fragments and data: URLs are kept', () => {
    for (const src of ['img/a.png', '/Users/me/a.png', '#frag', 'data:image/png;base64,AA==']) {
      assert.equal(survives(FILE, src), true, src);
    }
  });
});
