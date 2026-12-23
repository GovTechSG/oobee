import fs from 'node:fs/promises';
import path from 'node:path';
import { loadLocalCheckpoint } from '../../dist/resume/restoreLocalCheckpoint.js';

/** Transfer one snapshot and only its shared assets into a fresh scan directory. */
export async function copyPublishedCheckpoint(sourceDirectory, destinationDirectory) {
  const pointerJson = await fs.readFile(path.join(sourceDirectory, 'latest.json'), 'utf8');
  const pointer = JSON.parse(pointerJson);
  const snapshot = path.join(sourceDirectory, pointer.checkpointDirectory);
  const { referencedAssetFiles } = await loadLocalCheckpoint(sourceDirectory);
  await fs.mkdir(destinationDirectory, { recursive: true });
  for (const file of ['checkpoint.json', 'scan-config.json', 'progress.sqlite', 'crawlee-queues.json']) {
    const target = path.join(destinationDirectory, pointer.checkpointDirectory, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(snapshot, file), target);
  }
  for (const file of referencedAssetFiles) {
    const target = path.join(destinationDirectory, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const source = path.join(sourceDirectory, file);
    if (path.resolve(source) !== path.resolve(target)) await fs.copyFile(source, target);
  }
  await fs.writeFile(path.join(destinationDirectory, 'latest.json'), pointerJson);
}
