import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import constants, {
  ScannerTypes,
  WCAGclauses,
  a11yRuleShortDescriptionMap,
  disabilityBadgesMap,
  a11yRuleLongDescriptionMap,
  a11yRuleStepByStepGuide,
} from '../constants/constants.js';
import { oobeeAiHtmlETL, oobeeAiRules } from '../constants/oobeeAi.js';
import { formatInspectPresetScanDate } from '../inspectPresetScan.js';
import { formatAboutStartTime } from '../mergeAxeResults.js';
import { sanitizeReportTitle } from '../reportMetadata/reportMetadata.js';
import { ItemsStore } from './itemsStore.js';
import { mergeScanResults } from './mergeScanResults.js';
import type { MergeMetadata, MergedScanResults, ScanResultPair } from './mergeScanResults.js';
import { writeReportArtifacts } from './reportArtifacts.js';
import type { AllIssues } from './types.js';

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
  scanItemsPath?: string;
  mergeMetadata: MergeMetadata;
};

/** Restore runtime-only functions and current template reference maps after JSON merging. */
function prepareReport(merged: MergedScanResults, storagePath: string): AllIssues {
  const {
    startTime,
    endTime: savedEndTime,
    ...savedMetadata
  } = merged.scanData;
  const metadata = savedMetadata as Partial<AllIssues>;
  const { oobeeAppVersion: _version, ...items } = merged.scanItems;
  const endTime = new Date(savedEndTime);

  return {
    ...metadata,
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
    isCustomFlow: false,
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
    wcagClauses: WCAGclauses,
    wcagCriteriaLabels: constants.wcagCriteriaLabels,
    a11yRuleShortDescriptionMap,
    disabilityBadgesMap,
    a11yRuleLongDescriptionMap,
    a11yRuleStepByStepGuide,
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
        scanItemsPath: path.join(storagePath, 'scanItems.json'),
      }),
      mergeMetadata: merged.scanData.mergeMetadata,
    };
  } finally {
    await itemsStore.cleanup();
  }
}
