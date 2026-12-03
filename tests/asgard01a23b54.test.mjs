// Tests for the asgard 01a23b54 scan fixes. Runs against dist/:
// `npm run build && npm test`. No network or browser needed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = p => pathToFileURL(path.join(root, 'dist', ...p.split('/'))).href;
const load = p => import(distUrl(p));
const { zipResults } = await load('utils.js');
const { makeHeaderScopeMatcher, splitAuthHeaders } = await load('crawlers/commonCrawlerFunc.js');
const { redactSnippetForTelemetry } = await load('mergeAxeResults/sentryTelemetry.js');
const { findLoopbackClientUid } = await load('cfProxyWorker.js');

let tmp;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asg01a2-')); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('01a23b54-asgard-0008 operator header scope', () => {
  test('site scope from an https entry does not match cleartext http', () => {
    const inScope = makeHeaderScopeMatcher('https://www.example.gov.sg/', 'site');
    assert.equal(inScope('https://cdn.example.gov.sg/a.js'), true);
    assert.equal(inScope('http://cdn.example.gov.sg/a.js'), false);
    assert.equal(inScope('http://www.example.gov.sg/'), false);
  });
  test('site scope from an http entry still matches http and https', () => {
    const inScope = makeHeaderScopeMatcher('http://www.example.gov.sg/', 'site');
    assert.equal(inScope('http://cdn.example.gov.sg/a.js'), true);
    assert.equal(inScope('https://cdn.example.gov.sg/a.js'), true);
  });
  test('Authorization is split out case-insensitively', () => {
    for (const name of ['Authorization', 'authorization', 'AUTHORIZATION']) {
      const out = splitAuthHeaders({ [name]: 'Bearer abc', 'X-Other': '1' }, 'https://example.gov.sg/');
      assert.ok(!Object.keys(out.nonAuthHeaders).some(k => k.toLowerCase() === 'authorization'), name);
      assert.equal(out.nonAuthHeaders['X-Other'], '1');
    }
  });
});

describe('01a23b54-asgard-0009 zip written via temp file and rename', () => {
  test('replaces an existing zip and leaves no temp files behind', async () => {
    const results = fs.mkdtempSync(path.join(tmp, 'r-'));
    fs.writeFileSync(path.join(results, 'report.html'), '<p>hi</p>');
    await zipResults('out.zip', results);
    const first = fs.statSync(path.join(results, 'out.zip'));
    assert.ok(first.isFile() && first.size > 0);
    fs.writeFileSync(path.join(results, 'more.csv'), 'a,b');
    await zipResults('out.zip', results);
    const names = fs.readdirSync(results);
    assert.ok(!names.some(n => n.endsWith('.tmp')), names.join(','));
    assert.equal(fs.readFileSync(path.join(results, 'out.zip')).subarray(0, 2).toString('latin1'), 'PK');
  });
  test('refuses to write through a symlink at the target', async () => {
    if (process.platform === 'win32') return;
    const results = fs.mkdtempSync(path.join(tmp, 'r-'));
    fs.writeFileSync(path.join(results, 'report.html'), '<p>hi</p>');
    const victim = path.join(tmp, 'victim.txt');
    fs.writeFileSync(victim, 'keep');
    fs.symlinkSync(victim, path.join(results, 'out.zip'));
    await assert.rejects(zipResults('out.zip', results));
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  });
});

describe('01a23b54-asgard-0011 worker tunnel local-user check', () => {
  const procNetTcp = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:22B5 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1',
    '   1: 0100007F:D431 0100007F:22B5 01 00000000:00000000 00:00000000 00000000  1001        0 2 1',
    '   2: 0100007F:22B5 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 3 1',
  ].join('\n');
  test('finds the uid of the client side of a loopback connection', () => {
    assert.equal(findLoopbackClientUid(procNetTcp, 0xd431, 0x22b5), 1001);
  });
  test('returns null when the connection is not listed', () => {
    assert.equal(findLoopbackClientUid(procNetTcp, 0xd432, 0x22b5), null);
  });
});

