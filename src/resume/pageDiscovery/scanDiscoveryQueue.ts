import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Configuration, MemoryStorage, RequestQueue } from 'crawlee';
import type { Request, RequestOptions } from 'crawlee';
import type { PageProgress } from '../checkpointScanPageProgressTracker.js';
import { consoleLogger } from '../../logs.js';
import { getPendingRequestIdsInQueueOrder } from './pendingCrawleeRequestOrder.js';
import { RESUME_SCHEMA_VERSION } from '../resumeSchemaVersion.js';

class ResumeMemoryStorage extends MemoryStorage {
  override requestQueue(id: string, options: Parameters<MemoryStorage['requestQueue']>[1] = {}) {
    // Keep foreground priority on the same native client that writes metadata.
    // MemoryStorage otherwise returns a new client with a separate priority list.
    return this.requestQueuesHandled.find(
      queue => queue.id === id || queue.name === id
    ) ?? super.requestQueue(id, options);
  }
}

export type SitemapFetchSummary = {
  totalLinksFetchedFromSitemaps: number;
  fetchedSitemaps: { url: string; fetchedLinks: number }[];
};

export type IntelligentCrawlState = {
  phase: 'sitemap' | 'domain';
  sitemapUrls: string[];
};

export type DiscoveryQueueSnapshot = {
  // Version of our JSON snapshot format; keep v1 during development before release.
  // See RESUME.md, "Restore a local checkpoint", for compatibility guidance.
  schemaVersion: typeof RESUME_SCHEMA_VERSION;
  scanId: string;
  capturedAt: string;
  // Optional reporting metadata; restore must not refetch a changed sitemap to rebuild its work list.
  sitemapFetchSummary?: SitemapFetchSummary;
  intelligentCrawl?: IntelligentCrawlState;
  queues: {
    name: string;
    role?: 'sitemap' | 'discovery';
    totalRequests: number;
    handledRequests: number;
    pendingRequests: number;
    // Every pending request ID, in scheduling order.
    pendingRequestIds: string[];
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
  sitemapFetchSummary?: SitemapFetchSummary;
  intelligentCrawl?: IntelligentCrawlState;

  private constructor(
    readonly queue: RequestQueue,
    private readonly storage: MemoryStorage,
    private readonly scanId: string,
    private readonly queueName: string,
    temporaryScanStateDirectory: string,
    readonly discoveryQueue?: RequestQueue,
    private readonly discoveryQueueName?: string,
  ) {
    this.storageDirectory = path.join(temporaryScanStateDirectory, 'crawlee');
    this.statePath = path.join(temporaryScanStateDirectory, 'crawlee-queues.json');
  }

  static async open(scanId: string, temporaryScanStateDirectory: string, queueName: string,
    discoveryQueueName?: string): Promise<ScanDiscoveryQueue> {
    if (discoveryQueueName === queueName) {
      throw new Error('Intelligent queues must have distinct names.');
    }

    const storageDirectory = path.join(temporaryScanStateDirectory, 'crawlee');
    await mkdir(storageDirectory, { recursive: true, mode: 0o700 });
    const storage = new ResumeMemoryStorage({
      localDataDirectory: storageDirectory,
      persistStorage: true,
      writeMetadata: true,
    });
    const config = new Configuration({ storageClient: storage, purgeOnStart: false });
    // A named queue avoids purging the default queue, even if the caller's env
    // enables CRAWLEE_PURGE_ON_START. Dataset/report storage remains unchanged.
    const queue = await RequestQueue.open(queueName, { config });
    const discoveryQueue = discoveryQueueName ?
      await RequestQueue.open(discoveryQueueName, { config }) :
      undefined;

    return new ScanDiscoveryQueue(
      queue,
      storage,
      scanId,
      queueName,
      temporaryScanStateDirectory,
      discoveryQueue,
      discoveryQueueName
    );
  }

  private async exportQueue(queue: RequestQueue, name: string,
    role?: 'sitemap' | 'discovery'): Promise<DiscoveryQueueSnapshot['queues'][number]> {
    const queueDirectory = path.join(this.storage.requestQueuesDirectory, name);
    const files = await readdir(queueDirectory);
    const requests: DiscoveryQueueSnapshot['queues'][number]['requests'] = [];
    for (const file of files.sort()) {
      if (!file.endsWith('.json') || file.startsWith('__')) continue;
      // Use the public API to serialize each real request. Filenames identify
      // records; their internal on-disk representation stays Crawlee's concern.
      const request = await queue.getRequest(file.slice(0, -'.json'.length));
      if (!request) throw new Error(`Missing retained discovery request: ${file}`);
      requests.push({
        state: request.handledAt ? 'handled' : 'pending',
        request: removeRequestCredentials(request),
      });
    }
    const info = await queue.getInfo();
    if (!info || info.totalRequestCount !== requests.length) {
      throw new Error('Discovery queue changed during export; capture it at a crawl boundary.');
    }
    const handledRequests = requests.filter(item => item.state === 'handled').length;
    const pendingIds = new Set(requests.filter(item => item.state === 'pending').map(item => item.request.id!));
    const pendingRequestIds = await getPendingRequestIdsInQueueOrder(queue, pendingIds);
    return {
      name,
      ...(role && { role }),
      totalRequests: requests.length,
      handledRequests,
      pendingRequests: requests.length - handledRequests,
      pendingRequestIds,
      requests,
    };
  }

  /** Call at a crawl boundary; both intelligent queues are captured together. */
  async saveState(): Promise<DiscoveryQueueSnapshot> {
    await this.storage.teardown();

    const queues = [
      await this.exportQueue(
        this.queue, this.queueName,
        this.discoveryQueue ? 'sitemap' : undefined
      )
    ];

    if (this.discoveryQueue && this.discoveryQueueName) {
      queues.push(
        await this.exportQueue(
          this.discoveryQueue,
          this.discoveryQueueName,
          'discovery'
        )
      );
    }

    const snapshot: DiscoveryQueueSnapshot = {
      schemaVersion: RESUME_SCHEMA_VERSION,
      scanId: this.scanId,
      capturedAt: new Date().toISOString(),
      ...(this.sitemapFetchSummary && { sitemapFetchSummary: this.sitemapFetchSummary }),
      ...(this.intelligentCrawl && { intelligentCrawl: this.intelligentCrawl }),
      queues,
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

  setPageLinkDiscoveryCompleted(request: Request, complete: boolean): void {
    // Crawlee persists userData when it handles or retries the request. A
    // pending request or this false flag retains unfinished discovery work.
    request.userData.oobeeDiscoveryComplete = complete;
  }

  /** Rebuild a fresh native queue through Crawlee's public API; no old locks survive. */
  async restore(snapshot: DiscoveryQueueSnapshot, pages: PageProgress[]): Promise<void> {
    this.sitemapFetchSummary = snapshot.sitemapFetchSummary && structuredClone(snapshot.sitemapFetchSummary);
    this.intelligentCrawl = snapshot.intelligentCrawl && structuredClone(snapshot.intelligentCrawl);
    const progressByUrl = new Map(
      pages.map(page => [page.url, page])
    );
    const retainedUrls = new Set<string>();

    for (const savedQueue of snapshot.queues) {
      const targetQueue = savedQueue.name === this.queueName ? this.queue
        : savedQueue.name === this.discoveryQueueName ? this.discoveryQueue : undefined;
      if (!targetQueue) throw new Error(`Missing restored queue: ${savedQueue.name}`);
      const requestsById = new Map(savedQueue.requests.map(item => [item.request.id, item]));
      const orderedPending = savedQueue.pendingRequestIds.map(id => {
        const saved = requestsById.get(id);

        if (!saved || saved.state !== 'pending') {
          throw new Error('Invalid pending discovery request order.');
        }

        return saved;
      });
      // Forefront metadata survives native disk reopen; insertion order alone does not.
      // Insert in reverse because every forefront insertion goes to the beginning.
      const requestsToRestore = [
        ...savedQueue.requests.filter(item => item.state === 'handled'),
        ...orderedPending.reverse(),
      ];
      let requeuedRequests = 0;
      let retryRequests = 0;
      let discoveryOnlyRequests = 0;
      let handledRequests = 0;
      for (const saved of requestsToRestore) {
        const options = removeRequestCredentials(saved.request) as RequestOptions & Partial<Pick<Request, 'retryCount' | 'loadedUrl'>>;
        const progress = progressByUrl.get(options.url);
        retainedUrls.add(options.url);

        // Resume unfinished/failed scans or pending discovery; excluded pages (including 410) stay handled.
        // Previously scanned pages retain their findings and skip axe when revisited for discovery.
        const shouldRequeueRequestForResume = progress?.status !== 'excluded' && (
          progress?.status !== 'scanned' || saved.state === 'pending' ||
          options.userData?.oobeeDiscoveryComplete === false
        );

        delete options.id;
        delete options.handledAt;
        options.userData ??= {};
        options.userData.label ??= options.url;

        if (shouldRequeueRequestForResume) {
          requeuedRequests++;
          if (progress?.status === 'failed') retryRequests++;
          if (progress?.status === 'scanned') discoveryOnlyRequests++;
          options.retryCount = 0;
          options.noRetry = false;
          delete options.loadedUrl;
          delete options.userData.rateLimitRetried;
          delete options.userData.serverErrorRetried;
          delete options.userData.__crawlee;
          options.userData.oobeeDiscoveryComplete = false;
        }

        const added = await targetQueue.addRequest(options, {
          forefront: saved.state === 'pending' && shouldRequeueRequestForResume,
        });
        if (!shouldRequeueRequestForResume) {
          const request = await targetQueue.getRequest(added.requestId);
          if (!request) throw new Error(`Missing restored discovery request: ${added.requestId}`);
          await targetQueue.markRequestHandled(request);
          handledRequests++;
        }
      }
      consoleLogger.info(
        `Resume queue rebuilt: scanId=${this.scanId}, queue=${savedQueue.name}, requeuedRequests=${requeuedRequests}, ` +
        `retryRequests=${retryRequests}, discoveryOnlyRequests=${discoveryOnlyRequests}, handledRequests=${handledRequests}.`,
      );
    }
    // SQLite can know an unfinished URL even if its original queue record is absent.
    let recoveredRequests = 0;
    for (const page of pages) {
      if (!retainedUrls.has(page.url) && page.status !== 'scanned' && page.status !== 'excluded') {
        await (this.discoveryQueue ?? this.queue).addRequest({ url: page.url, label: page.url });
        recoveredRequests++;
      }
    }
    if (recoveredRequests > 0) {
      consoleLogger.info(`Resume additional unfinished URLs queued: scanId=${this.scanId}, requests=${recoveredRequests}.`);
    }
    await this.saveState();
  }

  async close(): Promise<void> {
    await this.storage.teardown();
  }
}

/** Preserve queue work without carrying credentials into exports or restored requests. */
function removeRequestCredentials(request: RequestOptions | Request): RequestOptions {
  return JSON.parse(JSON.stringify(request, (key, value) =>
    /headers?|auth|cookies?|credentials?|password|passwd|token|secret|api[-_]?key/i.test(key)
      ? undefined
      : value,
  ));
}
