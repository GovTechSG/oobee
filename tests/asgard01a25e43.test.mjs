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