describe('01a23b54-asgard-0012 local SOCKS proxy reports the bound port', () => {
  // With PATH emptied the lsof/netstat probe cannot run and reports every
  // port free, the same blind spot as a listener owned by another user.
  const script = mode => `
    import net from 'node:net';
    process.env.OOBEE_DISABLE_TELEMETRY = '1';
    process.env.CF_FAMILY_DNS = '1';
    delete process.env.CF_WORKER_PROXY;
    const blocker = net.createServer();
    await new Promise(r => blocker.listen(0, '127.0.0.1', r));
    process.env.CF_WORKER_PROXY_PORT = String(blocker.address().port);
    const { startFamilyDnsLocalProxy } = await import(${JSON.stringify(distUrl('cfProxyWorker.js'))});
    const p = startFamilyDnsLocalProxy();
    if (${JSON.stringify(mode)} === 'early') void p.server;
    await p.ready;
    console.log(JSON.stringify({ blocked: blocker.address().port, server: p.server, port: p.port }));
    await p.stop();
    blocker.close();
  `;
  const run = mode =>
    spawnSync(process.execPath, ['--input-type=module', '-e', script(mode)], {
      encoding: 'utf8',
      env: { ...process.env, PATH: '' },
      timeout: 30000,
    });

  test('server reflects the fallback port when read after bind', { skip: process.platform === 'win32' }, () => {
    const res = run('late');
    assert.equal(res.status, 0, res.stderr);
    const line = res.stdout.trim().split('\n').pop();
    const out = JSON.parse(line);
    assert.notEqual(out.port, out.blocked);
    assert.equal(out.server, `socks5://127.0.0.1:${out.port}`);
  });
  test('exits when a pre-bind address was handed out and the bind moved', { skip: process.platform === 'win32' }, () => {
    const res = run('early');
    assert.equal(res.status, 1, res.stdout + res.stderr);
  });
});

describe('01a23b54-asgard-0013 CSS-escaped url() in context snippets', () => {
  const ejs = fs.readFileSync(path.join(root, 'src/static/ejs/partials/scripts/ruleModal/utilities.ejs'), 'utf8');
  const start = ejs.indexOf('const RESOURCE_ATTRS');
  const end = ejs.indexOf('// Helper function to extract element context');
  const sanitize = new Function(`${ejs.slice(start, end)}; return sanitizeElementForContext;`)();
  const run = style => {
    const doc = new JSDOM('<body><div>x</div></body>').window.document;
    const el = doc.body.firstElementChild;
    el.setAttribute('style', style);
    sanitize(el);
    return el.getAttribute('style');
  };

  test('escaped url / image-set function names do not survive', () => {
    for (const style of [
      'color:red;background:u\\72l(https://evil.example/a.png)',
      'color:red;background:\\75rl(https://evil.example/a.png)',
      'color:red;background-image:\\69mage-set("https://evil.example/a.png" 1x)',
      'color:red;background:url(\\68ttps://evil.example/a.png)',
    ]) {
      const out = run(style);
      assert.ok(out === null || !/evil\.example/.test(out), `${style} -> ${out}`);
    }
  });
  test('plain styles and data: urls are kept', () => {
    assert.match(run('color:blue;font-weight:700'), /color:\s*blue/);
    assert.match(run('background:url(data:image/png;base64,AA==)'), /data:image\/png/);
  });
});

describe('01a23b54-asgard-0015 telemetry snippet redaction', () => {
  test('attribute values are redacted', () => {
    const out = redactSnippetForTelemetry(
      '<a href="https://intranet.example/x?token=abc" class=\'secret\' data-id=42>Hi</a>',
    );
    assert.ok(!/intranet|token|secret|42/.test(out), out);
    assert.match(out, /<a href="\.\.\." class="\.\.\." data-id="\.\.\.">/);
  });
  test('fixed-vocabulary attributes keep their values', () => {
    const out = redactSnippetForTelemetry('<input type="checkbox" role="switch" tabindex="-1" lang="en-GB">');
    assert.equal(out, '<input type="checkbox" role="switch" tabindex="-1" lang="en-GB">');
  });
  test('values that do not fit the vocabulary are redacted', () => {
    const out = redactSnippetForTelemetry('<div role="javascript:alert(1)" tabindex="9999">');
    assert.equal(out, '<div role="..." tabindex="...">');
  });
});
