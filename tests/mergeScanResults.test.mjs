import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.OOBEE_DISABLE_TELEMETRY = '1';
const { mergeScanResults } = await import('../dist/mergeAxeResults/mergeScanResults.js');
const categories = ['mustFix', 'goodToFix', 'needsReview', 'passed'];
const url = name => (name.includes('://') ? name : `https://example.test/${name}`);
const page = name => ({ url: url(name), actualUrl: url(name), pageTitle: name });

function addRule(pair, category, id, names, count = 1, html = '<img>') {
  pair.scanItems[category].rules.push({
    rule: id,
    description: id,
    axeImpact: 'serious',
    helpUrl: 'https://example.test/help',
    conformance: category === 'passed' ? ['wcag2a', 'wcag311'] : ['wcag2a', 'wcag111'],
    totalItems: 999,
    pagesAffectedCount: 999,
    htmlGroups: { stale: { pageUrls: ['https://example.test/stale'] } },
    pagesAffected: names.map(name => ({
      ...page(name),
      itemsCount: 999,
      items: Array.from({ length: count }, () => ({
        html,
        xpath: 'img',
        message: 'Fix this',
        screenshotPath: '',
      })),
    })),
  });
}

function report(day, scanned, failures = []) {
  const pair = {
    scanData: {
      startTime: `2026-01-0${day}T00:00:00Z`,
      endTime: `2026-01-0${day}T00:01:00Z`,
      siteName: `Scan ${day}`,
      urlScanned: 'https://example.test/',
      scanType: 'Website',
      deviceChosen: 'Desktop',
      viewport: 'Desktop',
      oobeeAppVersion: '0.11.27',
      pagesScanned: scanned.map(page),
      pagesNotScanned: failures.map(([name, status]) => ({
        ...page(name),
        httpStatusCode: status,
        metadata: `HTTP ${status}`,
      })),
      totalPagesScanned: 999,
      totalPagesNotScanned: 999,
      totalItems: 999,
      topFiveMostIssues: [{ url: 'stale' }],
      topTenIssues: [{ ruleId: 'stale' }],
      wcagViolations: ['stale'],
      advancedScanOptionsSummaryItems: { showEnableCustomChecks: true, showEnableWcagAaa: false },
    },
    scanItems: Object.fromEntries(
      categories.map(category => [
        category,
        { description: category, totalItems: 999, totalRuleIssues: 999, rules: [] },
      ]),
    ),
  };
  addRule(pair, 'mustFix', 'image-alt', scanned);
  addRule(pair, 'passed', 'html-has-lang', scanned, 2, '<html lang="en">');
  return pair;
}

function omitPassedItems(pair) {
  pair.scanData.scanPagesDetail = {
    pagesAffected: pair.scanData.pagesScanned.map(saved => {
      const typesOfIssues = pair.scanItems.passed.rules.flatMap(rule =>
        rule.pagesAffected
          .filter(affected => affected.url === saved.url)
          .map(affected => ({
            ruleId: rule.rule,
            wcagConformance: rule.conformance,
            occurrencesPassed: affected.items.length,
          })),
      );
      return {
        ...saved,
        typesOfIssues,
        totalOccurrencesPassed: typesOfIssues.reduce(
          (sum, rule) => sum + rule.occurrencesPassed,
          0,
        ),
      };
    }),
    pagesNotAffected: [],
  };
  delete pair.scanItems.passed;
  return pair;
}

test('latest outcome wins by end time, including newer failures and recovered successes', async () => {
  const older = report(1, ['a', 'b'], [['c', 403]]);
  const newer = report(2, ['a', 'c'], [['b', 500]]);
  newer.scanItems.mustFix.rules = [];
  addRule(newer, 'needsReview', 'color-contrast', ['c'], 2, '<p>Review me</p>');
  const result = await mergeScanResults([newer, older]);
  assert.deepEqual(result.scanData.pagesScanned.map(saved => saved.url).sort(), [
    url('a'),
    url('c'),
  ]);
  assert.equal(result.scanData.pagesNotScanned[0].url, url('b'));
  assert.equal(result.scanData.pagesNotScanned[0].httpStatusCode, 500);
  assert.equal(result.scanData.totalPagesScanned, 2);
  assert.equal(result.scanData.totalPagesNotScanned, 1);
  assert.equal(result.scanData.totalItems, 6);
  assert.equal(result.scanItems.mustFix.totalItems, 0);
  assert.equal(result.scanItems.needsReview.totalItems, 2);
  assert.deepEqual(result.scanData.wcagViolations, []);
  assert.equal(result.scanData.topTenIssues.length, 0);
  assert.equal(result.scanData.scanPagesDetail.pagesAffected[0].url, url('c'));
  assert.equal(result.scanData.scanPagesDetail.pagesNotAffected[0].url, url('a'));
  assert.equal(result.scanData.siteName, 'Scan 2');
  assert.equal(result.scanData.startTime, '2026-01-01T00:00:00.000Z');
  assert.equal(result.scanData.endTime, '2026-01-02T00:01:00.000Z');
  assert.equal(result.scanData.wcagPassPercentage.totalWcagViolationsAA, 0);
  assert.equal(result.scanData.issuesPercentage.totalRulesMustFix > 0, true);
});

