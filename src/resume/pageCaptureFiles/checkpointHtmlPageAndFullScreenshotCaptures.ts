import { createHash } from 'node:crypto';
import path from 'node:path';
import { getUrlHash, type PageCaptureEntry } from '../../crawlers/pageCapture.js';
import { readCheckpointFile, writeCheckpointFile } from '../checkpointFileStorage.js';
import {
  PageCaptureRootDirectory,
  PageCaptureSubdirectories,
} from '../../constants/scanCapturePaths.js';

// Retain DOM HTML and full-page screenshots, plus optional computed-style JSON files.
const captureFileLocations = {
  desktopDom: [PageCaptureSubdirectories.DesktopDom, 'html'],
  mobileDom: [PageCaptureSubdirectories.MobileDom, 'html'],
  desktopScreenshot: [PageCaptureSubdirectories.DesktopScreenshot, 'png'],
  mobileScreenshot: [PageCaptureSubdirectories.MobileScreenshot, 'png'],
  desktopComputedStyles: [PageCaptureSubdirectories.DesktopComputedStyles, 'json'],
  mobileComputedStyles: [PageCaptureSubdirectories.MobileComputedStyles, 'json'],
} as const;

type CaptureFileField = keyof typeof captureFileLocations;

const captureFileFields = Object.keys(captureFileLocations) as CaptureFileField[];

/** Content-based names prevent later attempts from overwriting retained captures. */
export async function retainPageCapture(
  pageCaptureEntry: PageCaptureEntry,
  sourceDirectory: string,
  destinationDirectory: string,
): Promise<PageCaptureEntry> {
  const retainedPageCapture = structuredClone(pageCaptureEntry);

  for (const captureField of captureFileFields) {
    const originalCapturePath = pageCaptureEntry[captureField];

    if (originalCapturePath === undefined) {
      continue;
    }

    const [folder, extension] = captureFileLocations[captureField];
    const captureDirectory = `${PageCaptureRootDirectory}/${folder}/`;
    const isValidSourcePath =
      typeof originalCapturePath === 'string' &&
      originalCapturePath.startsWith(captureDirectory) &&
      new RegExp(`^[a-zA-Z0-9_.-]+\\.${extension}$`).test(
        originalCapturePath.slice(captureDirectory.length),
      );

    if (!isValidSourcePath) {
      throw new Error(`Invalid page capture reference: ${originalCapturePath}`);
    }

    const captureContent = await readCheckpointFile(sourceDirectory, originalCapturePath);
    const contentHash = createHash('sha256').update(captureContent).digest('hex');
    const retainedCapturePath = `${captureDirectory}${contentHash}.${extension}`;

    await writeCheckpointFile(destinationDirectory, retainedCapturePath, captureContent);
    retainedPageCapture[captureField] = retainedCapturePath;
  }

  return retainedPageCapture;
}

export function validatePageCaptureEntry(
  value: unknown,
  actualUrl: string,
): asserts value is PageCaptureEntry {
  const pageCaptureEntry = value as PageCaptureEntry;
  const isValidPageCaptureEntry =
    pageCaptureEntry &&
    pageCaptureEntry.url === actualUrl &&
    pageCaptureEntry.hash === getUrlHash(actualUrl) &&
    Array.isArray(pageCaptureEntry.errors) &&
    pageCaptureEntry.errors.every(error => typeof error === 'string');

  if (!isValidPageCaptureEntry) {
    throw new Error(`Invalid saved page capture for ${actualUrl}`);
  }

  getPageCapturePaths(pageCaptureEntry);
}

/** Read only the files referenced by accepted page evaluations. */
export function getPageCapturePaths(pageCaptureEntry: PageCaptureEntry): string[] {
  const capturePaths: string[] = [];

  for (const captureField of captureFileFields) {
    const capturePath = pageCaptureEntry[captureField];

    if (capturePath === undefined) {
      continue;
    }

    const [folder, extension] = captureFileLocations[captureField];
    const captureDirectory = `${PageCaptureRootDirectory}/${folder}/`;
    const isValidSavedPath =
      typeof capturePath === 'string' &&
      capturePath.startsWith(captureDirectory) &&
      new RegExp(`^[a-f0-9]{64}\\.${extension}$`).test(
        capturePath.slice(captureDirectory.length),
      );

    if (!isValidSavedPath) {
      throw new Error(`Invalid saved page capture reference: ${capturePath}`);
    }

    capturePaths.push(capturePath);
  }

  return capturePaths;
}

/** Project capture paths for a report without changing the saved checkpoint entry. */
export function prefixReportPageCapturePaths(
  pageCaptureEntry: PageCaptureEntry,
  directory: string,
): PageCaptureEntry {
  const reportPageCapture = structuredClone(pageCaptureEntry);

  for (const captureField of captureFileFields) {
    const capturePath = pageCaptureEntry[captureField];

    if (capturePath) {
      reportPageCapture[captureField] = `${directory}/${capturePath}`;
    }
  }

  return reportPageCapture;
}

export async function validatePageCaptures(
  directory: string,
  pageCaptureEntries: PageCaptureEntry[],
): Promise<void> {
  const uniqueCapturePaths = new Set(pageCaptureEntries.flatMap(getPageCapturePaths));

  for (const capturePath of uniqueCapturePaths) {
    const expectedContentHash = path.parse(capturePath).name;

    await readCheckpointFile(directory, capturePath, expectedContentHash);
  }
}

export async function copyPageCaptures(
  sourceDirectory: string,
  destinationDirectory: string,
  pageCaptureEntries: PageCaptureEntry[],
): Promise<void> {
  const uniqueCapturePaths = new Set(pageCaptureEntries.flatMap(getPageCapturePaths));

  for (const capturePath of uniqueCapturePaths) {
    const expectedContentHash = path.parse(capturePath).name;
    const captureContent = await readCheckpointFile(sourceDirectory, capturePath, expectedContentHash);
    const isSameCaptureFile =
      path.resolve(sourceDirectory, capturePath) === path.resolve(destinationDirectory, capturePath);

    if (isSameCaptureFile) {
      continue;
    }

    await writeCheckpointFile(destinationDirectory, capturePath, captureContent);
  }
}
