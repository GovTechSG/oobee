import dns from 'dns';
import http from 'http';
import net from 'net';
import type { LaunchOptions, Response } from 'playwright';
import { RequestError, Server } from 'proxy-chain';
import { createPdfEgressGuards, isRefusedPdfEgressAddress } from '../pdfScanFunc.js';

// Crawlee always points its browsers at a local proxy-chain server, so every
// connection (redirect hops, workers and out-of-process frames included) is
// opened from Node. This replaces that server with one that applies the egress
// policy to IP-literal targets and to every DNS answer it connects to.
const servers = new Map<boolean, Promise<string>>();

// For plain http:// targets proxy-chain answers a failed upstream connection
// with its own HTTP response (404 for ENOTFOUND, 594 for ECONNREFUSED, ...)
// where a direct browser would get a net:: error. Those responses carry this
// header, naming the Chrome error a direct connection would have produced.
export const EGRESS_ERROR_HEADER = 'x-oobee-egress-error';
const PROXY_STATUS_TO_NET_ERROR: Record<number, string> = {
  404: 'ERR_NAME_NOT_RESOLVED',
  593: 'ERR_NAME_NOT_RESOLVED',
  594: 'ERR_CONNECTION_REFUSED',
  504: 'ERR_TIMED_OUT',
};

export const egressProxyNetError = (response?: Response | null): string | null =>
  response?.headers()[EGRESS_ERROR_HEADER] || null;

const tagProxyErrorResponses = (httpServer: http.Server) => {
  httpServer.prependListener('request', (_req, res: http.ServerResponse) => {
    const end = res.end.bind(res) as (...a: unknown[]) => http.ServerResponse;
    res.end = ((...args: unknown[]) => {
      // Forwarded upstream responses have already called writeHead.
      if (!res.headersSent) {
        res.setHeader(EGRESS_ERROR_HEADER, PROXY_STATUS_TO_NET_ERROR[res.statusCode] || 'ERR_CONNECTION_FAILED');
      }
      return end(...args);
    }) as typeof res.end;
  });
};

export const getEgressProxyUrl = (entryIsInternal: boolean): Promise<string> => {
  let url = servers.get(entryIsInternal);
  if (!url) {
    const { dnsLookup } = createPdfEgressGuards(entryIsInternal);
    const server = new Server({
      host: '127.0.0.1',
      port: 0,
      prepareRequestFunction: ({ hostname }) => {
        const bare = hostname.replace(/^\[|\]$/g, '');
        if (net.isIP(bare) && isRefusedPdfEgressAddress(bare, entryIsInternal)) {
          throw new RequestError(`Refused egress to ${hostname}`, 403, {
            [EGRESS_ERROR_HEADER]: 'ERR_BLOCKED_BY_CLIENT',
          });
        }
        return { dnsLookup: dnsLookup as unknown as typeof dns.lookup };
      },
    });
    tagProxyErrorResponses(server.server);
    url = server.listen().then(() => {
      server.server.unref();
      return `http://127.0.0.1:${server.port}`;
    });
    servers.set(entryIsInternal, url);
  }
  return url;
};

// An operator proxy (manual or PAC) resolves hosts itself, so it is left alone.
export const withEgressProxy = async (
  launchOptions: LaunchOptions,
  entryIsInternal: boolean,
): Promise<LaunchOptions> => {
  if (launchOptions.proxy || launchOptions.args?.some(a => a.startsWith('--proxy-pac-url='))) {
    return launchOptions;
  }
  return { ...launchOptions, proxy: { server: await getEgressProxyUrl(entryIsInternal) } };
};
