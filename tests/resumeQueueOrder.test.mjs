import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ScanDiscoveryQueue } from '../dist/resume/pageDiscovery/scanDiscoveryQueue.js';

test('the pending-order adapter uses the reviewed Crawlee version', async () => {
  // Update only after reviewing the protected buffer adapter and running the
  // ordering regressions below plus resumeQueueOrder.browser.test.mjs.
  const reviewedCrawleeVersion = '3.18.2';
  const packageJson = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.dependencies.crawlee, reviewedCrawleeVersion, 'Keep Crawlee pinned exactly');

  const require = createRequire(import.meta.url);
  const crawleeRequire = createRequire(require.resolve('crawlee'));
  for (const name of ['crawlee', '@crawlee/core', '@crawlee/memory-storage']) {
    assert.equal(
      crawleeRequire(`${name}/package.json`).version,
      reviewedCrawleeVersion,
      `${name} changed; review the pending-order adapter before accepting an upgrade`,
    );
  }
});

async function fixture(t, secondQueue = false) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-queue-order-'));
  const owners = [];
  async function open(name) {
    const state = await ScanDiscoveryQueue.open(
      'scan-001',
      path.join(directory, name),
      'sitemap',
      secondQueue ? 'discovery' : undefined,
    );
    owners.push(state);
    return state;
  }
  t.after(async () => {
    for (const owner of owners) await owner.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, open };
}

function pendingUrls(queue) {
  const urls = new Map(queue.requests.map(item => [item.request.id, item.request.url]));
  return queue.pendingRequestIds.map(id => urls.get(id));
}

async function take(queue, count) {
  const urls = [];
  for (let index = 0; index < count; index++) {
    const request = await queue.fetchNextRequest();
    assert.ok(request, `Missing request at index ${index}`);
    urls.push(request.url);
    request.userData.oobeeDiscoveryComplete = true;
    await queue.markRequestHandled(request);
  }
  return urls;
}

test('a checkpoint retains the prefetched head and every pending URL beyond 1,000 requests', async t => {
  const { open } = await fixture(t);
  const original = await open('original');
  const urls = Array.from({ length: 1005 }, (_, index) => `https://example.com/page-${index + 1}`);
  await original.queue.addRequests(urls.map(url => ({ url })));
  assert.deepEqual(await take(original.queue, 2), urls.slice(0, 2));
  const saved = await original.saveState();
  assert.deepEqual(pendingUrls(saved.queues[0]), urls.slice(2));
  assert.deepEqual(
    await take(original.queue, 3),
    urls.slice(2, 5),
    'Capturing must not consume queued work',
  );

  const restored = await open('restored');
  const pages = urls.map((url, index) => ({ url, status: index < 2 ? 'scanned' : 'pending' }));
  await restored.restore(saved, pages);
  await restored.close();

  // Reopen native files in another process, as the CLI does after staging restore.
  const moduleUrl = new URL('../dist/resume/pageDiscovery/scanDiscoveryQueue.js', import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { ScanDiscoveryQueue } from ${JSON.stringify(moduleUrl)};
    const state = await ScanDiscoveryQueue.open('scan-001', process.argv[1], 'sitemap');
    const urls = [];
    for (let index = 0; index < 1003; index++) {
      const request = await state.queue.fetchNextRequest();
      if (!request) break;
      urls.push(request.url);
      await state.queue.markRequestHandled(request);
    }
    await state.close();
    console.log('RESULT:' + JSON.stringify(urls));
  `,
      path.dirname(restored.storageDirectory),
    ],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, CRAWLEE_LOG_LEVEL: 'ERROR', OOBEE_DISABLE_TELEMETRY: '1' },
    },
  );
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.split('RESULT:')[1]), urls.slice(2));
});

test('new forefront requests and reclaimed retries keep priority ahead of a prefetched buffer', async t => {
  const { open } = await fixture(t);
  const original = await open('original');
  const urls = ['a', 'b', 'c'].map(page => `https://example.com/${page}`);
  for (const url of urls) await original.queue.addRequest({ url });
  const active = await original.queue.fetchNextRequest();
  active.retryCount = 1;
  await original.queue.reclaimRequest(active, { forefront: true });
  await original.queue.addRequest({ url: 'https://example.com/new' }, { forefront: true });
  const saved = await original.saveState();
  const expected = ['https://example.com/new', ...urls];
  assert.deepEqual(pendingUrls(saved.queues[0]), expected);
  assert.deepEqual(await take(original.queue, expected.length), expected);
  const restored = await open('restored');
  await restored.restore(saved, []);
  await restored.close();
  const reopened = await open('restored');
  assert.deepEqual(await take(reopened.queue, expected.length), expected);
});

test('repeated restores retain pending order and append newly discovered links', async t => {
  const { open } = await fixture(t);
  let state = await open('attempt-1');
  const urls = Array.from({ length: 80 }, (_, index) => `https://example.com/${index + 1}`);
  for (const url of urls) await state.queue.addRequest({ url });
  const scanned = new Set();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const next = await take(state.queue, 2);
    assert.deepEqual(next, urls.slice((attempt - 1) * 2, attempt * 2));
    next.forEach(url => scanned.add(url));
    const discovered = `https://example.com/discovered-${attempt}`;
    urls.push(discovered);
    await state.queue.addRequest({ url: discovered });
    const saved = await state.saveState();
    assert.deepEqual(
      pendingUrls(saved.queues[0]),
      urls.filter(url => !scanned.has(url)),
    );
    const restored = await open(`attempt-${attempt + 1}`);
    await restored.restore(
      saved,
      urls.map(url => ({ url, status: scanned.has(url) ? 'scanned' : 'pending' })),
    );
    await restored.close();
    state = await open(`attempt-${attempt + 1}`);
  }
});

test('intelligent queues retain independent order and reopened handled failures follow pending work', async t => {
  const { open } = await fixture(t, true);
  const original = await open('original');
  const sourceUrls = ['failed', 'pending-1', 'pending-2'].map(
    page => `https://example.com/${page}`,
  );
  for (const url of sourceUrls) await original.queue.addRequest({ url });
  const failed = await original.queue.fetchNextRequest();
  await original.queue.markRequestHandled(failed);
  const links = ['https://example.com/discovered-b', 'https://example.com/discovered-a'];
  for (const url of links) await original.discoveryQueue.addRequest({ url });
  const saved = await original.saveState();
  const restored = await open('restored');
  await restored.restore(saved, [{ url: sourceUrls[0], status: 'failed' }]);
  await restored.close();
  const reopened = await open('restored');
  assert.deepEqual(await take(reopened.queue, 3), [...sourceUrls.slice(1), sourceUrls[0]]);
  assert.deepEqual(await take(reopened.discoveryQueue, 2), links);
});
