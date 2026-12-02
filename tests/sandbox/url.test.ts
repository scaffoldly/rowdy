import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { gzipSync } from 'zlib';
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { SandboxUrl } from '@scaffoldly/rowdy/sandbox/core';
import { SandboxUrlImpl } from '../../src/sandbox/internal/url';

const TOKEN = 'sekrit-token';

describe('SandboxUrlImpl', () => {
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
      const response = await new SandboxUrlImpl(target()).proxy(
        request('/a/b?c=1&d=2', { method: 'POST', body: 'hello' })
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
      expect(seen).toMatchObject([{ method: 'POST', url: '/a/b?c=1&d=2', body: 'hello' }]);
      expect(seen[0]!.headers).toMatchObject({ 'x-aws-proxy-auth': TOKEN, 'x-aws-proxy-port': '3000' });
    });

    it("never lets a client's own proxy headers stand in for the target's", async () => {
      await new SandboxUrlImpl(target()).proxy(
        request('/', {
          headers: { 'X-AWS-PROXY-AUTH': 'forged', 'x-aws-proxy-port': '32768', 'x-aws-proxy-other': 'x' },
        })
      );

      expect(seen[0]!.headers).toMatchObject({ 'x-aws-proxy-auth': TOKEN, 'x-aws-proxy-port': '3000' });
      expect(seen[0]!.headers).not.toHaveProperty('x-aws-proxy-other');
    });

    it("drops one connection's headers, those its Connection names too, and says where it came from", async () => {
      await new SandboxUrlImpl(target()).proxy(
        request('/', {
          headers: {
            'keep-alive': 'timeout=5',
            te: 'trailers',
            'x-private': 'mine',
            connection: 'x-private',
            'x-app': 'kept',
          },
        })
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
      await new SandboxUrlImpl(target()).proxy(request('/', { method }));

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

      await new SandboxUrlImpl(target()).proxy(
        request('/', { method: 'PUT', body: stream, duplex: 'half' } as RequestInit)
      );

      expect(seen[0]!.body).toBe('one,two');
    });
  });

  describe('a response', () => {
    it('passes its status, text and headers back', async () => {
      handle = (_req, res) => {
        res.writeHead(201, 'Made', { 'x-app': 'yes', 'content-type': 'application/json' });
        res.end('{"a":1}');
      };

      const response = await new SandboxUrlImpl(target()).proxy(request());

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

      const response = await new SandboxUrlImpl(target()).proxy(request());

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

      const response = await new SandboxUrlImpl(target()).proxy(request());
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

      const response = await new SandboxUrlImpl(target()).proxy(request());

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

      const response = await new SandboxUrlImpl(target()).proxy(request());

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
      const response = await new SandboxUrlImpl(target(expiresAt)).proxy(request());

      expect(response.status).toBe(410);
      expect(await response.text()).toContain('expired');
      expect(seen).toEqual([]);
    });

    it('is forwarded with an ISO string still ahead', async () => {
      const response = await new SandboxUrlImpl(target(new Date(Date.now() + 60_000).toISOString())).proxy(request());

      expect(response.status).toBe(200);
    });
  });

  describe("rowdy's own port", () => {
    it.each([
      ['32768', { 'X-aws-proxy-auth': TOKEN, 'X-aws-proxy-port': '32768' }],
      ['32768, however it is cased', { 'x-aws-proxy-auth': TOKEN, 'X-AWS-PROXY-PORT': '32768' }],
      ["no port, which is url()'s default, rowdy's own", { 'X-aws-proxy-auth': TOKEN }],
    ])('is refused for %s, asking nothing upstream', async (_, headers) => {
      const response = await new SandboxUrlImpl({ ...target(), headers }).proxy(request());

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(TOKEN);
      expect(seen).toEqual([]);
    });

    it("isn't refused for a client asking for it in its own headers", async () => {
      const response = await new SandboxUrlImpl(target()).proxy(
        request('/', { headers: { 'x-aws-proxy-port': '32768' } })
      );

      expect(response.status).toBe(200);
      expect(seen[0]!.headers['x-aws-proxy-port']).toBe('3000');
    });
  });

  describe('kept as JSON', () => {
    it('is its fields alone, and made again from them', async () => {
      const sandbox = { name: 'box', runtime: 'aws.microvm', meta: { sub: 'github:1' }, url: jest.fn() };
      const kept = JSON.parse(JSON.stringify(new SandboxUrlImpl(target(), sandbox)));

      expect(Object.keys(kept).sort()).toEqual(['expiresAt', 'headers', 'issuedAt', 'meta', 'name', 'runtime', 'url']);
      expect(typeof kept.expiresAt).toBe('string');
      const again = new SandboxUrlImpl(kept);
      expect(again.expiresAt).toBeInstanceOf(Date);
      expect((await again.proxy(request())).status).toBe(200);
    });
  });

  describe('toJSON', () => {
    it('is its fields, expiresAt an ISO string, and no name or runtime without a sandbox', () => {
      const at = new Date(Date.now() + 60_000);

      expect(new SandboxUrlImpl(target(at)).toJSON()).toEqual({
        url: origin,
        headers: { 'X-aws-proxy-auth': TOKEN, 'X-aws-proxy-port': '3000' },
        expiresAt: at.toISOString(),
        issuedAt: expect.any(String),
      });
    });

    it('is what JSON.stringify gives', () => {
      const url = new SandboxUrlImpl(target(), {
        name: 'box',
        runtime: 'aws.microvm',
        meta: { sub: 'github:1' },
        url: jest.fn(),
      });

      expect(JSON.parse(JSON.stringify(url))).toEqual(url.toJSON());
    });
  });

  describe('its sandbox, kept by name', () => {
    it("keeps its sandbox's name and runtime as JSON, never the sandbox, and again once made from JSON", () => {
      const sandbox = { name: 'box', runtime: 'aws.microvm', meta: { sub: 'github:1' }, url: jest.fn() };

      const kept = JSON.parse(JSON.stringify(new SandboxUrlImpl(target(), sandbox)));
      const again = JSON.parse(JSON.stringify(new SandboxUrlImpl(kept)));

      expect(Object.keys(kept).sort()).toEqual(['expiresAt', 'headers', 'issuedAt', 'meta', 'name', 'runtime', 'url']);
      expect(again).toEqual(kept);
    });
  });

  describe('expired, with its sandbox', () => {
    const renewed = () => ({
      url: origin,
      headers: { 'X-aws-proxy-auth': 'renewed-token', 'X-aws-proxy-port': '3000' },
      expiresAt: new Date(Date.now() + 60_000),
    });

    it('renews its headers from its sandbox, for its port, and forwards with them', async () => {
      const sandbox = {
        name: 'box',
        runtime: 'aws.microvm',
        meta: { sub: 'github:1' },
        url: jest.fn().mockResolvedValue(renewed()),
      };
      const url = new SandboxUrlImpl(target(new Date(0)), sandbox);

      const response = await url.proxy(request());

      expect(response.status).toBe(200);
      expect(sandbox.url).toHaveBeenCalledWith(3000, expect.objectContaining({}));
      expect(seen[0]!.headers['x-aws-proxy-auth']).toBe('renewed-token');
      expect(url.headers['X-aws-proxy-auth']).toBe('renewed-token');
      expect(url.expiresAt.getTime()).toBeGreaterThan(Date.now());
    });

    it('renews once for requests that find it expired at once, and not again while it lasts', async () => {
      const sandbox = {
        name: 'box',
        runtime: 'aws.microvm',
        meta: { sub: 'github:1' },
        url: jest.fn().mockResolvedValue(renewed()),
      };
      const url = new SandboxUrlImpl(target(new Date(0)), sandbox);

      const responses = await Promise.all([url.proxy(request()), url.proxy(request()), url.proxy(request())]);
      await url.proxy(request());

      expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
      expect(sandbox.url).toHaveBeenCalledTimes(1);
      expect(seen).toHaveLength(4);
    });

    it("is 502 when it can't be renewed, saying nothing of why, and tries again on the next request", async () => {
      const sandbox = {
        name: 'box',
        runtime: 'aws.microvm',
        meta: { sub: 'github:1' },
        url: jest
          .fn()
          .mockRejectedValueOnce(new Error(`denied for ${TOKEN}`))
          .mockResolvedValueOnce(renewed()),
      };
      const url = new SandboxUrlImpl(target(new Date(0)), sandbox);

      const failed = await url.proxy(request());

      expect(failed.status).toBe(502);
      expect(await failed.text()).not.toContain(TOKEN);
      expect(seen).toEqual([]);
      expect((await url.proxy(request())).status).toBe(200);
      expect(sandbox.url).toHaveBeenCalledTimes(2);
    });

    it("refuses rowdy's own port before renewing anything", async () => {
      const sandbox = { name: 'box', runtime: 'aws.microvm', meta: { sub: 'github:1' }, url: jest.fn() };
      const url = new SandboxUrlImpl({ ...target(new Date(0)), headers: { 'X-aws-proxy-port': '32768' } }, sandbox);

      expect((await url.proxy(request())).status).toBe(403);
      expect(sandbox.url).not.toHaveBeenCalled();
    });
  });

  describe('its half-life, with its sandbox', () => {
    const renewed = () => ({
      url: origin,
      headers: { 'X-aws-proxy-auth': 'renewed-token', 'X-aws-proxy-port': '3000' },
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    const sandboxed = (url = jest.fn().mockResolvedValue(renewed())) => ({
      name: 'box',
      runtime: 'aws.microvm',
      meta: {},
      url,
    });

    it("doesn't renew before halfway", async () => {
      const sandbox = sandboxed();
      const url = new SandboxUrlImpl(
        { ...target(new Date(Date.now() + 40 * 60_000)), issuedAt: new Date(Date.now() - 20 * 60_000) },
        sandbox
      );

      await url.proxy(request());

      expect(sandbox.url).not.toHaveBeenCalled();
      expect(seen[0]!.headers['x-aws-proxy-auth']).toBe(TOKEN);
    });

    it('renews past halfway, still before it expires, and forwards with what it renewed', async () => {
      const sandbox = sandboxed();
      const url = new SandboxUrlImpl(
        { ...target(new Date(Date.now() + 20 * 60_000)), issuedAt: new Date(Date.now() - 40 * 60_000) },
        sandbox
      );

      await url.proxy(request());

      expect(sandbox.url).toHaveBeenCalledTimes(1);
      expect(seen[0]!.headers['x-aws-proxy-auth']).toBe('renewed-token');
      expect(url.issuedAt.getTime()).toBeGreaterThan(Date.now() - 1000);
    });

    it('forwards with its own headers when renewing fails before they expire, and tries again next time', async () => {
      const sandbox = sandboxed(jest.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(renewed()));
      const url = new SandboxUrlImpl(
        { ...target(new Date(Date.now() + 20 * 60_000)), issuedAt: new Date(Date.now() - 40 * 60_000) },
        sandbox
      );

      expect((await url.proxy(request())).status).toBe(200);
      expect(seen[0]!.headers['x-aws-proxy-auth']).toBe(TOKEN);
      await url.proxy(request());
      expect(seen[1]!.headers['x-aws-proxy-auth']).toBe('renewed-token');
    });

    it('keeps when it was issued as JSON, and renews from it once made again', () => {
      const issuedAt = new Date(Date.now() - 40 * 60_000);

      const kept = JSON.parse(JSON.stringify(new SandboxUrlImpl({ ...target(), issuedAt })));

      expect(kept.issuedAt).toBe(issuedAt.toISOString());
      expect(new SandboxUrlImpl(kept).issuedAt).toEqual(issuedAt);
    });
  });

  describe("sandbox/core's SandboxUrl.from, with a relay for a get", () => {
    const kept = (expiresIn: number, issuedAgo: number) => ({
      ...new SandboxUrlImpl({
        ...target(new Date(Date.now() + expiresIn)),
        issuedAt: new Date(Date.now() - issuedAgo),
        name: 'box',
        runtime: 'local.firecracker',
        meta: { sub: 'github:1' },
      }).toJSON(),
    });
    // A Worker's: where its credentials are, a sandbox's url(port) is made, and its JSON comes back.
    const relay = () => ({
      // Its fields alone, as JSON brings them back: expiresAt a string.
      url: jest.fn().mockResolvedValue({
        url: origin,
        headers: { 'X-aws-proxy-auth': 'relayed-token', 'X-aws-proxy-port': '3000' },
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      }),
    });

    it('is made again with nothing to renew through when its get finds nothing', async () => {
      const url = await SandboxUrl.from({ json: kept(-1000, 60 * 60_000), get: async () => undefined });

      expect(url['sandbox' as keyof typeof url]).toBeUndefined();
      expect((await url.proxy(request())).status).toBe(410);
    });

    it('asks its get for the name, runtime and meta it kept, of any runtime', async () => {
      const sandbox = relay();
      const get = jest.fn().mockResolvedValue(sandbox);

      await SandboxUrl.from({ json: kept(40 * 60_000, 20 * 60_000), get });

      expect(get).toHaveBeenCalledWith({ name: 'box', runtime: 'local.firecracker', meta: { sub: 'github:1' } });
      expect(sandbox.url).not.toHaveBeenCalled();
    });

    it('comes back renewed through it when past its half-life, and renews through it again', async () => {
      const sandbox = relay();

      const url = await SandboxUrl.from({ json: kept(20 * 60_000, 40 * 60_000), get: async () => sandbox });

      expect(sandbox.url).toHaveBeenCalledWith(3000);
      expect(url.headers['X-aws-proxy-auth']).toBe('relayed-token');
      expect(url.expiresAt).toBeInstanceOf(Date);
      expect(url.expiresAt.getTime()).toBeGreaterThan(Date.now());
      expect(url.toJSON()).toMatchObject({ name: 'box', runtime: 'local.firecracker', meta: { sub: 'github:1' } });
      expect(url['sandbox' as keyof typeof url]).toBe(sandbox);
    });

    it('comes back as kept when its relay fails, and proxy forwards with its headers while they last', async () => {
      const sandbox = { url: jest.fn().mockRejectedValue(new Error('relay down')) };

      const url = await SandboxUrl.from({ json: kept(20 * 60_000, 40 * 60_000), get: async () => sandbox });

      expect(url.headers['X-aws-proxy-auth']).toBe(TOKEN);
      expect(url['sandbox' as keyof typeof url]).toBe(sandbox);
      expect((await url.proxy(request())).status).toBe(200);
      expect(seen[0]!.headers['x-aws-proxy-auth']).toBe(TOKEN);
      expect(sandbox.url).toHaveBeenCalledTimes(2);
    });

    it('comes back as kept when its relay fails after it expired, and proxy is 502 once it fails again', async () => {
      const sandbox = { url: jest.fn().mockRejectedValue(new Error('relay down')) };

      const url = await SandboxUrl.from({ json: kept(-1000, 60 * 60_000), get: async () => sandbox });

      expect((await url.proxy(request())).status).toBe(502);
      expect(seen).toEqual([]);
    });

    it('still rejects as its get does', async () => {
      await expect(
        SandboxUrl.from({
          json: kept(20 * 60_000, 40 * 60_000),
          get: () => Promise.reject(new Error('Not a sandbox: box')),
        })
      ).rejects.toThrow('Not a sandbox: box');
    });

    it("renews through it inside proxy, once past its half-life, with the relay's headers", async () => {
      const sandbox = relay();
      const url = await SandboxUrl.from({ json: kept(40 * 60_000, 20 * 60_000), get: async () => sandbox });
      Object.assign(url, { issuedAt: new Date(Date.now() - 50 * 60_000) });

      await url.proxy(request());

      expect(sandbox.url).toHaveBeenCalledTimes(1);
      expect(seen[0]!.headers['x-aws-proxy-auth']).toBe('relayed-token');
    });
  });

  describe('a sandbox it cannot reach', () => {
    it('is 502, saying nothing of what was sent', async () => {
      const closed = target();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      server = createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      const response = await new SandboxUrlImpl(closed).proxy(request());

      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain(TOKEN);
    });

    it("rejects when the caller's signal aborts", async () => {
      handle = () => undefined;
      const controller = new AbortController();

      const response = new SandboxUrlImpl(target()).proxy(request(), { signal: controller.signal });
      setTimeout(() => controller.abort(new Error('stop')), 50);

      await expect(response).rejects.toThrow('stop');
    });
  });

  describe('a WebSocket', () => {
    const upgrade = (): Request =>
      request('/socket', { headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'k' } });

    it("is 501 in Node, whose fetch can't upgrade, asking nothing upstream", async () => {
      const response = await new SandboxUrlImpl(target()).proxy(upgrade());

      expect(response.status).toBe(501);
      expect(seen).toEqual([]);
    });

    it('is passed through in a Worker: the upstream 101, whose socket the Worker bridges', async () => {
      (globalThis as { WebSocketPair?: unknown }).WebSocketPair = class {};
      const switched = { status: 101, webSocket: {} };
      const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(switched as unknown as Response);

      const response = await new SandboxUrlImpl(target()).proxy(upgrade());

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
      await new SandboxUrlImpl(target()).proxy(request('/?token=no', { method: 'POST', body: 'x' }));

      const span = spans.getFinishedSpans().find(({ name }) => name === 'SandboxUrlImpl.proxy');
      expect(span?.attributes).toMatchObject({
        'rowdy.proxy.method': 'POST',
        'url.port': 3000,
        'rowdy.proxy.status': 200,
      });
      expect(JSON.stringify({ name: span?.name, attributes: span?.attributes, events: span?.events })).not.toContain(
        TOKEN
      );
    });

    it('says it renewed its headers', async () => {
      const sandbox = {
        name: 'box',
        runtime: 'aws.microvm',
        meta: { sub: 'github:1' },
        url: jest.fn().mockResolvedValue({ ...target(), expiresAt: new Date(Date.now() + 60_000) }),
      };

      await new SandboxUrlImpl(target(new Date(0)), sandbox).proxy(request());

      expect(spans.getFinishedSpans().find(({ name }) => name === 'SandboxUrlImpl.proxy')?.attributes).toMatchObject({
        'rowdy.proxy.renewed': true,
        'rowdy.proxy.status': 200,
      });
    });

    it('says why it refused, as a status', async () => {
      await new SandboxUrlImpl(target(new Date(0))).proxy(request());

      expect(spans.getFinishedSpans().find(({ name }) => name === 'SandboxUrlImpl.proxy')?.attributes).toMatchObject({
        'rowdy.proxy.status': 410,
      });
    });

    it('records an abort as its error', async () => {
      handle = () => undefined;
      const controller = new AbortController();
      const response = new SandboxUrlImpl(target()).proxy(request(), { signal: controller.signal });
      setTimeout(() => controller.abort(new Error('stop')), 50);

      await expect(response).rejects.toThrow('stop');

      expect(spans.getFinishedSpans().find(({ name }) => name === 'SandboxUrlImpl.proxy')?.status.code).toBe(2);
    });
  });
});
