import dns from 'dns';
import net from 'net';
import type { LaunchOptions } from 'playwright';
import { RequestError, Server } from 'proxy-chain';
import { createPdfEgressGuards, isRefusedPdfEgressAddress } from '../pdfScanFunc.js';
import { EGRESS_ERROR_HEADER, tagProxyErrorResponses } from './proxyErrorResponses.js';

export { EGRESS_ERROR_HEADER, egressProxyNetError } from './proxyErrorResponses.js';

// Crawlee always points its browsers at a local proxy-chain server, so every
// connection (redirect hops, workers and out-of-process frames included) is
// opened from Node. This replaces that server with one that applies the egress
// policy to IP-literal targets and to every DNS answer it connects to.
const servers = new Map<boolean, Promise<string>>();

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
