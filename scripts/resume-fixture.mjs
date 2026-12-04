import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const fixtureLinks = { 1: [2, 3], 2: [4], 3: [5], 4: [], 5: [] };

export async function startResumeFixture(port = 0) {
  const server = createServer((request, response) => {
    const match = /^\/page-([1-5])$/.exec(new URL(request.url, 'http://localhost').pathname);
    if (!match) {
      response.writeHead(404).end('Not found');
      return;
    }
    const page = Number(match[1]);
    const links = fixtureLinks[page]
      .map(number => `<a href="/page-${number}">Page ${number}</a>`)
      .join(' ');
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(`<!doctype html><html lang="en"><head><title>Resume fixture page ${page}</title></head>
      <body><main><h1>Page ${page}</h1><button></button><nav>${links}</nav></main></body></html>`);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    entryUrl: `http://127.0.0.1:${server.address().port}/page-1`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve())),
      );
    },
  };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '0' } } });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid fixture port.');
  const fixture = await startResumeFixture(port);
  console.log(`Five-page fixture: ${fixture.entryUrl}`);
  console.log('Links: Page 1 → Pages 2, 3; Page 2 → Page 4; Page 3 → Page 5.');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void fixture.close());
}
