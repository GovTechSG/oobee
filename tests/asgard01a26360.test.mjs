// Tests for the asgard 01a26360 finding. Runs against the sources:
// `node --use-system-ca --test tests/asgard01a26360.test.mjs`.
//
// 01a26360-asgard-0001 says the sub-resource and WebSocket egress check in
// addUrlGuardScript resolves a name in Node while Chromium resolves it again.
// That is true of the route guard, which is only a pre-filter. What stops DNS
// rebinding is the egress proxy (egressProxy.ts): Chromium sends the name to it,
// it resolves once through the guarded dnsLookup and connects with that same
// lookup. This only holds if no browser that uses addUrlGuardScript is
// launched without that proxy, so this test pins that invariant.
// It is a regression guard: it passes on the commit before it was added.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src');

const walk = dir =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return p.endsWith('.ts') ? [p] : [];
  });
const files = walk(srcDir);
const read = f => fs.readFileSync(f, 'utf8');
const rel = f => path.relative(root, f);
// Drop comment lines so a mention in a comment does not count as a call.
const code = f =>
  read(f)
    .split('\n')
    .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');

describe('01a26360-asgard-0001: a browser that runs the URL guard is launched through the egress proxy', () => {
  const guarded = files.filter(
    f => !f.endsWith(path.join('guards', 'urlGuard.ts')) && /\baddUrlGuardScript\(/.test(code(f)),
  );

  test('the callers of addUrlGuardScript were found', () => {
    assert.ok(guarded.length >= 7, `found ${guarded.map(rel).join(', ')}`);
  });

  test('every file that calls addUrlGuardScript also launches through the egress proxy', () => {
    for (const f of guarded) {
      assert.match(
        code(f),
        /\b(withEgressProxy|getEgressLaunchOptions)\(/,
        `${rel(f)} uses the URL guard but not the egress proxy`,
      );
    }
  });

  test('browser launches that skip the egress proxy never run the URL guard', () => {
    const plainLaunch = files.filter(
      f =>
        /getPlaywrightLaunchOptions\(/.test(code(f)) &&
        !/\b(withEgressProxy|getEgressLaunchOptions)\(/.test(code(f)) &&
        !f.endsWith(path.join('constants', 'common.ts')),
    );
    for (const f of plainLaunch) {
      assert.doesNotMatch(code(f), /\baddUrlGuardScript\(/, `${rel(f)} launches without the egress proxy`);
    }
  });

  test('the egress proxy resolves a name once and connects with that lookup', () => {
    const src = read(path.join(srcDir, 'crawlers', 'guards', 'egressProxy.ts'));
    assert.match(src, /createPdfEgressGuards\(entryIsInternal\)/);
    assert.match(src, /const direct = \{ dnsLookup/);
    assert.match(src, /pinTarget\(request, target\.address, port, isHttp\)/);
  });
});
