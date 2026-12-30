// Synthetic findings for report generation tests; this fixture does not run axe.
import { randomBytes } from 'node:crypto';

export function createReportResults({ pageCount = 5, largeHtml = false, omitPassed = false } = {}) {
  const url = number => `https://example.test/page-${number}`;
  const page = number => ({
    url: url(number),
    actualUrl: url(number),
    pageTitle: `Page ${number}`,
  });
  const firstEnd = Math.ceil(pageCount * 0.6);
  const overlapStart = Math.ceil(pageCount * 0.5);
  const html = new Map(
    Array.from({ length: pageCount }, (_, index) => [
      index + 1,
      largeHtml
        ? `<img data-fixture="${randomBytes(4096).toString('base64')}">`
        : '<img src="test.png">',
    ]),
  );

  function source(day, numbers, failures, cleanPage) {
    const items = Object.fromEntries(
      ['mustFix', 'goodToFix', 'needsReview', 'passed'].map(category => [
        category,
        {
          description: category,
          totalItems: 0,
          totalRuleIssues: 0,
          rules: [],
        },
      ]),
    );
    const affected = numbers.filter(number => number !== cleanPage);
    const issueItem = number => ({
      html: html.get(number),
      message: 'Add alternative text',
      xpath: 'img',
      screenshotPath: '',
    });
    items.mustFix = {
      description: 'Must fix',
      totalItems: affected.length,
      totalRuleIssues: 1,
      rules: [
        {
          rule: 'image-alt',
          description: 'Images need alternative text',
          axeImpact: 'serious',
          helpUrl: 'https://example.test/help',
          conformance: ['wcag2a', 'wcag111'],
          totalItems: affected.length,
          pagesAffected: affected.map(number => ({ ...page(number), items: [issueItem(number)] })),
        },
      ],
    };
    items.passed = {
      description: 'Passed',
      totalItems: numbers.length * 2,
      totalRuleIssues: 1,
      rules: [
        {
          rule: 'html-has-lang',
          description: 'Document language',
          axeImpact: '',
          helpUrl: 'https://example.test/lang',
          conformance: ['wcag2a', 'wcag311'],
          totalItems: numbers.length * 2,
          pagesAffected: numbers.map(number => ({
            ...page(number),
            items: [1, 2].map(() => ({
              html: '<html lang="en">',
              xpath: 'html',
              message: '',
              screenshotPath: '',
            })),
          })),
        },
      ],
    };
    const scanData = {
      startTime: `2026-01-0${day}T00:00:00Z`,
      endTime: `2026-01-0${day}T00:01:00Z`,
      siteName: 'Report fixture',
      urlScanned: url(1),
      scanType: 'Website',
      deviceChosen: 'Desktop',
      viewport: 'Desktop',
      oobeeAppVersion: '0.11.27',
      pagesScanned: numbers.map(page),
      pagesNotScanned: failures.map(([number, status]) => ({
        ...page(number),
        httpStatusCode: status,
        metadata: `HTTP ${status}`,
      })),
      advancedScanOptionsSummaryItems: { showEnableCustomChecks: true, showEnableWcagAaa: false },
      cypressScanAboutMetadata: { viewport: { width: 1280, height: 720 } },
      scanPagesDetail: {
        pagesAffected: numbers.map(number => ({
          ...page(number),
          totalOccurrencesPassed: 2,
          typesOfIssues: [
            {
              ruleId: 'html-has-lang',
              wcagConformance: ['wcag2a', 'wcag311'],
              occurrencesPassed: 2,
            },
          ],
        })),
        pagesNotAffected: [],
      },
    };
    if (omitPassed) delete items.passed;
    return { scanData, scanItems: items };
  }

  return {
    results: [
      source(
        1,
        Array.from({ length: firstEnd }, (_, index) => index + 1),
        [[firstEnd + 1, 403]],
      ),
      source(
        2,
        Array.from({ length: pageCount - overlapStart + 1 }, (_, index) => index + overlapStart),
        [
          [1, 500],
          [pageCount + 1, 403],
        ],
        overlapStart,
      ),
    ],
    expected: {
      scanned: pageCount - 1,
      unscanned: 2,
      issues: pageCount - 2,
      passed: (pageCount - 1) * 2,
      cleanUrl: url(overlapStart),
      failedUrl: url(1),
    },
  };
}
