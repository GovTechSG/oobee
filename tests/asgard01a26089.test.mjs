// Tests for the asgard 01a26089 scan fixes. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/asgard01a26089.test.mjs`.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import { syncBuiltinESMExports, createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
process.env.CRAWLEE_STORAGE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'a26089-storage-'));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');

describe('01a26089-asgard-0002: an internal entry does not make its public redirect target internal', () => {
  const realLookup = dns.promises.lookup;
  // Answers per hostname, so an internal entry and a public target can coexist.
  const answer = byHost => {
    dns.promises.lookup = async host => byHost[host] ?? byHost['*'] ?? [];
    syncBuiltinESMExports();
  };
  after(() => {
    dns.promises.lookup = realLookup;
    syncBuiltinESMExports();
  });
  test('internal entry -> public target stays public, even if the target later resolves privately', async () => {
    const { pinRedirectTargetVerdict, isEntryInternal } = await load('constants/common.js');
    answer({
      'intra-a.example': [{ address: '10.0.0.5', family: 4 }],
      'external-a.example': [{ address: '203.0.113.50', family: 4 }],
    });
    await pinRedirectTargetVerdict('https://intra-a.example/', 'https://external-a.example/');
    assert.equal(await isEntryInternal('https://intra-a.example/'), true);
    // The target's own DNS flips to a private address later: the pin holds.
    answer({ '*': [{ address: '10.0.0.77', family: 4 }] });
    assert.equal(await isEntryInternal('https://external-a.example/'), false);
  });
  test('internal entry -> a target that is itself internal is internal', async () => {
    const { pinRedirectTargetVerdict, isEntryInternal } = await load('constants/common.js');
    answer({
      'intra-b.example': [{ address: '10.0.0.6', family: 4 }],
      'intra-landing-b.example': [{ address: '10.0.0.8', family: 4 }],
    });
    await pinRedirectTargetVerdict('https://intra-b.example/', 'https://intra-landing-b.example/');
    answer({ '*': [{ address: '203.0.113.51', family: 4 }] });
    assert.equal(await isEntryInternal('https://intra-landing-b.example/'), true);
  });
  test('public entry -> target stays public (rebinding protection kept)', async () => {
    const { pinRedirectTargetVerdict, isEntryInternal } = await load('constants/common.js');
    answer({ 'pub-c.example': [{ address: '203.0.113.52', family: 4 }] });
    await pinRedirectTargetVerdict('https://pub-c.example/', 'https://landing-c.example/');
    answer({ '*': [{ address: '10.0.0.9', family: 4 }] });
    assert.equal(await isEntryInternal('https://landing-c.example/'), false);
  });
});

