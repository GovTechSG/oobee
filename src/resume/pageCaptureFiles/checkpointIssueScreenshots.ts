import path from 'node:path';
import { readCheckpointFile, writeCheckpointFile } from '../checkpointFileStorage.js';
import { IssueScreenshotDirectories } from '../../constants/scanCapturePaths.js';

type ScreenshotFindings = Partial<
  Record<
    'mustFix' | 'goodToFix' | 'needsReview' | 'passed',
    { rules?: Record<string, { items?: { screenshotPath?: unknown }[] }> }
  >
>;

/** Keep the report's relative paths while retaining only referenced issue screenshots. */
export function collectIssueScreenshotPaths(findings: unknown): string[] {
  const screenshotPaths = new Set<string>();

  for (const category of ['mustFix', 'goodToFix', 'needsReview', 'passed'] as const) {
    const rules = (findings as ScreenshotFindings)?.[category]?.rules;

    for (const rule of Object.values(rules ?? {})) {
      for (const item of rule.items ?? []) {
        if (item.screenshotPath === undefined || item.screenshotPath === '') {
          continue;
        }

        validateIssueScreenshotPath(item.screenshotPath);
        screenshotPaths.add(item.screenshotPath);
      }
    }
  }

  return [...screenshotPaths];
}

/** Change only parsed report data; saved findings remain immutable. */
export function prefixReportScreenshotPaths(findings: unknown, directory: string): void {
  for (const category of ['mustFix', 'goodToFix', 'needsReview', 'passed'] as const) {
    for (const rule of Object.values((findings as ScreenshotFindings)?.[category]?.rules ?? {})) {
      for (const item of rule.items ?? []) {
        if (item.screenshotPath === undefined || item.screenshotPath === '') continue;
        validateIssueScreenshotPath(item.screenshotPath);
        item.screenshotPath = `${directory}/${item.screenshotPath}`;
      }
    }
  }
}

/** Validate every referenced image before replacing the current attempt's state. */
export async function validateIssueScreenshots(
  directory: string,
  screenshotPaths: Iterable<string>,
): Promise<void> {
  for (const screenshotPath of new Set(screenshotPaths)) {
    await readIssueScreenshot(directory, screenshotPath);
  }
}

/** Copy immutable images before publishing findings or reports that reference them. */
export async function copyIssueScreenshots(
  sourceDirectory: string,
  destinationDirectory: string,
  screenshotPaths: Iterable<string>,
): Promise<void> {
  for (const screenshotPath of new Set(screenshotPaths)) {
    const image = await readIssueScreenshot(sourceDirectory, screenshotPath);
    const destination = path.resolve(destinationDirectory, screenshotPath);

    if (path.resolve(sourceDirectory, screenshotPath) === destination) {
      continue;
    }

    await writeCheckpointFile(destinationDirectory, screenshotPath, image);
  }
}

function validateIssueScreenshotPath(value: unknown): asserts value is string {
  const isValidIssueScreenshotPath =
    typeof value === 'string' &&
    value.startsWith(`${IssueScreenshotDirectories.Html}/`) &&
    /^[a-f0-9]{64}\.jpeg$/.test(value.slice(IssueScreenshotDirectories.Html.length + 1));

  if (!isValidIssueScreenshotPath) {
    throw new Error(`Invalid saved issue screenshot reference: ${String(value)}`);
  }
}

async function readIssueScreenshot(directory: string, screenshotPath: string): Promise<Buffer> {
  validateIssueScreenshotPath(screenshotPath);
  return readCheckpointFile(directory, screenshotPath, path.parse(screenshotPath).name);
}
