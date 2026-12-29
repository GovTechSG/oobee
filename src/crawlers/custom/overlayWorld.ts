/* eslint-disable no-underscore-dangle */
import type { CDPSession, Page } from 'playwright';

const WORLD_NAME = 'oobee-overlay';
const BINDING_NAME = '__oobeeOverlayBridge';

export type OverlayHandlers = Record<string, (...args: unknown[]) => unknown>;

export type OverlayWorld = {
  evaluate: <A>(fn: (arg: A) => unknown, arg: A) => Promise<unknown>;
};

const bridgeShim = (bindingName: string, names: string[]) => {
  const g = globalThis as any;
  if (g.__oobeeBridgeResolve) return;
  const send = g[bindingName];
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let seq = 0;
  g.__oobeeBridgeResolve = (id: number, ok: boolean, value: unknown) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(value);
    else p.reject(new Error(String(value)));
  };
  names.forEach(name => {
    g[name] = (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        seq += 1;
        pending.set(seq, { resolve, reject });
        send(JSON.stringify({ id: seq, name, args }));
      });
  });
};

const isStaleContextError = (e: unknown) =>
  /Cannot find context with specified id/i.test(String((e as Error)?.message || e));

// Runs overlay code in a CDP isolated world so the scanned page's scripts
// cannot see its closures or reach the Node handlers. Returns null when the
// browser has no CDP (e.g. WebKit), in which case no overlay is shown.
export const createOverlayWorld = async (
  page: Page,
  handlers: OverlayHandlers,
): Promise<OverlayWorld | null> => {
  let session: CDPSession;
  try {
    session = await page.context().newCDPSession(page);
    await session.send('Runtime.enable');
    await session.send('Runtime.addBinding', {
      name: BINDING_NAME,
      executionContextName: WORLD_NAME,
    });
  } catch {
    return null;
  }

  let contextId: number | undefined;
  let contextPromise: Promise<number> | undefined;

  session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
    if (executionContextId === contextId) contextId = undefined;
  });
  session.on('Runtime.executionContextsCleared', () => {
    contextId = undefined;
  });

  session.on('Runtime.bindingCalled', async ({ name, payload, executionContextId }) => {
    if (name !== BINDING_NAME) return;
    let msg: { id?: unknown; name?: unknown; args?: unknown };
    try {
      msg = JSON.parse(payload);
    } catch {
      return;
    }
    if (typeof msg.id !== 'number' || typeof msg.name !== 'string') return;
    const handler = Object.prototype.hasOwnProperty.call(handlers, msg.name)
      ? handlers[msg.name]
      : undefined;
    let ok = true;
    let value: unknown = null;
    try {
      value = handler ? await handler(...(Array.isArray(msg.args) ? msg.args : [])) : null;
    } catch (e) {
      ok = false;
      value = String((e as Error)?.message || e);
    }
    await session
      .send('Runtime.evaluate', {
        expression: `globalThis.__oobeeBridgeResolve?.(${msg.id}, ${ok}, ${JSON.stringify(value ?? null)})`,
        contextId: executionContextId,
      })
      .catch(() => {});
  });

  const createContext = async () => {
    const { frameTree } = await session.send('Page.getFrameTree');
    const { executionContextId } = await session.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: WORLD_NAME,
    });
    await session.send('Runtime.evaluate', {
      expression: `(${bridgeShim.toString()})(${JSON.stringify(BINDING_NAME)}, ${JSON.stringify(Object.keys(handlers))})`,
      contextId: executionContextId,
    });
    contextId = executionContextId;
    return executionContextId;
  };

  const getContext = async () => {
    if (contextId !== undefined) return contextId;
    if (!contextPromise) {
      contextPromise = createContext().finally(() => {
        contextPromise = undefined;
      });
    }
    return contextPromise;
  };

  const evaluateExpression = async (expression: string, retryStale: boolean): Promise<unknown> => {
    const id = await getContext();
    let res;
    try {
      res = await session.send('Runtime.evaluate', {
        expression,
        contextId: id,
        awaitPromise: true,
        returnByValue: true,
      });
    } catch (e) {
      if (!retryStale || !isStaleContextError(e)) throw e;
      if (contextId === id) contextId = undefined;
      return evaluateExpression(expression, false);
    }
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  const evaluate: OverlayWorld['evaluate'] = (fn, arg) =>
    evaluateExpression(`(${fn.toString()})(${JSON.stringify(arg ?? null)})`, true);

  return { evaluate };
};
