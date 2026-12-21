// Unit tests for the localised CLI help and messages (src/i18n/cli.ts,
// cliText.ts, locales/*/cli.json) and the rendered dist/cli.js --help.
//   npm run build && node --use-system-ca --test tests/cliHelp.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OOBEE_DISABLE_TELEMETRY = '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = p => pathToFileURL(path.join(root, 'dist', p)).href;
const stringWidth = createRequire(import.meta.url)('string-width');
const { tc } = await import(dist('i18n/cliText.js'));
const { getLocalizedCliOptions, getCliExamplesEpilogue, getYargsLocale } = await import(dist('i18n/cli.js'));
const { cliOptions } = await import(dist('constants/cliFunctions.js'));
const { SUPPORTED_LANGUAGES } = await import(dist('i18n/index.js'));

describe('localised CLI text', () => {
  test('English descriptions are unchanged from cliFunctions.ts', () => {
    const en = getLocalizedCliOptions('en');
    for (const [key, option] of Object.entries(cliOptions)) assert.equal(en[key].describe, option.describe, `-${key}`);
  });

  test('Japanese descriptions are translated; other option fields are untouched', () => {
    const ja = getLocalizedCliOptions('ja');
    for (const [key, option] of Object.entries(cliOptions)) {
      assert.match(ja[key].describe, /[\u3040-\u30ff\u4e00-\u9fff]/, `-${key} is not Japanese`);
      const { describe: _a, ...restJa } = ja[key];
      const { describe: _b, ...restEn } = option;
      assert.deepEqual(Object.keys(restJa), Object.keys(restEn), `-${key}`);
      assert.equal(ja[key].default, option.default, `-${key} default`);
      assert.deepEqual(ja[key].choices, option.choices, `-${key} choices`);
    }
  });

  test('messages interpolate and fall back to the key', () => {
    const vars = { value: 'x', flag: '-h, --headless' };
    assert.equal(tc('messages.invalidYesNo', vars, 'en'), 'Invalid value "x" for -h, --headless. Use "yes" or "no".');
    assert.equal(tc('messages.invalidYesNo', vars, 'ja'), '-h, --headless の値 "x" は無効です。"yes" または "no" を指定してください。');
    assert.equal(tc('messages.doesNotExist', undefined, 'ja'), 'messages.doesNotExist');
  });

  test('examples keep the exact commands in every language', () => {
    for (const lang of SUPPORTED_LANGUAGES) {
      const text = getCliExamplesEpilogue(lang);
      for (const scanner of ['1 | sitemap', '2 | website', '3 | custom']) {
        assert.ok(text.includes(`npm run cli -- -c [ ${scanner} ] -u <url_link> \\`), `${lang}: ${scanner}`);
      }
    }
    for (const lang of SUPPORTED_LANGUAGES) assert.equal(getYargsLocale(lang), lang);
  });

  test('cli.json bundles have identical keys and placeholders', () => {
    const read = l => JSON.parse(fs.readFileSync(path.join(root, 'src/i18n/locales', l, 'cli.json'), 'utf8'));
    const flat = (o, p = '') =>
      Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? flat(v, `${p}${k}.`) : [`${p}${k}`]));
    const ph = s => (String(s).match(/\{\{\w+\}\}/g) || []).sort().join(',');
    const at = (o, k) => k.split('.').reduce((a, p) => a?.[p], o);
    const en = read('en');
    const ja = read('ja');
    assert.deepEqual(flat(ja).sort(), flat(en).sort());
    for (const k of flat(en)) assert.equal(ph(at(ja, k)), ph(at(en, k)), k);
  });
});

