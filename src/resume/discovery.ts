import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Configuration, MemoryStorage, RequestQueue } from 'crawlee';
import type { Request, RequestOptions } from 'crawlee';

export type DiscoveryQueueSnapshot = {
  // Version of our JSON snapshot format; increment for incompatible structure changes.
  // See README.md, "Resume POC: local page tracking", for compatibility guidance.
  schemaVersion: 1;
  scanId: string;
  capturedAt: string;
  queues: {
    name: string;
    totalRequests: number;
    handledRequests: number;
    pendingRequests: number;
    requests: {
      state: 'handled' | 'pending';
      request: RequestOptions;
    }[];
  }[];
};

/** Crawlee owns discovery state; this class isolates its files and exports them. */
export class ScanDiscoveryQueue {
  readonly statePath: string;
  readonly storageDirectory: string;

  private constructor(
    readonly queue: RequestQueue,
    private readonly storage: MemoryStorage,
    private readonly scanId: string,
    private readonly queueName: string,
    workingDirectory: string,
  ) {
    this.storageDirectory = path.join(workingDirectory, 'crawlee');
    this.statePath = path.join(workingDirectory, 'crawlee-queues.json');
  }

  static async open(scanId: string, workingDirectory: string, queueName: string): Promise<ScanDiscoveryQueue> {
    const storageDirectory = path.join(workingDirectory, 'crawlee');
    await mkdir(storageDirectory, { recursive: true, mode: 0o700 });
    const storage = new MemoryStorage({
      localDataDirectory: storageDirectory,
      persistStorage: true,
      writeMetadata: true,
    });
    const config = new Configuration({ storageClient: storage, purgeOnStart: false });
    // A named queue avoids purging the default queue, even if the caller's env
    // enables CRAWLEE_PURGE_ON_START. Dataset/report storage remains unchanged.
    const queue = await RequestQueue.open(queueName, { config });
    return new ScanDiscoveryQueue(queue, storage, scanId, queueName, workingDirectory);
  }

  /** Call at a crawl boundary; this is not a combined SQLite/findings checkpoint. */
  async saveState(): Promise<DiscoveryQueueSnapshot> {
    await this.storage.teardown();
    const queueDirectory = path.join(this.storage.requestQueuesDirectory, this.queueName);
    const files = await readdir(queueDirectory);
    const requests: DiscoveryQueueSnapshot['queues'][number]['requests'] = [];
    for (const file of files.sort()) {
      if (!file.endsWith('.json') || file.startsWith('__')) continue;
      // Use the public API to serialize each real request. Filenames identify
      // records; their internal on-disk representation stays Crawlee's concern.
      const request = await this.queue.getRequest(file.slice(0, -'.json'.length));
      if (!request) throw new Error(`Missing retained discovery request: ${file}`);
      requests.push({
        state: request.handledAt ? 'handled' : 'pending',
        request: JSON.parse(JSON.stringify(request)),
      });
    }
    const info = await this.queue.getInfo();
    if (!info || info.totalRequestCount !== requests.length) {
      throw new Error('Discovery queue changed during export; capture it at a crawl boundary.');
    }
    const handledRequests = requests.filter(item => item.state === 'handled').length;
    const snapshot: DiscoveryQueueSnapshot = {
      schemaVersion: 1,
      scanId: this.scanId,
      capturedAt: new Date().toISOString(),
      queues: [
        {
          name: this.queueName,
          totalRequests: requests.length,
          handledRequests,
          pendingRequests: requests.length - handledRequests,
          requests,
        },
      ],
    };

    const temporaryPath = `${this.statePath}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporaryPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, this.statePath);
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => {});
    }
    return snapshot;
  }

  setDiscoveryComplete(request: Request, complete: boolean): void {
    // Crawlee persists userData when it handles or retries the request. A
    // pending request or this false flag retains unfinished discovery work.
    request.userData.oobeeDiscoveryComplete = complete;
  }

  async close(): Promise<void> {
    await this.storage.teardown();
  }
}
