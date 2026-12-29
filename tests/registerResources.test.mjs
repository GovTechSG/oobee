// register()/stopAll() resource tracking. Runs against dist/:
// `npm run build && npm test`. Skipped when no Playwright Chromium is installed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const { register, stopAll } = await load('utils.js');
const { default: constants } = await load('constants/constants.js');
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

describe('register() tracks Playwright browsers and contexts', () => {
  let skip = false;
  before(async () => {
    try {
      await (await chromium.launch()).close();
    } catch {
      skip = 'no Playwright Chromium available';
    }
  });
  after(() => {
    constants.resources.browsers.clear();
    constants.resources.browserContexts.clear();
  });

  test('browsers and contexts are tracked and dropped once closed', async t => {
    if (skip) return t.skip(skip);
    const browser = register(await chromium.launch());
    try {
      const ctx = register(await browser.newContext());
      assert.ok(constants.resources.browsers.has(browser));
      assert.ok(constants.resources.browserContexts.has(ctx));
      await ctx.close();
      assert.ok(!constants.resources.browserContexts.has(ctx));
      await browser.close();
      assert.ok(!constants.resources.browsers.has(browser));
    } finally {
      await browser.close().catch(() => {});
    }
  });

  test('stopAll closes a registered persistent context and a registered browser', async t => {
    if (skip) return t.skip(skip);
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-'));
    const browser = register(await chromium.launch());
    const pctx = register(await chromium.launchPersistentContext(ud));
    await pctx.newPage();
    try {
      await stopAll({ mode: 'graceful', timeoutMs: 4000 });
      assert.ok(constants.resources.browserContexts.has(pctx), 'graceful keeps busy contexts');
      await stopAll({ mode: 'teardown', timeoutMs: 4000 });
      assert.equal(browser.isConnected(), false);
      assert.equal(pctx.pages().length, 0);
      assert.equal(fs.existsSync(path.join(ud, 'SingletonLock')), false);
      assert.equal(constants.resources.browsers.size, 0);
      assert.equal(constants.resources.browserContexts.size, 0);
    } finally {
      await pctx.close().catch(() => {});
      await browser.close().catch(() => {});
      fs.rmSync(ud, { recursive: true, force: true });
    }
  });
});
