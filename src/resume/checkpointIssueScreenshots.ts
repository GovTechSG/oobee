import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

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

    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const temporaryPath = `${destination}.${randomUUID()}.tmp`;

    try {
      const handle = await open(temporaryPath, 'wx', 0o600);

      try {
        await handle.writeFile(image);
        await handle.sync();
      } finally {
        await handle.close();
      }

      await rename(temporaryPath, destination);
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => {});
    }
  }
}

function validateIssueScreenshotPath(value: unknown): asserts value is string {
  const isValidIssueScreenshotPath =
    typeof value === 'string' && /^elemScreenshots\/html\/[a-f0-9]{64}\.jpeg$/.test(value);

  if (!isValidIssueScreenshotPath) {
    throw new Error(`Invalid saved issue screenshot reference: ${String(value)}`);
  }
}

async function readIssueScreenshot(directory: string, screenshotPath: string): Promise<Buffer> {
  validateIssueScreenshotPath(screenshotPath);
  const file = path.join(directory, screenshotPath);

  if (!(await lstat(file)).isFile()) {
    throw new Error(`Saved issue screenshot must be a regular file: ${screenshotPath}`);
  }

  const image = await readFile(file);
  const digest = createHash('sha256').update(image).digest('hex');

  if (screenshotPath !== `elemScreenshots/html/${digest}.jpeg`) {
    throw new Error(`Invalid saved issue screenshot content: ${screenshotPath}`);
  }

  return image;
}
