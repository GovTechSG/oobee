import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrawlRateController } from '../dist/crawlers/crawlRateController.js';

test('a failed findings write releases the last slot to a waiting page', async () => {
  const controller = new CrawlRateController(1, 2);
  const write = Promise.withResolvers();
  const first = controller.saveCheckpointPageFindings(['first'], () => false, () => write.promise);
  let saved = false;
  const second = controller.saveCheckpointPageFindings(['second'], () => false, async () => { saved = true; });
  assert.equal(controller.isLimitReached(), false);
  assert.equal(saved, false);
  write.reject(new Error('disk full'));
  await assert.rejects(first, /disk full/);
  assert.equal(await second, 'saved');
  assert.equal(saved, true);
  assert.equal(controller.isLimitReached(), true);
  assert.equal(await controller.saveCheckpointPageFindings(['third'], () => false, assert.fail), 'full');
});

test('concurrent redirects share a destination while unrelated findings can be saved', async () => {
  const controller = new CrawlRateController(3, 3);
  const write = Promise.withResolvers();
  let scanned = false;
  const first = controller.saveCheckpointPageFindings(['first', 'destination'], () => scanned, async () => {
    await write.promise;
    scanned = true;
  });
  const duplicate = controller.saveCheckpointPageFindings(['second', 'destination'], () => scanned, assert.fail);
  assert.equal(await controller.saveCheckpointPageFindings(['other'], () => false, async () => {}), 'saved');
  write.resolve();
  assert.equal(await first, 'saved');
  assert.equal(await duplicate, 'duplicate');
  assert.equal(controller.claimSlot(), true, 'the duplicate did not consume a slot');
});
