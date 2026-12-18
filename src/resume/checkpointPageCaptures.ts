import { createHash } from 'node:crypto';
import path from 'node:path';
import { getUrlHash, type PageCaptureEntry } from '../crawlers/pageCapture.js';
import { readCheckpointAsset, writeCheckpointAsset } from './checkpointAssets.js';
import {
  PageCaptureRootDirectory,
  PageCaptureSubdirectories,
} from '../constants/scanCapturePaths.js';

const captureFileLocations = {
  desktopDom: [PageCaptureSubdirectories.DesktopDom, 'html'],
  mobileDom: [PageCaptureSubdirectories.MobileDom, 'html'],
  desktopScreenshot: [PageCaptureSubdirectories.DesktopScreenshot, 'png'],
  mobileScreenshot: [PageCaptureSubdirectories.MobileScreenshot, 'png'],
  desktopComputedStyles: [PageCaptureSubdirectories.DesktopComputedStyles, 'json'],
  mobileComputedStyles: [PageCaptureSubdirectories.MobileComputedStyles, 'json'],
} as const;

/** Content-based names prevent later attempts from overwriting retained captures. */
export async function retainPageCapture(
  entry: PageCaptureEntry,
  sourceDirectory: string,
  destinationDirectory: string,
): Promise<PageCaptureEntry> {
  const retained = structuredClone(entry);
  for (const field of Object.keys(captureFileLocations) as (keyof typeof captureFileLocations)[]) {
    const originalPath = entry[field];
    if (originalPath === undefined) continue;
    const [folder, extension] = captureFileLocations[field];
    const captureDirectory = `${PageCaptureRootDirectory}/${folder}/`;
    const isValidSourcePath =
      typeof originalPath === 'string' &&
      originalPath.startsWith(captureDirectory) &&
      new RegExp(`^[a-zA-Z0-9_.-]+\\.${extension}$`).test(
        originalPath.slice(captureDirectory.length),
      );
    if (!isValidSourcePath) throw new Error(`Invalid page capture reference: ${originalPath}`);

    const content = await readCheckpointAsset(sourceDirectory, originalPath);
    const digest = createHash('sha256').update(content).digest('hex');
    const retainedPath = `${captureDirectory}${digest}.${extension}`;
    await writeCheckpointAsset(destinationDirectory, retainedPath, content);
    retained[field] = retainedPath;
  }
  return retained;
}

export function validatePageCaptureEntry(
  value: unknown,
  actualUrl: string,
): asserts value is PageCaptureEntry {
  const entry = value as PageCaptureEntry;
  const isValidEntry =
    entry &&
    entry.url === actualUrl &&
    entry.hash === getUrlHash(actualUrl) &&
    Array.isArray(entry.errors) &&
    entry.errors.every(error => typeof error === 'string');
  if (!isValidEntry) throw new Error(`Invalid saved page capture for ${actualUrl}`);
  getPageCapturePaths(entry);
}

/** Read only the files referenced by accepted page evaluations. */
export function getPageCapturePaths(entry: PageCaptureEntry): string[] {
  const files: string[] = [];
  for (const field of Object.keys(captureFileLocations) as (keyof typeof captureFileLocations)[]) {
    const file = entry[field];
    if (file === undefined) continue;
    const [folder, extension] = captureFileLocations[field];
    const captureDirectory = `${PageCaptureRootDirectory}/${folder}/`;
    const isValidSavedPath =
      typeof file === 'string' &&
      file.startsWith(captureDirectory) &&
      new RegExp(`^[a-f0-9]{64}\\.${extension}$`).test(file.slice(captureDirectory.length));
    if (!isValidSavedPath) throw new Error(`Invalid saved page capture reference: ${file}`);
    files.push(file);
  }
  return files;
}

/** Project capture paths for a report without changing the saved checkpoint entry. */
export function prefixReportPageCapturePaths(
  entry: PageCaptureEntry,
  directory: string,
): PageCaptureEntry {
  const reportEntry = structuredClone(entry);
  for (const field of Object.keys(captureFileLocations) as (keyof typeof captureFileLocations)[]) {
    if (entry[field]) reportEntry[field] = `${directory}/${entry[field]}`;
  }
  return reportEntry;
}

export async function validatePageCaptures(
  directory: string,
  entries: PageCaptureEntry[],
): Promise<void> {
  for (const file of new Set(entries.flatMap(getPageCapturePaths))) {
    await readCheckpointAsset(directory, file, path.parse(file).name);
  }
}

export async function copyPageCaptures(
  sourceDirectory: string,
  destinationDirectory: string,
  entries: PageCaptureEntry[],
): Promise<void> {
  for (const file of new Set(entries.flatMap(getPageCapturePaths))) {
    const content = await readCheckpointAsset(sourceDirectory, file, path.parse(file).name);
    if (path.resolve(sourceDirectory, file) !== path.resolve(destinationDirectory, file)) {
      await writeCheckpointAsset(destinationDirectory, file, content);
    }
  }
}
