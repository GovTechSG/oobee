import fs from 'node:fs/promises';
import path from 'node:path';

/** Transfer one snapshot and only its shared assets into a fresh scan directory. */
export async function copyPublishedCheckpoint(sourceDirectory, destinationDirectory) {
  const pointerJson = await fs.readFile(path.join(sourceDirectory, 'latest.json'), 'utf8');
  const pointer = JSON.parse(pointerJson);
  const snapshot = path.join(sourceDirectory, pointer.checkpointDirectory);
  const manifest = JSON.parse(await fs.readFile(path.join(snapshot, 'checkpoint.json'), 'utf8'));
  await fs.mkdir(destinationDirectory, { recursive: true });
  await fs.cp(snapshot, path.join(destinationDirectory, pointer.checkpointDirectory), {
    recursive: true,
  });
  for (const file of manifest.assetFiles) {
    const target = path.join(path.dirname(destinationDirectory), file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const source = path.join(path.dirname(sourceDirectory), file);
    if (path.resolve(source) !== path.resolve(target)) await fs.copyFile(source, target);
  }
  await fs.writeFile(path.join(destinationDirectory, 'latest.json'), pointerJson);
}
