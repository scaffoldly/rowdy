import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { gzipSync } from 'zlib';
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { proxy } from '@scaffoldly/rowdy/sandbox/core';

const TOKEN = 'sekrit-token';

describe('proxy', () => {
  type Seen = { method?: string; url?: string; headers: IncomingMessage['headers']; body: string };
  let server: Server;
  let origin: string;
  let seen: Seen[];
  let handle: (req: IncomingMessage, res: ServerResponse, body: string) => void;

  beforeEach(async () => {
    seen = [];
    handle = (_req, res) => res.end('ok');
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        handle(req, res, body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    delete (globalThis as { WebSocketPair?: unknown }).WebSocketPair;
    jest.restoreAllMocks();
  });

  const target = (expiresAt: Date | string = new Date(Date.now() + 60_000)) => ({
    url: origin,
    headers: { 'X-aws-proxy-auth': TOKEN, 'X-aws-proxy-port': '3000' },
    expiresAt,
  });
  const request = (path = '/', init?: RequestInit): Request => new Request(`https://abc.rowdy.run${path}`, init);

  describe('a request', () => {
    it('keeps its method, path, query and body, and adds the target headers', async () => {
      const response = await proxy(request('/a/b?c=1&d=2', { method: 'POST', body: 'hello' }), target());

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
      expect(seen).toMatchObject([{ method: 'POST', url: '/a/b?c=1&d=2', body: 'hello' }]);
      expect(seen[0]!.headers).toMatchObject({ 'x-aws-proxy-auth': TOKEN, 'x-aws-proxy-port': '3000' });
    });

    it("never lets a client's own proxy headers stand in for the target's", async () => {
      await proxy(
        request('/', {
          headers: { 'X-AWS-PROXY-AUTH': 'forged', 'x-aws-proxy-port': '32768', 'x-aws-proxy-other': 'x' },
        }),
        target()
      );

      expect(seen[0]!.headers).toMatchObject({ 'x-aws-proxy-auth': TOKEN, 'x-aws-proxy-port': '3000' });
      expect(seen[0]!.headers).not.toHaveProperty('x-aws-proxy-other');
    });

    it("drops one connection's headers, those its Connection names too, and says where it came from", async () => {
      await proxy(
        request('/', {
          headers: {
            'keep-alive': 'timeout=5',
            te: 'trailers',
            'x-private': 'mine',
            connection: 'x-private',
            'x-app': 'kept',
          },
        }),
        target()
      );

      const { headers } = seen[0]!;
      expect(headers).not.toHaveProperty('keep-alive');
      expect(headers).not.toHaveProperty('te');
      expect(headers).not.toHaveProperty('x-private');
      expect(headers['x-app']).toBe('kept');
      expect(headers.host).toBe(origin.replace(/^http:\/\//, ''));
      expect(headers['x-forwarded-host']).toBe('abc.rowdy.run');
      expect(headers['x-forwarded-proto']).toBe('https');
    });

    it.each(['GET', 'HEAD'])('sends no body with %s', async (method) => {
      await proxy(request('/', { method }), target());

      expect(seen[0]!.body).toBe('');
    });

    it('streams a body it is given as a stream', async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('one,'));
          controller.enqueue(new TextEncoder().encode('two'));
          controller.close();
        },
      });

      await proxy(request('/', { method: 'PUT', body: stream, duplex: 'half' } as RequestInit), target());

      expect(seen[0]!.body).toBe('one,two');
    });
  });

  describe('a response', () => {
    it('passes its status, text and headers back', async () => {
      handle = (_req, res) => {
        res.writeHead(201, 'Made', { 'x-app': 'yes', 'content-type': 'application/json' });
        res.end('{"a":1}');
      };

      const response = await proxy(request(), target());

      expect(response.status).toBe(201);
      expect(response.statusText).toBe('Made');
      expect(response.headers.get('x-app')).toBe('yes');
      expect(await response.json()).toEqual({ a: 1 });
    });

    it('never carries a proxy header back, nor one connection’s', async () => {
      handle = (_req, res) => {
        res.writeHead(200, {
          'x-aws-proxy-auth': TOKEN,
          'X-Aws-Proxy-Port': '3000',
          'keep-alive': 'timeout=5',
          'x-hop': 'gone',
          connection: 'x-hop',
        });
        res.end('ok');
      };

      const response = await proxy(request(), target());

      const all = JSON.stringify([...response.headers]);
      expect(all).not.toContain(TOKEN);
      expect(response.headers.get('x-aws-proxy-port')).toBeNull();
      expect(response.headers.get('keep-alive')).toBeNull();
      expect(response.headers.get('x-hop')).toBeNull();
    });

    it('streams, rather than waiting for the whole body', async () => {
      let finish: () => void = () => undefined;
      handle = (_req, res) => {
        res.writeHead(200);
        res.write('first');
        finish = () => res.end('last');
      };

      const response = await proxy(request(), target());
      const reader = response.body!.getReader();
      const { value } = await reader.read();

      expect(new TextDecoder().decode(value)).toBe('first');
      finish();
      let rest = '';
      for (let read = await reader.read(); !read.done; read = await reader.read())
        rest += new TextDecoder().decode(read.value);
      expect(rest).toBe('last');
    });

    it("gives Node's decoded body without the encoding it no longer has", async () => {
      handle = (_req, res) => {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end(gzipSync('unzipped'));
      };

      const response = await proxy(request(), target());

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(await response.text()).toBe('unzipped');
    });
  });

  describe('a redirect', () => {
    it.each([
      ['an absolute one to the sandbox', () => `${origin}/next?x=1#top`, 'https://abc.rowdy.run/next?x=1#top'],
      ['a relative one', () => '/next', 'https://abc.rowdy.run/next'],
      ['one elsewhere', () => 'https://example.com/away', 'https://example.com/away'],
    ])('passes %s back, through this proxy when it is to the sandbox', async (_, location, expected) => {
      handle = (_req, res) => {
        res.writeHead(302, { location: location() });
        res.end();
      };

      const response = await proxy(request(), target());

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(expected);
      expect(seen).toHaveLength(1);
    });
  });

  describe('an expired link', () => {
    it.each([
      ['a Date in the past', new Date(Date.now() - 1000)],
      ['an ISO string in the past', new Date(Date.now() - 1000).toISOString()],
      ['now', new Date()],
      ['an invalid date', 'not a date'],
    ])('is 410 for %s, asking nothing upstream', async (_, expiresAt) => {
      const response = await proxy(request(), target(expiresAt));

      expect(response.status).toBe(410);
      expect(await response.text()).toContain('expired');
      expect(seen).toEqual([]);
    });

    it('is forwarded with an ISO string still ahead', async () => {
      const response = await proxy(request(), target(new Date(Date.now() + 60_000).toISOString()));

      expect(response.status).toBe(200);
    });
  });

  describe("rowdy's own port", () => {
    it.each([
      ['32768', { 'X-aws-proxy-auth': TOKEN, 'X-aws-proxy-port': '32768' }],
      ['32768, however it is cased', { 'x-aws-proxy-auth': TOKEN, 'X-AWS-PROXY-PORT': '32768' }],
      ["no port, which is url()'s default, rowdy's own", { 'X-aws-proxy-auth': TOKEN }],
    ])('is refused for %s, asking nothing upstream', async (_, headers) => {
      const response = await proxy(request(), { ...target(), headers });

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(TOKEN);
      expect(seen).toEqual([]);
    });

    it("isn't refused for a client asking for it in its own headers", async () => {
      const response = await proxy(request('/', { headers: { 'x-aws-proxy-port': '32768' } }), target());

      expect(response.status).toBe(200);
      expect(seen[0]!.headers['x-aws-proxy-port']).toBe('3000');
    });
  });

  describe('a sandbox it cannot reach', () => {
    it('is 502, saying nothing of what was sent', async () => {
      const closed = target();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      server = createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      const response = await proxy(request(), closed);

      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain(TOKEN);
    });

    it("rejects when the caller's signal aborts", async () => {
      handle = () => undefined;
      const controller = new AbortController();

      const response = proxy(request(), target(), { signal: controller.signal });
      setTimeout(() => controller.abort(new Error('stop')), 50);

      await expect(response).rejects.toThrow('stop');
    });
  });

  describe('a WebSocket', () => {
    const upgrade = (): Request =>
      request('/socket', { headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'k' } });

    it("is 501 in Node, whose fetch can't upgrade, asking nothing upstream", async () => {
      const response = await proxy(upgrade(), target());

      expect(response.status).toBe(501);
      expect(seen).toEqual([]);
    });

    it('is passed through in a Worker: the upstream 101, whose socket the Worker bridges', async () => {
      (globalThis as { WebSocketPair?: unknown }).WebSocketPair = class {};
      const switched = { status: 101, webSocket: {} };
      const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(switched as unknown as Response);

      const response = await proxy(upgrade(), target());

      expect(response).toBe(switched);
      const [url, init] = fetch.mock.calls[0]!;
      const headers = new Headers((init as RequestInit).headers);
      expect(`${url}`).toBe(`${origin}/socket`);
      expect(headers.get('upgrade')).toBe('websocket');
      expect(headers.get('sec-websocket-key')).toBe('k');
      expect(headers.get('x-aws-proxy-auth')).toBe(TOKEN);
      expect(headers.get('connection')).toBeNull();
    });
  });

  describe('its span', () => {
    const spans = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] });
    beforeAll(() => trace.setGlobalTracerProvider(provider));
    afterAll(() => trace.disable());
    beforeEach(() => spans.reset());

    it("is on the host's global tracer, saying the method, port and status, never the token", async () => {
      await proxy(request('/?token=no', { method: 'POST', body: 'x' }), target());

      const span = spans.getFinishedSpans().find(({ name }) => name === 'proxy');
      expect(span?.attributes).toMatchObject({
        'rowdy.proxy.method': 'POST',
        'url.port': 3000,
        'rowdy.proxy.status': 200,
      });
      expect(JSON.stringify({ name: span?.name, attributes: span?.attributes, events: span?.events })).not.toContain(
        TOKEN
      );
    });

    it('says why it refused, as a status', async () => {
      await proxy(request(), target(new Date(0)));

      expect(spans.getFinishedSpans().find(({ name }) => name === 'proxy')?.attributes).toMatchObject({
        'rowdy.proxy.status': 410,
      });
    });

    it('records an abort as its error', async () => {
      handle = () => undefined;
      const controller = new AbortController();
      const response = proxy(request(), target(), { signal: controller.signal });
      setTimeout(() => controller.abort(new Error('stop')), 50);

      await expect(response).rejects.toThrow('stop');

      expect(spans.getFinishedSpans().find(({ name }) => name === 'proxy')?.status.code).toBe(2);
    });
  });
});
