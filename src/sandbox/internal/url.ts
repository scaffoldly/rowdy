/* eslint-disable no-restricted-globals -- a Worker loads this: routes.ts's URI brings fs, path and the rest, and WHATWG URL is all it has. */
import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Sandbox } from '..';
import type { SandboxUrl } from '../core';
import { HOOKS_PORT } from '../../aws/microvm/hooks';
import { ATTR_URL_PORT } from './semconv';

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
 * A sandbox's URL for one port: its endpoint, the headers that let a request through, and when they stop working. Its
 * fields are its only own enumerable properties, so JSON keeps them and nothing else: its sandbox's name and runtime
 * among them, never the sandbox. Given its sandbox, as `url()` gives it, it renews its headers past their half-life.
 * `new SandboxUrlImpl(JSON.parse(stored))` makes it again with no sandbox to ask, and `SandboxUrl.from` with it.
 */
export class SandboxUrlImpl implements SandboxUrl {
  url: string;
  headers: Record<string, string>;
  expiresAt: Date;
  readonly name?: string;
  readonly runtime?: string;
  readonly meta?: Record<string, string>;
  /** When its headers were made: it renews them past halfway to `expiresAt`. */
  issuedAt: Date;
  // One renewal for every request that finds it expired at once.
  private renewal?: Promise<void>;

  constructor(
    {
      url,
      headers,
      expiresAt,
      name,
      runtime,
      meta,
      issuedAt,
    }: Omit<SandboxUrl<Date | string>, 'proxy' | 'toJSON'> & {
      name?: string;
      runtime?: string;
      meta?: Record<string, string>;
      issuedAt?: Date | string;
    },
    private readonly sandbox?: {
      url(
        port: number,
        options?: { signal?: AbortSignal }
      ): Promise<Omit<SandboxUrl<Date | string>, 'proxy' | 'toJSON'>>;
    } & Partial<Pick<Sandbox<string>, 'name' | 'runtime' | 'meta'>>
  ) {
    this.url = url;
    this.headers = { ...headers };
    this.expiresAt = new Date(expiresAt);
    // Which sandbox it's for, kept with it, for `SandboxUrl.from` to find it again by.
    if (sandbox?.name ?? name) this.name = sandbox?.name ?? name;
    if (sandbox?.runtime ?? runtime) this.runtime = sandbox?.runtime ?? runtime;
    if (sandbox?.meta ?? meta) this.meta = { ...(sandbox?.meta ?? meta) };
    // Without one, as made just now: it renews no sooner than it expires.
    this.issuedAt = issuedAt === undefined ? new Date() : new Date(issuedAt);
    Object.defineProperties(this, {
      sandbox: { enumerable: false },
      renewal: { enumerable: false, writable: true, value: undefined },
    });
  }

  toJSON(): ReturnType<SandboxUrl['toJSON']> {
    const { url, headers, expiresAt, issuedAt, name, runtime, meta } = this;
    // An invalid date's is null, which comes back as one long expired.
    return {
      url,
      headers,
      expiresAt: expiresAt.toJSON(),
      issuedAt: issuedAt.toJSON(),
      ...(name && { name }),
      ...(runtime && { runtime }),
      ...(meta && { meta }),
    };
  }

  /**
   * `request` forwarded here with these headers, for a client that can't set them, like a browser: its path, query,
   * method and body kept, and the response streamed back. Renewed past its half-life with its sandbox, and 410 once
   * expired without one; 403 for rowdy's own port, HOOKS_PORT,
   * or none, without asking it; 502 when it can't be reached; a WebSocket upgrade passed through in a Worker, and 501
   * in Node, whose `fetch` can't upgrade. Its span is on the host's global OpenTelemetry tracer, never with the token,
   * so loading this stays small.
   */
  proxy(request: Request, options?: { signal?: AbortSignal }): Promise<Response> {
    return trace
      .getTracer('@scaffoldly/rowdy')
      .startActiveSpan(
        'SandboxUrlImpl.proxy',
        { attributes: { 'rowdy.proxy.method': request.method } },
        async (span) => {
          try {
            // rowdy's own port runs any command as root: behind this, a link would be the key to it. One with no port is
            // url()'s default, which is that port.
            const port = Object.entries(this.headers).find(([name]) => name.toLowerCase() === 'x-aws-proxy-port')?.[1];
            if (port !== undefined) span.setAttribute(ATTR_URL_PORT, Number(port));
            if (port === undefined || Number(port) === HOOKS_PORT) {
              span.setAttribute('rowdy.proxy.status', 403);
              return new Response("This sandbox port can't be proxied.\n", { status: 403, headers: TEXT });
            }
            // An invalid date is an expired one. Without its sandbox, a Worker's say, it can't be renewed.
            if (!(this.expiresAt.getTime() > Date.now()) && !this.sandbox) {
              span.setAttribute('rowdy.proxy.status', 410);
              return new Response('This link has expired.\n', { status: 410, headers: TEXT });
            }
            // With it, renewed past its half-life, so a link in use never reaches its end.
            const issued = this.issuedAt.getTime();
            if (this.sandbox && !(Date.now() < issued + (this.expiresAt.getTime() - issued) / 2)) {
              this.renewal ??= this.sandbox
                .url(Number(port), { signal: options?.signal })
                .then(({ url, headers, expiresAt }) => {
                  this.url = url;
                  this.headers = { ...headers };
                  this.expiresAt = new Date(expiresAt);
                  this.issuedAt = new Date();
                })
                .finally(() => (this.renewal = undefined));
              try {
                await this.renewal;
                span.setAttribute('rowdy.proxy.renewed', true);
              } catch (error) {
                if (options?.signal?.aborted) throw error;
                // Its headers still work until they expire: a renewal that fails before then is tried again later.
                if (!(this.expiresAt.getTime() > Date.now())) {
                  span.setAttribute('rowdy.proxy.status', 502);
                  // Never the error itself, which can say what was sent.
                  return new Response('The link could not be renewed.\n', { status: 502, headers: TEXT });
                }
              }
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
            const upstream = new URL(this.url);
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
            Object.entries(this.headers).forEach(([name, value]) => headers.set(name, value));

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
            return new Response(response.body, {
              status: response.status,
              statusText: response.statusText,
              headers: out,
            });
          } catch (error) {
            span.recordException(error instanceof Error ? error : String(error));
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: error instanceof Error ? error.message : String(error),
            });
            throw error;
          } finally {
            span.end();
          }
        }
      );
  }
}
