import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
const { getPostPageCloseHook } = await import('../dist/crawlers/commonCrawlerFunc.js');

test(
  'an idle browser keeps its pool profile until the browser closes',
  { timeout: 20_000 },
  async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-profile-cleanup-'));
    const base = path.join(root, 'profile');
    const pool = `${base}_pool1`;

    await fs.mkdir(pool);
    await fs.writeFile(path.join(pool, 'Preferences'), 'retained browser state');

    t.after(() => fs.rm(root, { recursive: true, force: true }));

    const browser = new EventEmitter();
    Object.assign(browser, {
      activePages: 0,
      isActive: true,
      launchContext: { userDataDir: pool },
    });

    const hook = getPostPageCloseHook(base);
    await hook('first-page', browser);
    await hook('second-page', browser);
    const grace = process.platform === 'win32' ? 5000 : 2000;
    await setTimeout(grace + 100);

    assert.equal(
      await fs.readFile(path.join(pool, 'Preferences'), 'utf8'),
      'retained browser state',
    );
    assert.equal(
      browser.listenerCount('browserClosed'),
      1,
      'Register cleanup only once per browser',
    );

    browser.isActive = false;
    browser.emit('browserClosed', browser);
    const deadline = Date.now() + grace + 3000;
    while (await fs.stat(pool).catch(() => null)) {
      assert.ok(Date.now() < deadline, 'Closed browser profile should be removed');
      await setTimeout(50);
    }
  },
);

test('the pristine base profile is never removed by a page-close hook', async t => {
  const base = await fs.mkdtemp(
    path.join(os.tmpdir(), 'oobee-base-profile-')
  );
  t.after(() => fs.rm(
    base,
    { recursive: true, force: true },
  ));

  const browser = new EventEmitter();
  Object.assign(
    browser,
    {
      activePages: 0,
      isActive: true,
      launchContext: { userDataDir: base },
    },
  );

  await getPostPageCloseHook(base)('page', browser);

  assert.equal(browser.listenerCount('browserClosed'), 0);
  assert.ok((await fs.stat(base)).isDirectory());
});