test('new successful findings replace the entire older page, including resolved violations', async () => {
  const older = report(1, ['a']);
  const newer = report(2, ['a']);
  newer.scanItems.mustFix.rules = [];
  const result = await mergeScanResults([older, newer]);
  assert.equal(result.scanItems.mustFix.rules.length, 0);
  assert.equal(result.scanItems.passed.totalItems, 2);
  assert.equal(result.scanData.totalItems, 2);
  assert.equal(result.scanData.topFiveMostIssues[0].totalIssues, 0);
  assert.equal(result.scanData.scanPagesDetail.pagesAffected.length, 0);
  assert.equal(result.scanData.mergeMetadata.passedDetailsComplete, true);
});

test('shared rules and HTML groups retain unique pages from multiple sources', async () => {
  const result = await mergeScanResults([report(1, ['a']), report(2, ['b'])]);
  const rule = result.scanItems.mustFix.rules[0];
  assert.equal(rule.totalItems, 2);
  assert.equal(rule.pagesAffectedCount, 2);
  assert.equal(result.scanItems.mustFix.totalRuleIssues, 1);
  assert.deepEqual(rule.htmlGroups['<img>\u0000img'].pageUrls.sort(), [url('a'), url('b')]);
  assert.equal(rule.htmlGroups.stale, undefined);
  assert.equal(result.scanData.topTenIssues[0].totalItems, 2);
  assert.equal(result.scanData.scanPagesDetail.scannedPagesCount, 2);
});

test('success wins within one pair, and duplicate page records do not inflate totals', async () => {
  const pair = report(
    1,
    ['a'],
    [
      ['a', 403],
      ['b', 404],
      ['b', 500],
    ],
  );
  pair.scanData.pagesScanned.push(structuredClone(pair.scanData.pagesScanned[0]));
  pair.scanItems.mustFix.rules[0].pagesAffected.push(
    structuredClone(pair.scanItems.mustFix.rules[0].pagesAffected[0]),
  );
  const result = await mergeScanResults([pair, pair]);
  assert.equal(result.scanData.totalPagesScanned, 1);
  assert.equal(result.scanData.totalPagesNotScanned, 1);
  assert.equal(result.scanData.pagesNotScanned[0].httpStatusCode, 500);
  assert.equal(result.scanItems.mustFix.totalItems, 1);
  assert.equal(result.scanData.totalItems, 3);
});

test('equal timestamps use the later input pair', async () => {
  const success = report(1, ['a']);
  const failure = report(1, [], [['a', 403]]);
  assert.equal((await mergeScanResults([success, failure])).scanData.totalPagesScanned, 0);
  assert.equal((await mergeScanResults([failure, success])).scanData.totalPagesScanned, 1);
});

test('URL identity preserves query strings and does not collapse redirect aliases', async () => {
  const names = ['https://example.test/?id=1', 'https://example.test/?id=2'];
  const pair = report(1, names);
  pair.scanData.pagesScanned.forEach(saved => {
    saved.actualUrl = 'https://example.test/landing';
  });
  assert.equal((await mergeScanResults([pair])).scanData.totalPagesScanned, 2);
});

test('omitted passed items recover counts from per-page summaries without inventing item details', async () => {
  const pair = omitPassedItems(report(1, ['a', 'b']));
  const result = await mergeScanResults([pair]);
  assert.equal(result.scanItems.passed.totalItems, 4);
  assert.equal(result.scanData.totalItems, 6);
  assert.equal(result.scanData.scanPagesDetail.pagesAffected[0].totalOccurrencesPassed, 2);
  assert.equal(result.scanItems.passed.rules[0].pagesAffected[0].items, undefined);
  assert.equal(result.scanData.mergeMetadata.passedCountsComplete, true);
  assert.equal(result.scanData.mergeMetadata.passedDetailsComplete, false);
  assert.equal(result.scanData.mergeMetadata.warnings.length, 1);
  const again = await mergeScanResults([JSON.parse(JSON.stringify(result))]);
  assert.equal(again.scanData.totalItems, 6);
  assert.equal(again.scanData.mergeMetadata.passedDetailsComplete, false);
});

