import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Answers, Data } from '../index.js';
import type { NewScanRequest } from './request.js';
import { getStoragePath } from '../utils.js';
import constants from '../constants/constants.js';

type SavedScanOptions = Omit<
  Answers,
  'nameEmail' | 'clonedBrowserDataDir' | 'playwrightDeviceDetailsObject' | 'finalUrl'
>;

export type SavedScanConfiguration = {
  schemaVersion: 1;
  scanId: string;
  createdAt: string;
  oobeeVersion: string;
  checkpoint: { kind: 'local'; directory: string };
  checkpointEveryOutcomes: number;
  entryUrl: string;
  initialRunToken: string;
  reportDirectory?: string;
  scanOptions: SavedScanOptions;
};

/** Create initial metadata only; no progress, findings or checkpoint is published. */
export async function initializeScanState(
  request: NewScanRequest,
  answers: Answers,
  preparedScanData: Data,
  oobeeVersion: string,
) {
  const explicitResultsDirectory = request.checkpoint.kind === 'local' && !answers.exportDirectory
    ? request.checkpoint.directory
    : undefined;
  const reportDirectory = explicitResultsDirectory ?? getStoragePath(preparedScanData.randomToken);
  const checkpoint: SavedScanConfiguration['checkpoint'] = {
    kind: 'local',
    directory: request.checkpoint.kind === 'scan-results' || explicitResultsDirectory
      ? path.join(reportDirectory, 'checkpoints')
      : request.checkpoint.directory,
  };
  const scanDirectory = checkpoint.directory;
  const reservationDirectory = explicitResultsDirectory ?? scanDirectory;
  const configurationPath = path.join(scanDirectory, 'scan-config.json');
  const workingDirectory = path.join(scanDirectory, 'working');

  await mkdir(path.dirname(reservationDirectory), { recursive: true });
  try {
    // Reserve a fresh directory so a second start cannot overwrite retained state.
    await mkdir(reservationDirectory, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error(
        `Scan directory already exists: ${reservationDirectory}. Use a new checkpoint directory; existing state will not be overwritten.`,
      );
    }
    throw error;
  }
  if (explicitResultsDirectory) await mkdir(scanDirectory, { mode: 0o700 });

  // Contact details are supplied again on resume; browser profiles are recreated
  // by the existing startup code rather than restored from stale runtime paths.
  const {
    nameEmail,
    clonedBrowserDataDir,
    playwrightDeviceDetailsObject,
    finalUrl,
    ...reusableScanOptions
  } = answers;

  const configuration: SavedScanConfiguration = {
    schemaVersion: 1,
    scanId: request.scanId,
    createdAt: new Date().toISOString(),
    oobeeVersion,
    checkpoint,
    checkpointEveryOutcomes: request.scan.checkpointEveryOutcomes,
    entryUrl: preparedScanData.entryUrl,
    initialRunToken: preparedScanData.randomToken,
    reportDirectory,
    scanOptions: {
      ...reusableScanOptions,
      scanner: preparedScanData.type,
      url: preparedScanData.isLocalFileScan ? preparedScanData.url : answers.url,
      browserToRun: preparedScanData.browser as Answers['browserToRun'],
      headless: process.env.CRAWLEE_HEADLESS === '1',
      deviceChosen: preparedScanData.deviceChosen,
      maxpages: preparedScanData.maxRequestsPerCrawl,
    },
  };

  await mkdir(workingDirectory, { mode: 0o700 });
  await writeFile(configurationPath, `${JSON.stringify(configuration, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  if (explicitResultsDirectory) constants.exportDirectory = reportDirectory;

  return { configuration, configurationPath, workingDirectory };
}
