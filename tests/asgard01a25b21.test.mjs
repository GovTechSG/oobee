// Tests for the asgard 01a25b21 scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a25b21.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a25b21-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const readDist = f => fs.readFileSync(path.join(root, 'dist', 'crawlers', f), 'utf8');

describe('01a25b21-asgard-0002: crawlSitemap uses the shared URL guard', () => {
  test('no hand-rolled ctx.route egress handler remains', () => {
    const src = readDist('crawlSitemap.js');
    assert.match(src, /addUrlGuardScript\)\(ctx|addUrlGuardScript\(ctx/);
    assert.doesNotMatch(src, /createSubresourceGuard/);
    assert.doesNotMatch(src, /ctx\.route\(/);
  });
});

describe('01a25b21-asgard-0003: the duration cap covers click-discovery passes', () => {
  test('click-pass requests check the duration and each pass has its own deadline timer', () => {
    const src = readDist('crawlDomain.js');
    assert.match(src, /const CLICK_PASS_LABEL_PREFIX = '__clickpass__'/);
    const clickReq = src.slice(src.indexOf('if (request.label?.startsWith(CLICK_PASS_LABEL_PREFIX))'));
    assert.match(clickReq.slice(0, 700), /scanDuration > 0 && Date\.now\(\) - crawlStartTime > scanDuration \* 1000/);
    assert.match(src, /clickPassDeadlineTimer/);
    assert.match(src, /clearTimeout\(clickPassDeadlineTimer\)/);
    assert.match(src, /if \(durationExceeded\)\s*break;/);
  });
});
