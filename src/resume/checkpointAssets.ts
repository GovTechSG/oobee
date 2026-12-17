import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** Callers validate relative paths; verify content when an expected hash is supplied. */
export async function readCheckpointAsset(
  directory: string,
  relativePath: string,
  expectedDigest?: string,
): Promise<Buffer> {
  const file = path.join(directory, relativePath);

  if (!(await lstat(file)).isFile()) {
    throw new Error(`Saved checkpoint asset must be a regular file: ${relativePath}`);
  }

  const content = await readFile(file);
  if (expectedDigest && createHash('sha256').update(content).digest('hex') !== expectedDigest) {
    throw new Error(`Invalid saved checkpoint asset content: ${relativePath}`);
  }

  return content;
}

/** Finish and flush an asset before publishing findings that reference it. */
export async function writeCheckpointAsset(
  directory: string,
  relativePath: string,
  content: Buffer,
): Promise<void> {
  const destination = path.join(directory, relativePath);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destination}.${randomUUID()}.tmp`;

  try {
    const handle = await open(temporaryPath, 'wx', 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, destination);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}
