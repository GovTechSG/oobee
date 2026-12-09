// Tests for the asgard 01a25a10 scan fixes. Runs against dist/:
// `npm run build && npm test`. Browser tests are skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25a10-storage-'));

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
const listen = async handler => {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
};

describe('01a25a10-asgard-0001: robots.txt rules are compiled once without brace expansion, and bounded', () => {
  let robotsTxt = '';
  let site;
  let origin;
  let dataDir;
  before(async () => {
    site = await listen((req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end(req.url === '/robots.txt' ? robotsTxt : 'ok');
    });
    origin = `http://127.0.0.1:${site.address().port}`;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a25a10-robots-'));
  });
  after(() => site?.close());

  const loadRobots = async text => {
    const { default: constants } = await load('constants/constants.js');
    const { getUrlsFromRobotsTxt } = await load('constants/common.js');
    robotsTxt = text;
    constants.robotsTxtUrls = {};
    await getUrlsFromRobotsTxt(`${origin}/`, 'chromium', dataDir, {});
    return constants.robotsTxtUrls[origin];
  };

  test('ordinary rules keep their meaning', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { isDisallowedInRobotsTxt } = await load('constants/common.js');
    await loadRobots(
      ['User-agent: *', 'Disallow: /private', 'Disallow: /ebook/*', 'Disallow: /faq?x=', 'Disallow: /a/*/b', 'Allow: /private/ok'].join('\n'),
    );
    const blocked = p => isDisallowedInRobotsTxt(`${origin}${p}`);
    assert.equal(blocked('/private'), true);
    assert.equal(blocked('/private/deep/page'), true);
    assert.equal(blocked('/private/ok'), false);
    assert.equal(blocked('/ebook/one'), true);
    assert.equal(blocked('/faq?x=1'), true);
    assert.equal(blocked('/faq'), false);
    assert.equal(blocked('/a/c/b'), true);
    assert.equal(blocked('/public'), false);
  });

  test('brace groups are literal, so hostile rules cannot stall every URL check', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { isDisallowedInRobotsTxt } = await load('constants/common.js');
    const hostile = Array.from({ length: 10 }, (_, i) => `Disallow: /x${i}${'{a,b}'.repeat(16)}`);
    await loadRobots(['User-agent: *', ...hostile, 'Disallow: /blocked'].join('\n'));
    const start = Date.now();
    assert.equal(isDisallowedInRobotsTxt(`${origin}/x0aaaa`), false);
    assert.equal(isDisallowedInRobotsTxt(`${origin}/page`), false);
    assert.equal(isDisallowedInRobotsTxt(`${origin}/blocked`), true);
    assert.ok(Date.now() - start < 1500, `URL checks took ${Date.now() - start} ms`);
  });

  test('oversized and excess rules are dropped', async t => {
    if (!(await hasChromium())) return t.skip('no Playwright Chromium available');
    const { isDisallowedInRobotsTxt } = await load('constants/common.js');
    const many = Array.from({ length: 3000 }, (_, i) => `Disallow: /p${i}`);
    const rules = await loadRobots(['User-agent: *', `Disallow: /${'l'.repeat(5000)}`, ...many].join('\n'));
    assert.ok(rules.disallowedUrls.length <= 2000, `${rules.disallowedUrls.length} rules kept`);
    assert.equal(isDisallowedInRobotsTxt(`${origin}/${'l'.repeat(5000)}`), false);
    assert.equal(isDisallowedInRobotsTxt(`${origin}/p0`), true);
  });
});