test('unavailable passed counts remain explicit across repeated merges', async () => {
  const pair = report(1, ['a']);
  delete pair.scanItems.passed;
  let result = await mergeScanResults([pair]);
  for (let repeat = 0; repeat < 3; repeat++) {
    assert.equal(result.scanData.mergeMetadata.passedCountsComplete, false);
    assert.deepEqual(result.scanData.mergeMetadata.missingPassedCountUrls, [url('a')]);
    assert.equal(result.scanData.mergeMetadata.warnings.length, 2);
    assert.equal(result.scanData.totalItems, 1);
    result = await mergeScanResults([JSON.parse(JSON.stringify(result))]);
  }
});

test('passed counts follow the winning source rather than adding earlier versions', async () => {
  const older = report(1, ['a', 'b']);
  const newer = report(2, ['a']);
  newer.scanItems.passed.rules = [];
  addRule(newer, 'passed', 'html-has-lang', ['a'], 3);
  const result = await mergeScanResults([older, omitPassedItems(newer)]);
  assert.equal(result.scanItems.passed.totalItems, 5);
  assert.deepEqual(result.scanData.mergeMetadata.missingPassedDetailUrls, [url('a')]);
  assert.equal(result.scanData.mergeMetadata.passedCountsComplete, true);
});

test('all-failed input has no successful findings or stale scores', async () => {
  const result = await mergeScanResults([
    report(
      1,
      [],
      [
        ['a', 410],
        ['b', 403],
      ],
    ),
  ]);
  assert.equal(result.scanData.totalItems, 0);
  assert.equal(result.scanData.totalPagesScanned, 0);
  assert.equal(result.scanData.totalPagesNotScanned, 2);
  assert.ok(categories.every(category => result.scanItems[category].rules.length === 0));
  assert.equal(result.scanData.mergeMetadata.passedCountsComplete, true);
});

test('keyed legacy rules and affected-page maps are normalized', async () => {
  const pair = report(1, ['a']);
  for (const category of categories) {
    pair.scanItems[category].rules = Object.fromEntries(
      pair.scanItems[category].rules.map(rule => {
        const { rule: id, ...rest } = rule;
        return [
          id,
          {
            ...rest,
            pagesAffected: Object.fromEntries(
              rule.pagesAffected.map(saved => {
                const { url, ...detail } = saved;
                return [url, detail];
              }),
            ),
          },
        ];
      }),
    );
  }
  const result = await mergeScanResults([pair]);
  assert.equal(result.scanItems.mustFix.rules[0].rule, 'image-alt');
  assert.equal(result.scanItems.mustFix.rules[0].pagesAffected[0].url, url('a'));
  assert.equal(result.scanData.totalItems, 3);
});

test('inputs are unchanged and returned JSON does not alias their findings', async () => {
  const input = [report(1, ['a']), report(2, ['b'])];
  const before = JSON.stringify(input);
  const result = await mergeScanResults(input);
  result.scanItems.mustFix.rules[0].pagesAffected[0].items[0].html = 'changed';
  assert.equal(JSON.stringify(input), before);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('incompatible viewports and enabled checks fail explicitly', async () => {
  for (const change of [
    pair => {
      pair.scanData.deviceChosen = 'Mobile';
    },
    pair => {
      pair.scanData.viewport = 'Mobile';
    },
    pair => {
      pair.scanData.cypressScanAboutMetadata = { viewport: { width: 400, height: 800 } };
    },
    pair => {
      pair.scanData.advancedScanOptionsSummaryItems.showEnableWcagAaa = true;
    },
    pair => {
      pair.scanData.advancedScanOptionsSummaryItems.showEnableCustomChecks = false;
    },
  ]) {
    const newer = report(2, ['b']);
    change(newer);
    await assert.rejects(
      mergeScanResults([report(1, ['a']), newer]),
      /different devices, viewports or enabled check settings/,
    );
  }
});

test('invalid dates, missing full findings and unsupported custom steps fail explicitly', async () => {
  await assert.rejects(mergeScanResults([]), /At least one/);
  await assert.rejects(mergeScanResults([{}]), /scanData/);
  const badDate = report(1, ['a']);
  badDate.scanData.endTime = 'invalid';
  await assert.rejects(mergeScanResults([badDate]), /Invalid date/);
  badDate.scanData.endTime = '2025-01-01T00:00:00Z';
  await assert.rejects(mergeScanResults([badDate]), /end precedes start/);
  const light = report(1, ['a']);
  delete light.scanItems.mustFix.rules[0].pagesAffected[0].items;
  await assert.rejects(mergeScanResults([light]), /Full scanItems findings are required/);
  const orphan = report(1, ['a']);
  orphan.scanItems.mustFix.rules[0].pagesAffected[0].url = url('missing');
  await assert.rejects(mergeScanResults([orphan]), /unscanned URL/);
  const custom = report(1, ['a']);
  custom.scanData.scanType = 'Custom';
  await assert.rejects(mergeScanResults([custom]), /step identity/);
});
