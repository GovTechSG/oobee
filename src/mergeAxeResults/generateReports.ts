import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import constants, {
  ScannerTypes,
  disabilityBadgesMap,
} from '../constants/constants.js';
import { oobeeAiHtmlETL, oobeeAiRules } from '../constants/oobeeAi.js';
import { formatInspectPresetScanDate } from '../inspectPresetScan.js';
import { formatAboutStartTime } from '../mergeAxeResults.js';
import { sanitizeReportTitle } from '../reportMetadata/reportMetadata.js';
import { ItemsStore } from './itemsStore.js';
import { writeJsonFileAndCompressedJsonFile } from './jsonArtifacts.js';
import { mergeScanResults } from './mergeScanResults.js';
import { buildScanWcagDiscoveriesByAttempt } from './scanWcagDiscoveriesByAttempt.js';
import type { MergeMetadata, MergedScanResults, ScanResultPair } from './mergeScanResults.js';
import { writeHTML, writeReportArtifacts } from './reportArtifacts.js';
import itemTypeDescription from '../constants/itemTypeDescription.js';
import type { AllIssues, PageInfo, RuleInfo } from './types.js';
import { getLanguage, getWcagClauses, getRuleTexts } from '../i18n/index.js';

export type GenerateReportsOptions = {
  results: readonly ScanResultPair[];
  outputDirectory: string;
  preferredBrowser?: string;
  generateJsonFiles?: boolean;
};

export type GeneratedReports = {
  outputDirectory: string;
  htmlPath: string;
  pdfPath: string;
  csvPath: string;
  scanDataPath?: string;
  scanHistoryPath?: string;
  scanWcagDiscoveriesByAttemptPath?: string;
  scanItemsPath?: string;
  mergeMetadata: MergeMetadata;
};

export type GeneratedHtmlPreview = {
  outputDirectory: string;
  htmlPath: string;
  htmlOnly: true;
};

type ReportInput = {
  scanData: Record<string, unknown> &
    Pick<
      MergedScanResults['scanData'],
      | 'startTime'
      | 'endTime'
      | 'pagesScanned'
      | 'pagesNotScanned'
      | 'totalPagesScanned'
      | 'totalPagesNotScanned'
      | 'totalItems'
    >;
  scanItems: MergedScanResults['scanItems'];
};

/** Restore runtime-only functions and current template reference maps after JSON merging. */
function prepareReport(merged: ReportInput, storagePath: string): AllIssues {
  const { startTime, endTime: savedEndTime, ...savedMetadata } = merged.scanData;
  const metadata = savedMetadata as Partial<AllIssues>;
  const lang = metadata.lang || getLanguage();
  const ruleTexts = getRuleTexts(lang);
  const { oobeeAppVersion: _version, ...items } = merged.scanItems;
  const endTime = new Date(savedEndTime);

  return {
    ...metadata,
    lang,
    storagePath,
    oobeeAi: { htmlETL: oobeeAiHtmlETL, rules: oobeeAiRules },
    siteName: sanitizeReportTitle(metadata.siteName ?? ''),
    urlScanned: metadata.urlScanned ?? '',
    scanType: metadata.scanType ?? ScannerTypes.WEBSITE,
    startTime: new Date(startTime),
    endTime,
    deviceChosen: metadata.deviceChosen ?? 'Desktop',
    viewport: metadata.viewport ?? metadata.deviceChosen ?? 'Desktop',
    formatAboutStartTime,
    isCustomFlow: metadata.scanType === ScannerTypes.CUSTOM,
    customFlowLabel: metadata.customFlowLabel ?? '',
    isInspectPresetScan: metadata.isInspectPresetScan ?? false,
    inspectPresetScanDate: formatInspectPresetScanDate(endTime),
    oobeeAppVersion: metadata.oobeeAppVersion ?? '',
    cypressScanAboutMetadata: metadata.cypressScanAboutMetadata ?? {},
    pagesScanned: merged.scanData.pagesScanned,
    pagesNotScanned: merged.scanData.pagesNotScanned,
    totalPagesScanned: merged.scanData.totalPagesScanned,
    totalPagesNotScanned: merged.scanData.totalPagesNotScanned,
    totalItems: merged.scanData.totalItems,
    items,
    topFiveMostIssues: metadata.topFiveMostIssues ?? [],
    topTenPagesWithMostIssues: metadata.topTenPagesWithMostIssues ?? [],
    topTenIssues: metadata.topTenIssues ?? [],
    wcagViolations: metadata.wcagViolations ?? [],
    advancedScanOptionsSummaryItems: { ...metadata.advancedScanOptionsSummaryItems },
    scanPagesDetail: metadata.scanPagesDetail ?? {
      pagesAffected: [],
      pagesNotAffected: [],
      scannedPagesCount: 0,
      pagesNotScanned: [],
      pagesNotScannedCount: 0,
    },
    wcagLinks: constants.wcagLinks,
    wcagClauses: getWcagClauses(lang),
    wcagCriteriaLabels: constants.wcagCriteriaLabels,
    a11yRuleShortDescriptionMap: ruleTexts.shortDescriptionMap,
    disabilityBadgesMap,
    a11yRuleLongDescriptionMap: ruleTexts.longDescriptionMap,
    a11yRuleStepByStepGuide: ruleTexts.stepByStepGuide,
  };
}

