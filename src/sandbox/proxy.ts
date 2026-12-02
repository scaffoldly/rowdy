/* eslint-disable no-restricted-globals -- a Worker loads this: routes.ts's URI brings fs, path and the rest, and WHATWG URL is all it has. */
import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { SandboxUrl } from '.';
import { HOOKS_PORT } from '../aws/microvm/hooks';
import { ATTR_URL_PORT } from './internal/semconv';

/** A `SandboxUrl` as a host keeps it: JSON gives `expiresAt` back as a string. */
export type StoredSandboxUrl = Omit<SandboxUrl, 'expiresAt'> & { expiresAt: Date | string };

// One connection's, never forwarded either way.
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

// The microVM proxy's: only a target sets them, and none reaches a client.
const AWS_PROXY = /^x-aws-proxy-/i;

const TEXT = { 'content-type': 'text/plain; charset=utf-8' };

/**
 * `request` forwarded to a sandbox's URL with its headers, for a client that can't set them, like a browser, in a
 * Worker or in Node: its path, query, method and body kept, and the response streamed back. 410 once `target` has
 * expired, and 403 for rowdy's own port, HOOKS_PORT, or none, without asking it; 502 when it can't be reached; a
 * WebSocket upgrade passed through in a Worker, and 501 in Node, whose `fetch` can't upgrade. Its span is on the host's
 * global OpenTelemetry tracer, never with the token, so loading this stays small.
 */
export const proxy = (
  request: Request,
  target: StoredSandboxUrl,
  options?: { signal?: AbortSignal }
): Promise<Response> =>
  trace
    .getTracer('@scaffoldly/rowdy')
    .startActiveSpan('proxy', { attributes: { 'rowdy.proxy.method': request.method } }, async (span) => {
      try {
        // An invalid date is an expired one.
        if (!(new Date(target.expiresAt).getTime() > Date.now())) {
          span.setAttribute('rowdy.proxy.status', 410);
          return new Response('This link has expired.\n', { status: 410, headers: TEXT });
        }
        // rowdy's own port runs any command as root: behind this, a link would be the key to it. One with no port is
        // url()'s default, which is that port.
        const port = Object.entries(target.headers).find(([name]) => name.toLowerCase() === 'x-aws-proxy-port')?.[1];
        if (port !== undefined) span.setAttribute(ATTR_URL_PORT, Number(port));
        if (port === undefined || Number(port) === HOOKS_PORT) {
          span.setAttribute('rowdy.proxy.status', 403);
          return new Response("This sandbox port can't be proxied.\n", { status: 403, headers: TEXT });
        }

        const worker = typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'undefined';
        const websocket = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
        if (websocket && !worker) {
          span.setAttribute('rowdy.proxy.status', 501);
          return new Response("WebSockets are proxied in a Worker, not by Node's fetch.\n", {
            status: 501,
            headers: TEXT,
          });
        }

        const incoming = new URL(request.url);
        const upstream = new URL(target.url);
        const headers = new Headers(request.headers);
        [
          ...HOP_BY_HOP,
          // Those its Connection names are hop-by-hop too.
          ...(request.headers.get('connection') ?? '').split(',').map((name) => name.trim().toLowerCase()),
          'host',
          ...[...headers.keys()].filter((name) => AWS_PROXY.test(name)),
        ]
          .filter(Boolean)
          .forEach((name) => headers.delete(name));
        if (websocket) headers.set('upgrade', 'websocket');
        headers.set('x-forwarded-host', incoming.host);
        headers.set('x-forwarded-proto', incoming.protocol.replace(/:$/, ''));
        // Set last: a client's own can't stand in for them.
        Object.entries(target.headers).forEach(([name, value]) => headers.set(name, value));

        const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body;
        let response: Response;
        try {
          response = await fetch(new URL(`${incoming.pathname}${incoming.search}`, upstream.origin), {
            method: request.method,
            headers,
            body,
            // A redirect is the browser's to follow, through this proxy.
            redirect: 'manual',
            signal: options?.signal,
            // Node streams a request body only half-duplex.
            ...(body ? { duplex: 'half' } : {}),
          } as RequestInit);
        } catch (error) {
          if (options?.signal?.aborted) throw error;
          span.setAttribute('rowdy.proxy.status', 502);
          // Never the error itself, which can say what was sent.
          return new Response('The sandbox could not be reached.\n', { status: 502, headers: TEXT });
        }
        span.setAttribute('rowdy.proxy.status', response.status);

        // The Worker bridges the socket it carries.
        if (response.status === 101) return response;

        const out = new Headers(response.headers);
        [
          ...HOP_BY_HOP,
          ...(response.headers.get('connection') ?? '').split(',').map((name) => name.trim().toLowerCase()),
          ...[...out.keys()].filter((name) => AWS_PROXY.test(name)),
          // Node's fetch hands back a decoded body under its encoding's headers; a Worker encodes it again itself.
          ...(worker ? [] : ['content-encoding', 'content-length']),
        ]
          .filter(Boolean)
          .forEach((name) => out.delete(name));
        // Back to this proxy, not to the sandbox, whose links work only with its headers.
        const location = out.get('location');
        if (location) {
          const to = new URL(location, upstream.origin);
          if (to.origin === upstream.origin) {
            out.set('location', `${incoming.origin}${to.pathname}${to.search}${to.hash}`);
          }
        }
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers: out });
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
        throw error;
      } finally {
        span.end();
      }
    });
