import type { PageInfo, ScanHistoryDetails } from './types.js';

const categories = [
  'newWcagMustFix',
  'newWcagGoodToFix',
  'newWcagNeedsReview',
  'newWcagPassedChecks',
] as const;

type AttemptDiscoveries = { attemptNumber: number } & Partial<
  Record<(typeof categories)[number], Record<string, number[]>>
>;

/** Group first discoveries by zero-based index in this report's scanData.pagesScanned. */
export function buildScanWcagDiscoveriesByAttempt(history: ScanHistoryDetails, pagesScanned: PageInfo[]) {
  const pageIndexes = new Map(pagesScanned.map(({ url }, index) => [url, index]));
  const attempts = history.attempts.map(({ attemptNumber, pageOutcomes }) => {
    const discoveries: AttemptDiscoveries = { attemptNumber };
    for (const page of pageOutcomes) {
      if (page.status !== 'scanned') continue;
      const index = pageIndexes.get(page.url);
      for (const category of categories) {
        for (const tag of page[category] ?? []) {
          if (index === undefined) {
            throw new Error(`Missing scanned page for WCAG discovery: ${page.url}`);
          }
          if (!/^wcag[0-9]{3,4}$/.test(tag)) {
            throw new Error(`Invalid WCAG criterion: ${tag}`);
          }
          const criteria = (discoveries[category] ??= {});
          (criteria[tag] ??= []).push(index);
        }
      }
    }
    return discoveries;
  });
  return { attempts };
}
