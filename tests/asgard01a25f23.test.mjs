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