/**
 * Generate all report formats from one or more exported result pairs.
 * Own only a fresh output directory and its temporary ItemsStore; never change
 * Crawlee storage, source reports or the active scan's global export directory.
 */
export async function generateReports({
  results,
  outputDirectory,
  preferredBrowser,
  generateJsonFiles = true,
}: GenerateReportsOptions): Promise<GeneratedReports> {
  if (typeof outputDirectory !== 'string' || !outputDirectory.trim()) {
    throw new Error('An output directory is required.');
  }

  const merged = await mergeScanResults(results);
  if (!merged.scanData.mergeMetadata.passedCountsComplete) {
    throw new Error(
      'Cannot generate complete reports: passed counts are unavailable for some pages. Supply full findings or scanData.scanPagesDetail with per-rule passed counts.',
    );
  }

  const storagePath = path.resolve(outputDirectory);
  const allIssues = prepareReport(merged, storagePath);
  await fs.mkdir(path.dirname(storagePath), { recursive: true });
  // Do not overwrite an existing report or accidentally clean another run's ItemsStore.
  await fs.mkdir(storagePath);

  try {
    const itemsStore = new ItemsStore(storagePath);

    try {
      for (const category of ['mustFix', 'goodToFix', 'needsReview'] as const) {
        for (const rule of allIssues.items[category].rules) {
          for (const page of rule.pagesAffected) {
            await itemsStore.appendPageItems(category, rule.rule, {
              url: page.url,
              pageTitle: page.pageTitle,
              items: page.items!,
              ...('filePath' in page && { filePath: String(page.filePath) }),
            });
            // Counts/HTML groups stay in memory; writers retrieve full items from disk.
            delete page.items;
          }
        }
      }

      await writeReportArtifacts({
        allIssues,
        scanHistory: merged.scanHistory,
        storagePath,
        itemsStore,
        randomToken: randomUUID(),
        preferredBrowser,
        generateJsonFiles,
      });
      const pdfPath = path.join(storagePath, 'summary.pdf');
      // The existing PDF helper logs launch/render failures; do not report success
      // from this entry point unless the requested PDF was actually produced.
      if (!(await fs.stat(pdfPath).catch(() => undefined))?.size) {
        throw new Error(
          'Report generation did not produce a non-empty summary.pdf. Check the PDF browser logs.',
        );
      }
      return {
        outputDirectory: storagePath,
        htmlPath: path.join(storagePath, 'report.html'),
        pdfPath,
        csvPath: path.join(storagePath, 'report.csv'),
        ...(generateJsonFiles && {
          scanDataPath: path.join(storagePath, 'scanData.json'),
          ...(merged.scanHistory && {
            scanHistoryPath: path.join(storagePath, 'scanHistory.json'),
            scanWcagDiscoveriesByAttemptPath: path.join(storagePath, 'scanWcagDiscoveriesByAttempt.json'),
          }),
          scanItemsPath: path.join(storagePath, 'scanItems.json'),
        }),
        mergeMetadata: merged.scanData.mergeMetadata,
      };
    } finally {
      await itemsStore.cleanup();
    }
  } catch (error) {
    // mkdir above succeeded, so this run owns the entire output directory.
    await fs.rm(storagePath, { recursive: true, force: true });
    throw error;
  }
}

