import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ScanDiscoveryQueue } from '../dist/resume/pageDiscovery/scanDiscoveryQueue.js';
import { CheckpointScanPageProgressTracker } from '../dist/resume/checkpointScanPageProgressTracker.js';

async function fixture(t, queueName = 'crawlDomain') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-discovery-'));
  const state = await ScanDiscoveryQueue.open('scan-001', directory, queueName);
  t.after(async () => {
    await state.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, state };
}

test('discovery uses its own native directory and exports an empty queue', async t => {
  const originalStorageDirectory = process.env.CRAWLEE_STORAGE_DIR;
  const { directory, state } = await fixture(t, 'custom-discovery');
  const snapshot = await state.saveState();
  assert.equal(process.env.CRAWLEE_STORAGE_DIR, originalStorageDirectory);
  assert.equal(state.storageDirectory, path.join(directory, 'crawlee'));
  assert.ok((await fs.stat(path.join(directory, 'crawlee/request_queues/custom-discovery'))).isDirectory());
  assert.equal(snapshot.scanId, 'scan-001');
  assert.equal(snapshot.schemaVersion, 1);
  assert.deepEqual(snapshot.queues[0], {
    name: 'custom-discovery', totalRequests: 0, handledRequests: 0, pendingRequests: 0, pendingRequestIds: [], requests: [],
  });
  assert.deepEqual(JSON.parse(await fs.readFile(state.statePath, 'utf8')), snapshot);
});

test('the export retains handled state and complete pending request options', async t => {
  const { state } = await fixture(t);
  const first = await state.queue.addRequest({ url: 'https://example.com/page-1' });
  const firstRequest = await state.queue.getRequest(first.requestId);
  state.setPageLinkDiscoveryCompleted(firstRequest, true);
  await state.queue.markRequestHandled(firstRequest);
  const second = await state.queue.addRequest({
    url: 'https://example.com/page-2', uniqueKey: 'custom-page-key',
    userData: { label: 'pending-page', rateLimitRetried: true },
    retryCount: 2, errorMessages: ['Earlier navigation failure'],
    skipNavigation: true,
  });
  const duplicate = await state.queue.addRequest({ url: 'https://example.com/page-2', uniqueKey: 'custom-page-key' });
  assert.equal(duplicate.wasAlreadyPresent, true);
  const snapshot = await state.saveState();
  assert.equal(snapshot.queues[0].totalRequests, 2);
  assert.equal(snapshot.queues[0].handledRequests, 1);
  assert.equal(snapshot.queues[0].pendingRequests, 1);
  const handled = snapshot.queues[0].requests.find(item => item.state === 'handled');
  const pending = snapshot.queues[0].requests.find(item => item.state === 'pending');
  assert.equal(handled.request.url, 'https://example.com/page-1');
  assert.ok(handled.request.handledAt);
  assert.equal(handled.request.userData.oobeeDiscoveryComplete, true);
  assert.equal(pending.request.url, 'https://example.com/page-2');
  assert.equal(pending.request.uniqueKey, 'custom-page-key');
  assert.equal(pending.request.retryCount, 2);
  assert.deepEqual(pending.request.errorMessages, ['Earlier navigation failure']);
  assert.equal(pending.request.userData.label, 'pending-page');
  assert.equal(pending.request.userData.rateLimitRetried, true);
  assert.equal((await state.queue.getRequest(second.requestId)).skipNavigation, true);
});