describe('dist/cli.js --help', () => {
  const run = (env, args = ['--help']) =>
    spawnSync(process.execPath, [path.join(root, 'dist/cli.js'), ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, OOBEE_DISABLE_TELEMETRY: '1', ...env },
      encoding: 'utf8',
    });
  const widest = text => Math.max(...text.split('\n').map(l => stringWidth(l)));

  test('LANG=ja_JP.UTF-8 prints Japanese help that fits 80 columns', () => {
    const r = run({ LANG: 'ja_JP.UTF-8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Oobee バージョン: /);
    assert.match(r.stdout, /\nオプション:\n/);
    assert.match(r.stdout, /ヘルプを表示/);
    assert.ok(widest(r.stdout) <= 80, `widest line is ${widest(r.stdout)} columns`);
  });

  test('LANG=en_US.UTF-8 prints English help that fits 80 columns', () => {
    const r = run({ LANG: 'en_US.UTF-8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Oobee version: /);
    assert.match(r.stdout, /\nOptions:\n/);
    assert.doesNotMatch(r.stdout, /[\u3040-\u30ff]/);
    assert.ok(widest(r.stdout) <= 80, `widest line is ${widest(r.stdout)} columns`);
  });

  test('--help fits 80 columns in every language', () => {
    for (const lang of SUPPORTED_LANGUAGES) {
      const r = run({}, ['--lang', lang, '--help']);
      assert.equal(r.status, 0, `${lang}: ${r.stderr}`);
      assert.doesNotMatch(r.stdout, /--resume-preview|--checkpoint-s3|--scan-id/);
      assert.ok(widest(r.stdout) <= 80, `${lang}: widest line is ${widest(r.stdout)} columns`);
    }
  });

  test('--lang en overrides a Japanese terminal', () => {
    assert.match(run({ LANG: 'ja_JP.UTF-8' }, ['--lang', 'en', '--help']).stdout, /^Oobee version: /);
  });

  test('ordinary scans require a URL; real resume loads its checkpoint without a URL', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-cli-resume-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const checkpointDirectory = path.join(directory, 'missing-checkpoint');
    for (const [lang, message] of [
      ['en', /Missing required argument: u/],
      ['ja', /必須の引数が見つかりません: u/],
    ]) {
      const missing = run({}, ['--lang', lang, '-c', 'website']);
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr, message);
      const resume = run({ OOBEE_VERBOSE: 'true', OOBEE_LOGS_PATH: directory }, [
        '--lang', lang, '-c', 'website', '--checkpoint-dir', checkpointDirectory,
      ]);
      assert.equal(resume.status, 1, resume.stderr);
      const output = resume.stdout + resume.stderr;
      assert.match(output, /ENOENT.*latest\.json/);
      assert.doesNotMatch(output, message);
      assert.doesNotMatch(output, /Hello world|resume\.preview/);
    }
    assert.equal(fs.existsSync(checkpointDirectory), false);
  });

  test('report regeneration is rejected for ordinary and new checkpointed scans', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-regenerate-validation-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const freshDirectory = path.join(directory, 'fresh-scan');

    for (const lang of SUPPORTED_LANGUAGES) {
      for (const checkpointArgs of [[], ['--checkpoint-dir', 'auto'], ['--checkpoint-dir', freshDirectory]]) {
        const result = run({}, [
          '--lang', lang, '-c', 'website', '-u', 'https://example.com',
          '--regenerate-reports', ...checkpointArgs,
        ]);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.ok(result.stderr.includes(tc('messages.regenerateReportsResumeOnly', undefined, lang)), result.stderr);
        assert.doesNotMatch(result.stdout + result.stderr, /Starting scan|Preferred browser|crawling::/);
      }
    }

    assert.equal(fs.existsSync(freshDirectory), false);
  });

  test('resume errors are visible in quiet mode and verbose mode adds diagnostics', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-cli-error-logging-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const checkpointDirectory = path.join(directory, 'missing-checkpoint');
    for (const verbose of [undefined, 'false', '0', 'true', '1']) {
      const result = run({ OOBEE_LOGS_PATH: directory,
        ...(verbose !== undefined && { OOBEE_VERBOSE: verbose }) }, [
        '-c', 'website', '--checkpoint-dir', checkpointDirectory,
      ]);
      assert.equal(result.status, 1, result.stderr);
      const entries = (result.stdout + '\n' + result.stderr).split('\n').flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const errors = entries.filter(entry => entry.level === 'error');
      assert.equal(errors.length, 1, result.stdout + result.stderr);
      assert.match(errors[0].message, /ENOENT.*latest\.json/);
      assert.match(result.stderr, /ENOENT.*latest\.json/);
      const details = entries.filter(entry => entry.level === 'info');
      if (verbose === 'true' || verbose === '1') {
        assert.ok(details.some(entry => entry.message.startsWith('Logger writing to:')), result.stdout);
      } else {
        assert.deepEqual(details, []);
        assert.doesNotMatch(result.stdout + result.stderr, /crawling::|details:|Logger writing to:/);
      }
    }
    assert.equal(fs.existsSync(checkpointDirectory), false);
  });

  test('removed resume inputs are rejected before accessing checkpoints', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-cli-removed-inputs-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const checkpointDirectory = path.join(directory, 'missing-checkpoint');
    for (const [option, values] of [['resume-preview', []], ['scan-id', ['job-123']]]) {
      for (const lang of SUPPORTED_LANGUAGES) {
        const result = run({}, [
          '--lang', lang, '-c', 'website', `--${option}`, ...values, '--checkpoint-dir', checkpointDirectory,
        ]);
        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes(option), result.stderr);
        assert.doesNotMatch(result.stdout + result.stderr, /Hello world|resume\.preview|ENOENT/);
      }
    }
    assert.equal(fs.existsSync(checkpointDirectory), false);
  });

  test('resume requires its original scanner and rejects the removed resume scanner values', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-cli-original-scanner-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const missing = run({}, ['--checkpoint-dir', directory]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing required argument: c/);
    for (const scanner of ['6', 'resume']) {
      const result = run({ OOBEE_LOGS_PATH: directory }, ['-c', scanner, '--checkpoint-dir', directory]);
      assert.equal(result.status, 1);
      assert.match(result.stdout + result.stderr, /Invalid option:/);
      assert.doesNotMatch(result.stdout + result.stderr, /ENOENT.*latest\.json|Starting scan/);
    }
  });

  test('the removed S3 option is rejected and local-directory errors explain cloud handoff', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oobee-cli-s3-option-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const checkpointDirectory = path.join(directory, 'missing-checkpoint');
    for (const lang of SUPPORTED_LANGUAGES) {
      const remote = run({}, [
        '--lang', lang, '-c', 'website', '--checkpoint-dir', checkpointDirectory,
        '--checkpoint-s3', 's3://bucket/scan-001',
      ]);
      assert.equal(remote.status, 1, remote.stderr);
      assert.match(remote.stderr, /checkpoint-s3/);
      assert.doesNotMatch(remote.stdout + remote.stderr, /ENOENT|not implemented/);
      const uri = run({}, ['--lang', lang, '-c', 'website', '--checkpoint-dir', 's3://bucket/scan-001']);
      assert.equal(uri.status, 1, uri.stderr);
      assert.match(uri.stderr, /local directory.*Download S3 checkpoints through your wrapper/);
      assert.doesNotMatch(uri.stdout + uri.stderr, /ENOENT|not implemented/);
    }
    assert.equal(fs.existsSync(checkpointDirectory), false);
  });

  test('new scans still require scanner and URL with localized errors', () => {
    const r = run({ LANG: 'ja_JP.UTF-8' }, []);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /必須の引数が見つかりません: c(?:\n|$)/);
  });
});

