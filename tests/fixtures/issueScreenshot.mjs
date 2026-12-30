import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const issueScreenshot = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
export const issueScreenshotPath = `elemScreenshots/html/${createHash('sha256').update(issueScreenshot).digest('hex')}.jpeg`;

export async function writeIssueScreenshot(directory, image = issueScreenshot) {
  const relativePath = `elemScreenshots/html/${createHash('sha256').update(image).digest('hex')}.jpeg`;
  const file = path.join(directory, relativePath);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, image);
  return relativePath;
}
