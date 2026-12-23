import type { RequestQueue } from 'crawlee';

/** Read only at a drained crawl boundary; do not fetch or handle requests here. */
export async function getPendingRequestIdsInQueueOrder(
  queue: RequestQueue,
  pendingIds: Set<string>,
): Promise<string[]> {
  // Crawlee's public storage head omits the order of its prefetched buffer.
  // Verified against pinned Crawlee 3.18.2; review this adapter and its
  // version/ordering tests before upgrading Crawlee.
  const nativeQueue = queue as unknown as {
    ensureHeadIsNonEmpty(): Promise<void>;
    queueHeadIds: {
      getFirst(): string | null;
      length(): number;
      dictionary: Record<string, { next?: { data: string } | null }>;
    };
  };

  // A fresh queue has no buffered locks; listing its storage is enough. Avoid
  // acquiring locks while preparing a restored queue that will reopen elsewhere.
  if (nativeQueue.queueHeadIds.length() > 0) {
    await nativeQueue.ensureHeadIsNonEmpty();
  }

  const bufferedIds: string[] = [];
  let id = nativeQueue.queueHeadIds.getFirst();

  for (let index = 0; index < nativeQueue.queueHeadIds.length(); index++) {
    if (!id) {
      throw new Error('Cannot read the prefetched discovery queue order.');
    }

    bufferedIds.push(id);
    id = nativeQueue.queueHeadIds.dictionary[id]?.next?.data ?? null;
  }

  const head = await queue.client.listHead({ limit: pendingIds.size });
  const orderedIds = [
    ...new Set([...bufferedIds, ...head.items.map(request => request.id)]),
  ].filter((requestId): requestId is string => Boolean(requestId && pendingIds.has(requestId)));

  if (orderedIds.length !== pendingIds.size) {
    throw new Error('Discovery queue changed while capturing pending request order.');
  }

  return orderedIds;
}