describe('npm run start (interactive) and URL check text', () => {
  const read = (lang, file) =>
    JSON.parse(fs.readFileSync(path.join(root, 'src/i18n/locales', lang, file), 'utf8'));
  const leaves = (obj, prefix = '') =>
    Object.entries(obj).flatMap(([k, v]) =>
      typeof v === 'object' ? leaves(v, `${prefix}${k}.`) : [[`${prefix}${k}`, v]],
    );

  test('English urlCheck text matches constants.urlCheckStatuses', async () => {
    const { default: constants } = await import(dist('constants/constants.js'));
    const en = read('en', 'cli.json').urlCheck;
    for (const [key, s] of Object.entries(constants.urlCheckStatuses)) {
      if ('message' in s) assert.equal(en[key], s.message, key);
    }
  });

  test('getUrlCheckMessage English output is unchanged', async () => {
    const { getUrlCheckMessage } = await import(dist('constants/common.js'));
    const { default: constants } = await import(dist('constants/constants.js'));
    const s = constants.urlCheckStatuses;
    assert.equal(getUrlCheckMessage(s.cannotBeResolved.code, undefined, 'en'), s.cannotBeResolved.message);
    assert.equal(
      getUrlCheckMessage(s.errorStatusReceived.code, 404, 'en'),
      `${s.errorStatusReceived.message}404.`,
    );
    assert.equal(getUrlCheckMessage(-12345, undefined, 'en'), 'Unknown error');
    assert.match(getUrlCheckMessage(s.cannotBeResolved.code, undefined, 'ja'), /[぀-ヿ]/);
  });

  test('Japanese interactive and urlCheck text is translated', () => {
    const ja = read('ja', 'cli.json');
    for (const [key, v] of [...leaves(ja.interactive, 'interactive.'), ...leaves(ja.urlCheck, 'urlCheck.')]) {
      assert.match(v, /[぀-ヿ一-鿿]/, `${key} is not Japanese`);
    }
  });

  test('output parsed by Oobee Desktop stays as English literals in code', () => {
    const src = f => fs.readFileSync(path.join(root, 'src', f), 'utf8');
    const all = ['cli.ts', 'mergeAxeResults.ts']
      .filter(f => fs.existsSync(path.join(root, 'src', f)))
      .map(src)
      .join('\n');
    for (const literal of ['Connectivity Check HTTP Response Code:', 'Starting scan', 'Results directory is at']) {
      assert.ok(all.includes(literal), `missing English literal: ${literal}`);
    }
    const cliJson = JSON.stringify(read('en', 'cli.json'));
    for (const literal of ['crawling::', 'Results directory is at', 'Connectivity Check', 'Starting scan', 'Logger writing to']) {
      assert.ok(!cliJson.includes(literal), `${literal} must not be translatable`);
    }
  });

  test('npm run start rejects an unsupported --lang', () => {
    const r = spawnSync(process.execPath, [path.join(root, 'dist/index.js'), '--lang', 'xx'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, LANG: 'en_US.UTF-8' },
      input: '',
      timeout: 30000,
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /Unsupported language "xx"/);
  });
});

