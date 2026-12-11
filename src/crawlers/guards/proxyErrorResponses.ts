import type http from 'http';
import type { Response } from 'playwright';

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

export const tagProxyErrorResponses = (httpServer: http.Server) => {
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
