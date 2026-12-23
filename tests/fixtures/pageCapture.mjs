import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { issueScreenshot } from './issueScreenshot.mjs';

export async function writePageCapture(directory, url) {
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 7);
  const entry = { url, hash, errors: [] };
  for (const viewport of ['desktop', 'mobile']) {
    for (const [field, folder, extension, content] of [
      ['Dom', 'PageDOMs', 'html', `<html><body>${url}</body></html>`],
      ['Screenshot', 'PageScreenshots', 'png', issueScreenshot],
      ['ComputedStyles', 'PageComputedStyles', 'json', JSON.stringify({ url, elements: [] })],
    ]) {
      const file = `pageDOMs/${viewport}${folder}/${hash}-fixture.${extension}`;
      await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
      await writeFile(path.join(directory, file), content);
      entry[`${viewport}${field}`] = file;
    }
  }
  return entry;
}