describe('printMessage boxes', () => {
  const box = async lines => {
    const { default: printMessage } = await import(dist('printMessage.js'));
    let out = '';
    printMessage(lines, { border: true, printFn: s => (out += s) });
    // eslint-disable-next-line no-control-regex
    return out.replace(/\u001b\[[0-9;]*m/g, '').split('\n').filter(Boolean);
  };

  test('Japanese lines line up with the border', async () => {
    const rows = await box([tc('interactive.title', { version: '1.0.0' }, 'ja'), tc('interactive.recommendChrome', undefined, 'ja'), '', 'Mixed: 日本語 and English']);
    const widths = new Set(rows.map(r => stringWidth(r)));
    assert.equal(widths.size, 1, rows.join('\n'));
  });

  test('ASCII boxes are byte-identical to stock print-message', async () => {
    const lines = ['Oobee (ver 0.11.28)', 'We recommend using Chrome browser for the best experience.', ''];
    const patched = await box(lines);
    const BaseMessage = createRequire(import.meta.url)('print-message/src/messages/BaseMessage');
    const ours = BaseMessage.getTextLength;
    // eslint-disable-next-line no-control-regex
    BaseMessage.getTextLength = text => text.replace(/\u001b\[[0-9;]*m/g, '').length;
    try {
      assert.deepEqual(patched, await box(lines));
    } finally {
      BaseMessage.getTextLength = ours;
    }
  });
});