test('a fresh process reopens native pending work without returning handled pages', async t => {
  const { directory, state } = await fixture(t);
  const first = await state.queue.addRequest({ url: 'https://example.com/page-1' });
  await state.queue.markRequestHandled(await state.queue.getRequest(first.requestId));
  await state.queue.addRequest({ url: 'https://example.com/page-2', userData: { label: 'retained-link' } });
  await state.saveState();
  await state.close();
  const moduleUrl = new URL('../dist/resume/pageDiscovery/scanDiscoveryQueue.js', import.meta.url).href;
  const worker = `
    import { ScanDiscoveryQueue } from ${JSON.stringify(moduleUrl)};
    const state = await ScanDiscoveryQueue.open('scan-001', process.argv[1], 'crawlDomain');
    const request = await state.queue.fetchNextRequest();
    const result = { url: request?.url, label: request?.label };
    if (request) await state.queue.markRequestHandled(request);
    await state.saveState();
    await state.close();
    console.log('RESULT:' + JSON.stringify(result));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', worker, directory], {
    encoding: 'utf8', timeout: 15000,
    env: { ...process.env, CRAWLEE_LOG_LEVEL: 'ERROR', CRAWLEE_PURGE_ON_START: '1', CRAWLEE_PERSIST_STORAGE: '0' },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const output = JSON.parse(result.stdout.split('RESULT:')[1]);
  assert.deepEqual(output, { url: 'https://example.com/page-2', label: 'retained-link' });
  const saved = JSON.parse(await fs.readFile(state.statePath, 'utf8'));
  assert.equal(saved.queues[0].handledRequests, 2);
  assert.equal(saved.queues[0].pendingRequests, 0);
});

test('intelligent queue exports and restored requests omit credentials without losing queue work', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-queue-credentials-'));
  const original = await ScanDiscoveryQueue.open('scan-001', directory, 'sitemap', 'discovery');
  const restored = await ScanDiscoveryQueue.open('scan-001', path.join(directory, 'restored'), 'sitemap', 'discovery');
  t.after(async () => {
    await original.close();
    await restored.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  for (const [index, queue] of [original.queue, original.discoveryQueue].entries()) {
    const { requestId } = await queue.addRequest({
      url: `https://example.com/page-${index}`,
      headers: { Authorization: 'Bearer private-token', Cookie: 'session=private-cookie' },
      userData: {
        label: `page-${index}`,
        oobeeDiscoveryComplete: false,
        nested: { accessToken: 'private-token', httpCredentials: { password: 'private-password' }, keep: 'safe' },
      },
    });
    if (index === 0) await queue.markRequestHandled(await queue.getRequest(requestId));
  }

  const snapshot = await original.saveState();
  assert.doesNotMatch(JSON.stringify(snapshot), /private-token|private-cookie|private-password/);
  assert.deepEqual(snapshot.queues.map(queue => queue.requests[0].request.userData.nested),
    [{ keep: 'safe' }, { keep: 'safe' }]);

  // Even headers injected into a supplied snapshot must not reach restored native queues.
  for (const queue of snapshot.queues) {
    queue.requests[0].request.headers = { Authorization: 'Bearer injected-token' };
    queue.requests[0].request.userData.auth = { token: 'injected-token' };
  }
  await restored.restore(snapshot, []);
  for (const queue of [restored.queue, restored.discoveryQueue]) {
    const request = await queue.fetchNextRequest();
    assert.ok(request);
    assert.deepEqual(request.headers, {});
    assert.equal(request.userData.auth, undefined);
    assert.equal(request.userData.oobeeDiscoveryComplete, false);
    assert.deepEqual(request.userData.nested, { keep: 'safe' });
    await queue.markRequestHandled(request);
  }
  assert.match(JSON.stringify(snapshot), /injected-token/, 'Restore must not mutate its input');
});

test('saved axe findings can coexist with unfinished native discovery work', async t => {
  const { directory, state } = await fixture(t);
  const progress = await CheckpointScanPageProgressTracker.open('scan-001', directory, directory);
  try {
    const url = 'https://example.com/page-1';
    await state.queue.addRequest({ url });
    const active = await state.queue.fetchNextRequest();
    assert.equal(active.url, url);
    state.setPageLinkDiscoveryCompleted(active, false);
    progress.beginAttempt(url);
    const saved = await progress.saveFindings(url, url, 200, { url, pageTitle: 'Page 1' });
    progress.markScanned(saved);
    const snapshot = await state.saveState();
    assert.equal(progress.getPages()[0].status, 'scanned');
    assert.equal(snapshot.queues[0].requests[0].state, 'pending');
    assert.equal(snapshot.queues[0].requests[0].request.url, url);
    // Oobee can swallow a discovery error and finish the handler. The native
    // request becomes handled, while the false completion flag retains the work.
    await state.queue.markRequestHandled(active);
    const handledSnapshot = await state.saveState();
    assert.equal(handledSnapshot.queues[0].requests[0].state, 'handled');
    assert.equal(handledSnapshot.queues[0].requests[0].request.userData.oobeeDiscoveryComplete, false);
    assert.equal(progress.getPages()[0].status, 'scanned');
  } finally {
    progress.close();
  }
});

test('two scans keep independent queues even though both use the name crawlDomain', async t => {
  const first = await fixture(t);
  const second = await fixture(t);
  await first.state.queue.addRequest({ url: 'https://first.example/page' });
  await second.state.queue.addRequest({ url: 'https://second.example/page' });
  const firstSnapshot = await first.state.saveState();
  const secondSnapshot = await second.state.saveState();
  assert.deepEqual(firstSnapshot.queues[0].requests.map(item => item.request.url), ['https://first.example/page']);
  assert.deepEqual(secondSnapshot.queues[0].requests.map(item => item.request.url), ['https://second.example/page']);
});

test('intelligent queues persist independently and export together without changing single-queue scans', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oobee-intelligent-queues-'));
  const state = await ScanDiscoveryQueue.open('scan-001', directory, 'sitemap', 'discovery');
  let reopened;
  t.after(async () => { await reopened?.close(); await state.close(); await fs.rm(directory, { recursive: true, force: true }); });
  await state.queue.addRequest({ url: 'https://example.com/from-sitemap' });
  await state.discoveryQueue.addRequest({ url: 'https://example.com/discovered' });
  const saved = await state.saveState();
  assert.deepEqual(saved.queues.map(queue => [queue.role, queue.pendingRequests]), [['sitemap', 1], ['discovery', 1]]);
  await state.close();
  reopened = await ScanDiscoveryQueue.open('scan-001', directory, 'sitemap', 'discovery');
  assert.equal((await reopened.queue.fetchNextRequest()).url, 'https://example.com/from-sitemap');
  assert.equal((await reopened.discoveryQueue.fetchNextRequest()).url, 'https://example.com/discovered');
});