/** Regenerate report.html from saved results to preview EJS/CSS changes without rescanning. */
export async function generateHtmlPreview({
  result,
  outputDirectory,
}: {
  result: ScanResultPair;
  outputDirectory: string;
}): Promise<GeneratedHtmlPreview> {
  if (typeof outputDirectory !== 'string' || !outputDirectory.trim()) {
    throw new Error('An output directory is required.');
  }

  if (
    !result?.scanData ||
    !result.scanItems ||
    typeof result.scanData !== 'object' ||
    typeof result.scanItems !== 'object' ||
    Array.isArray(result.scanData) ||
    Array.isArray(result.scanItems)
  ) {
    throw new Error('HTML preview requires one saved scanData / scanItems pair.');
  }

  const data = structuredClone(result.scanData);
  const savedItems = structuredClone(result.scanItems);
  const count = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
  const entries = (value: unknown): [string, Record<string, unknown>][] => {
    if (!value || typeof value !== 'object') {
      return [];
    }

    return Object.entries(value).map(([key, entry]) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('Invalid rule or page in saved HTML preview data.');
      }

      return [key, entry as Record<string, unknown>];
    });
  };

  const category = (name: keyof AllIssues['items']): AllIssues['items'][typeof name] => {
    const raw = savedItems[name] as Record<string, unknown> | undefined;
    const rules = entries(raw?.rules).map(([key, rule]) => {
      const pagesAffected = entries(rule.pagesAffected).map(([url, page]) => ({
        ...page,
        url: typeof page.url === 'string' ? page.url : url,
        pageTitle: typeof page.pageTitle === 'string' ? page.pageTitle : '',
        itemsCount: count(page.itemsCount, Array.isArray(page.items) ? page.items.length : 0),
      })) as PageInfo[];

      return {
        ...rule,
        rule: typeof rule.rule === 'string' ? rule.rule : key,
        description: typeof rule.description === 'string' ? rule.description : key,
        axeImpact: typeof rule.axeImpact === 'string' ? rule.axeImpact : '',
        helpUrl: typeof rule.helpUrl === 'string' ? rule.helpUrl : '',
        conformance: Array.isArray(rule.conformance) ? rule.conformance : [],
        pagesAffected,
        pagesAffectedCount: pagesAffected.length,
        totalItems: count(
          rule.totalItems,
          pagesAffected.reduce((sum, page) => sum + (page.itemsCount ?? 0), 0),
        ),
      } as RuleInfo;
    });

    return {
      description:
        typeof raw?.description === 'string' ? raw.description : itemTypeDescription[name],
      totalItems: count(
        raw?.totalItems,
        rules.reduce((sum, rule) => sum + rule.totalItems, 0),
      ),
      totalRuleIssues: count(raw?.totalRuleIssues, rules.length),
      rules,
    };
  };

  const items: AllIssues['items'] = {
    mustFix: category('mustFix'),
    goodToFix: category('goodToFix'),
    needsReview: category('needsReview'),
    passed: category('passed'),
  };

  if (savedItems.passed === undefined) {
    const detail = data.scanPagesDetail as
      | { pagesAffected?: unknown[]; pagesNotAffected?: unknown[] }
      | undefined;
    const byRule = new Map<string, RuleInfo>();
    const descriptions: Readonly<Record<string, string>> = getRuleTexts(
      typeof data.lang === 'string' ? data.lang : getLanguage(),
    ).shortDescriptionMap;
    for (const [key, summary] of entries([
      ...(detail?.pagesAffected ?? []),
      ...(detail?.pagesNotAffected ?? []),
    ])) {
      for (const [, issue] of entries(summary.typesOfIssues)) {
        const occurrences = count(issue.occurrencesPassed, 0);

        if (!occurrences || typeof issue.ruleId !== 'string') {
          continue;
        }

        const rule: RuleInfo = byRule.get(issue.ruleId) ?? {
          rule: issue.ruleId,
          description: descriptions[issue.ruleId] ?? issue.ruleId,
          axeImpact: '',
          helpUrl: '',
          conformance: Array.isArray(issue.wcagConformance)
            ? (issue.wcagConformance as string[])
            : [],
          totalItems: 0,
          pagesAffectedCount: 0,
          pagesAffected: [],
        };
        rule.totalItems += occurrences;
        rule.pagesAffected.push({
          url: String(summary.url ?? key),
          actualUrl: String(summary.url ?? key),
          pageTitle: String(summary.pageTitle ?? ''),
          itemsCount: occurrences,
        });
        rule.pagesAffectedCount = rule.pagesAffected.length;
        byRule.set(rule.rule, rule);
      }
    }
    items.passed.rules = [...byRule.values()];
    items.passed.totalRuleIssues = byRule.size;
    items.passed.totalItems = items.passed.rules.reduce((sum, rule) => sum + rule.totalItems, 0);
  }

  const pagesScanned = Array.isArray(data.pagesScanned) ? (data.pagesScanned as PageInfo[]) : [];
  const pagesNotScanned = Array.isArray(data.pagesNotScanned)
    ? (data.pagesNotScanned as PageInfo[])
    : [];
  const startTime = new Date(String(data.startTime));
  const endTime = new Date(String(data.endTime));

  if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(endTime.getTime())) {
    throw new Error('HTML preview requires valid saved startTime and endTime values.');
  }

  const storagePath = path.resolve(outputDirectory);
  const allIssues = prepareReport(
    {
      scanData: {
        ...data,
        startTime: startTime.toISOString(),
        endTime: endTime.toISOString(),
        pagesScanned,
        pagesNotScanned,
        totalPagesScanned: count(data.totalPagesScanned, pagesScanned.length),
        totalPagesNotScanned: count(data.totalPagesNotScanned, pagesNotScanned.length),
        totalItems: count(
          data.totalItems,
          Object.values(items).reduce((sum, item) => sum + item.totalItems, 0),
        ),
      },
      scanItems: { ...items, oobeeAppVersion: String(data.oobeeAppVersion ?? '') },
    },
    storagePath,
  );
  await fs.mkdir(path.dirname(storagePath), { recursive: true });
  await fs.mkdir(storagePath);

  try {
    const temporary = await fs.mkdtemp(path.join(storagePath, '.html-preview-'));

    try {
      const { items: _items, ...scanData } = allIssues;
      const { base64FilePath } = await writeJsonFileAndCompressedJsonFile(
        scanData,
        temporary,
        'scanData',
      );
      const discoveryFiles =
        allIssues.resumeScanHistory && result.scanHistory
          ? await writeJsonFileAndCompressedJsonFile(
              buildScanWcagDiscoveriesByAttempt(result.scanHistory, pagesScanned),
              temporary,
              'scanWcagDiscoveriesByAttempt',
            )
          : undefined;
      await writeHTML(
        allIssues,
        storagePath,
        'report',
        base64FilePath,
        undefined,
        discoveryFiles?.base64FilePath,
      );
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
    return {
      outputDirectory: storagePath,
      htmlPath: path.join(storagePath, 'report.html'),
      htmlOnly: true,
    };
  } catch (error) {
    // Existing directories are rejected before entering this block.
    await fs.rm(storagePath, { recursive: true, force: true });
    throw error;
  }
}
