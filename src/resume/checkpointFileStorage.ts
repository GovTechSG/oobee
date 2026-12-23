import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

export class CheckpointFileIntegrityError extends Error {
  constructor(readonly directory: string, message: string) {
    super(message);
    this.name = 'CheckpointFileIntegrityError';
  }
}

/** Detect replacement or changes without reading an immutable checkpoint file's contents. */
export async function getCheckpointFileState(directory: string, relativePath: string): Promise<string> {
  const file = await lstat(path.join(directory, relativePath), { bigint: true });
  if (!file.isFile()) {
    throw new CheckpointFileIntegrityError(directory, `Saved checkpoint asset must be a regular file: ${relativePath}`);
  }
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

/** Callers validate relative paths; verify content when an expected hash is supplied. */
export async function readCheckpointFile(
  directory: string,
  relativePath: string,
  expectedDigest?: string,
): Promise<Buffer> {
  const file = path.join(directory, relativePath);

  await getCheckpointFileState(directory, relativePath);

  const content = await readFile(file);
  if (expectedDigest && createHash('sha256').update(content).digest('hex') !== expectedDigest) {
    throw new CheckpointFileIntegrityError(directory, `Invalid saved checkpoint asset content: ${relativePath}`);
  }

  return content;
}

/** Finish and flush an asset before publishing findings that reference it. */
export async function writeCheckpointFile(
  directory: string,
  relativePath: string,
  content: Buffer,
): Promise<void> {
  const destination = path.join(directory, relativePath);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const digest = createHash('sha256').update(content).digest('hex');
  try {
    await readCheckpointFile(directory, relativePath, digest);
    return;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const temporaryPath = `${destination}.${randomUUID()}.tmp`;

  try {
    const handle = await open(temporaryPath, 'wx', 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temporaryPath, destination);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      await readCheckpointFile(directory, relativePath, digest);
    }
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}
