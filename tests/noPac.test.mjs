// Tests for the removal of PAC support. Runs against dist/:
// `npm run build && node --use-system-ca --test tests/noPac.test.mjs`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = p => import(pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href);

describe('PAC support is gone', () => {
  test('INCLUDE_PROXY no longer builds a PAC: the proxy stays manual and carries the include list', async () => {
    const { proxyInfoToResolution } = await load('proxyService.js');
    const r = proxyInfoToResolution({ http: 'corp.example:3128', includeList: ['*.internal.corp', 'api.example.com'] });
    assert.equal(r.kind, 'manual');
    assert.equal(r.settings.server, 'http://corp.example:3128');
    assert.deepEqual(r.settings.include, ['*.internal.corp', 'api.example.com']);
    assert.equal(JSON.stringify(r).includes('pac'), false);
  });
  test('a proxy info that only had a PAC or auto-detect resolves to no proxy', async () => {
    const { proxyInfoToResolution } = await load('proxyService.js');
    assert.equal(proxyInfoToResolution({ pacUrl: 'http://corp/proxy.pac', autoDetect: true }).kind, 'none');
    assert.equal(proxyInfoToResolution(null).kind, 'none');
  });
  test('plain manual proxies are unchanged', async () => {
    const { proxyInfoToResolution } = await load('proxyService.js');
    const r = proxyInfoToResolution({ https: 'p.example:8443', username: 'u', password: 'p', bypassList: 'a.test' });
    assert.deepEqual(r.settings, { server: 'http://p.example:8443', username: 'u', password: 'p', bypass: 'a.test', include: undefined });
  });
  test('no PAC launch argument and no PAC-only modules remain', () => {
    const common = fs.readFileSync(path.join(root, 'dist', 'constants', 'common.js'), 'utf8');
    assert.doesNotMatch(common, /--proxy-pac-url/);
    for (const f of ['pinnedFetch.js', 'hopLimits.js']) {
      assert.equal(fs.existsSync(path.join(root, 'dist', 'crawlers', 'guards', f)), false, f);
    }
    const guard = fs.readFileSync(path.join(root, 'dist', 'crawlers', 'guards', 'urlGuard.js'), 'utf8');
    assert.doesNotMatch(guard, /guardWorkers|checkSubresourceHops|fetchHopPinned/);
  });
  test('the egress proxy is always installed for a manual proxy, and the include list changes its key', async () => {
    const { withEgressProxy } = await load('crawlers/guards/egressProxy.js');
    const a = await withEgressProxy({ proxy: { server: 'http://corp:3128', include: ['a.test'] } }, false);
    const b = await withEgressProxy({ proxy: { server: 'http://corp:3128', include: ['b.test'] } }, false);
    assert.match(a.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(a.proxy.server, b.proxy.server);
  });
});
