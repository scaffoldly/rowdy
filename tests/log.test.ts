import { context, SpanKind, SpanStatusCode, trace, type MeterProvider } from '@opentelemetry/api';
import {
  SeverityNumber,
  type Logger as OtelLogger,
  type LoggerProvider,
  type LogRecord,
} from '@opentelemetry/api-logs';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import {
  BehaviorSubject,
  defer,
  lastValueFrom,
  Observable,
  of,
  throwError,
  race,
  timer,
  map,
  NEVER,
  retry,
  tap,
  toArray,
} from 'rxjs';
import pino from 'pino';
import {
  ILoggable,
  log,
  Logger,
  mask,
  maskEnv,
  maskHeaders,
  maskJson,
  maskQuery,
  maskUrl,
  type Level,
  type Sink,
} from '../src/log';
import type { CdkOptions } from '../src/cdk';
import { Attributes, poll, Redact, retrying, Trace, type AttributeInput } from '../src/internal/trace';
import { CdkInstrumentation } from '../src/otel';

describe('log masking', () => {
  describe('mask', () => {
    it('keeps a short prefix and suffix and the length', () => {
      expect(mask('ghp_0123456789abcdefghijklmnopqrstuvwxyz')).toBe('ghp_…wxyz (40 chars)');
      expect(mask('ASIAZDG6SNT5EXAMPLE1')).toBe('AS…E1 (20 chars)');
    });

    it('never reveals more than a quarter of the string', () => {
      for (const length of [8, 9, 15, 16, 31, 32, 64, 500]) {
        const value = 'x'.repeat(length);
        const shown = mask(value).split(' (')[0]!.replace('…', '').length;
        expect(shown).toBeLessThanOrEqual(length / 4);
        expect(shown).toBeLessThanOrEqual(8);
      }
    });

    it('shows nothing but the length for short values', () => {
      expect(mask('hunter2')).toBe('… (7 chars)');
      expect(mask('')).toBe('… (0 chars)');
      expect(mask(undefined)).toBe('… (0 chars)');
    });
  });

  it('maskEnv keeps every name and masks every value', () => {
    const out = maskEnv({ CF_API_TOKEN: 'cf-0123456789abcdef0123456789abcdef', PATH: '/usr/bin', EMPTY: undefined });
    expect(out).toBe('[CF_API_TOKEN=cf-0…cdef (35 chars), PATH=/…n (8 chars), EMPTY=… (0 chars)]');
    expect(out).not.toContain('0123456789abcdef0123456789abcdef');
  });

  it('maskEnv shows the values of names in plain as they are', () => {
    const out = maskEnv(
      { CF_API_TOKEN: 'cf-0123456789abcdef0123456789abcdef', HTTP_HOST: 'nuss.io', UNSET: undefined },
      new Set(['HTTP_HOST', 'UNSET'])
    );
    expect(out).toBe('[CF_API_TOKEN=cf-0…cdef (35 chars), HTTP_HOST=nuss.io, UNSET=]');
  });

  describe('maskHeaders', () => {
    it('masks credential headers by name, case-insensitively, and keeps the rest readable', () => {
      const out = maskHeaders({
        Host: 'nuss.io',
        Authorization: 'token gho_canarycanarycanarycanarycanary1234',
        cookie: 'session=canary-cookie-value-0123456789',
        'X-Api-Key': 'canary-api-key-0123456789abcdef',
        'x-console-token': 'hunter2',
        'x-amz-security-token': 'canary-sts-0123456789abcdefghijklmnopqrstuvwxyz',
        'user-agent': 'curl/8.7.1',
      });
      expect(out).toContain('Host=nuss.io');
      expect(out).toContain('user-agent=curl/8.7.1');
      expect(out).toContain('Authorization=toke…1234 (44 chars)');
      expect(out).toContain('x-console-token=… (7 chars)');
      for (const canary of ['canarycanary', 'canary-cookie', 'canary-api-key', 'hunter2', 'canary-sts']) {
        expect(out).not.toContain(canary);
      }
    });

    it('masks each value of a repeated header and query secrets inside URL-valued headers', () => {
      const out = maskHeaders({
        'set-cookie': ['a=canary-cookie-one-0123456789', 'b=canary-cookie-two-0123456789'],
        referer: 'https://example.com/cb?code=ok&access_token=canary-referer-token-0123456789',
      });
      expect(out).not.toContain('canary-cookie');
      expect(out).not.toContain('canary-referer-token');
      expect(out).toContain('referer=https://example.com/cb?code=… (2 chars)&access_token=');
      expect(out.match(/chars\)/g)).toHaveLength(4);
    });
  });

  describe('maskQuery and maskUrl', () => {
    it('keeps parameter names and masks sensitive-named values', () => {
      expect(maskQuery('page=2&token=canary-query-token-0123456789')).toBe('page=2&token=can…789 (29 chars)');
      expect(maskQuery('')).toBe('');
    });

    it('masks one-time codes, keys and signatures by whole-word name, not by substring', () => {
      const secret = 'canary-0123456789-abcdef';
      const sensitive = ['code', 'auth_code', 'key', 'apikey', 'api_key', 'x-api-key', 'sig', 'X-Amz-Signature'];
      for (const name of [...sensitive, 'otp', 'jwt', 'pin', 'id_token', 'passcode']) {
        expect(maskQuery(`${name}=${secret}`)).not.toContain(secret);
      }
      for (const name of ['keyword', 'encoded', 'design', 'postcode', 'content-encoding', 'page', 'spinner', 'state']) {
        expect(maskQuery(`${name}=${secret}`)).toBe(`${name}=${secret}`);
      }
    });

    it('masks a URL password and sensitive query values, and leaves the rest of the URL alone', () => {
      const out = maskUrl(
        'https://user:canary-password-0123456789@example.com:8443/a/b?x=1&api_key=canary-key-0123456789#frag'
      );
      expect(out).toBe('https://user:can…789 (26 chars)@example.com:8443/a/b?x=1&api_key=ca…89 (21 chars)#frag');
    });

    it('passes through URLs with nothing to mask, opaque URLs and non-URLs', () => {
      expect(maskUrl('http://localhost:3000/health')).toBe('http://localhost:3000/health');
      expect(maskUrl('rowdy://http:404/')).toBe('rowdy://http:404/');
      expect(maskUrl('data:application/json;base64,e30=')).toBe('data:application/json;base64,e30=');
      expect(maskUrl('not a url')).toBe('not a url');
    });
  });

  describe('maskJson', () => {
    it('masks Lambda environment maps wherever they appear', () => {
      const out = maskJson({
        FunctionName: 'fn',
        Environment: { Variables: { GH_TOKEN: 'gho_canarycanarycanarycanarycanary1234', ROWDY_DEBUG: 'true' } },
      });
      expect(out).toContain('"FunctionName":"fn"');
      expect(out).toContain('"GH_TOKEN":"gho_…1234 (38 chars)"');
      expect(out).toContain('"ROWDY_DEBUG":"… (4 chars)"');
      expect(out).not.toContain('canarycanary');
    });

    it('masks key-named strings, and leaves a bare Key and an access key id readable', () => {
      const out = JSON.parse(
        maskJson({
          API_KEY: 'sk-live-abcdef1234567890',
          apiKey: 'abcdef1234567890',
          privateKey: 'pem',
          Key: 'photos/1.png',
          accessKeyId: 'AKIDEXAMPLE',
        })
      );
      expect(out).toEqual({
        API_KEY: 'sk-…890 (24 chars)',
        apiKey: 'ab…90 (16 chars)',
        privateKey: '… (3 chars)',
        Key: 'photos/1.png',
        accessKeyId: 'AKIDEXAMPLE',
      });
    });

    it('masks an auth header, and leaves an author and an AuthType readable', () => {
      const out = JSON.parse(
        maskJson({
          headers: { 'X-aws-proxy-auth': 'secretsecret', auth: 'basic', 'X-aws-proxy-port': '8080' },
          author: 'christian',
          AuthType: 'NONE',
        })
      );
      expect(out).toEqual({
        headers: { 'X-aws-proxy-auth': 's…t (12 chars)', auth: '… (5 chars)', 'X-aws-proxy-port': '8080' },
        author: 'christian',
        AuthType: 'NONE',
      });
    });

    it('masks every value of an env or environment map, whatever its name', () => {
      const out = JSON.parse(
        maskJson({ env: { NODE_ENV: 'production', ANYTHING: 'x' }, deep: { environment: { PORT: 8080 } } })
      );
      expect(out).toEqual({
        env: { NODE_ENV: 'p…n (10 chars)', ANYTHING: '… (1 chars)' },
        deep: { environment: { PORT: '… (4 chars)' } },
      });
    });

    it('masks credential-named strings and leaves the rest alone', () => {
      const out = maskJson({
        secrets: '{"A":"canary-secret-value-000000000000"}',
        authorizationData: [{ authorizationToken: 'QVdTOmNhbmFyeS10b2tlbi12YWx1ZQ==', proxyEndpoint: 'https://ecr' }],
        routes: './routes.yaml',
        nested: { SessionToken: 'canary-session-token-value-0000', Expiration: new Date(0) },
      });
      expect(out).not.toContain('canary-secret-value');
      expect(out).not.toContain('bmFyeS10b2tlbi12YWx1');
      expect(out).not.toContain('canary-session-token');
      // Under `authorizationData`, so masked with the token beside it.
      expect(out).not.toContain('"proxyEndpoint":"https://ecr"');
      expect(out).toContain('"routes":"./routes.yaml"');
      expect(out).toContain('"Expiration":"1970-01-01T00:00:00.000Z"');
    });

    it('names a value that leads back to itself instead of walking it again', () => {
      const looped: Record<string, unknown> = { name: 'a' };
      looped.self = looped;
      const shared = { id: 1 };

      expect(JSON.parse(maskJson({ looped, list: [shared, shared] }))).toEqual({
        looped: { name: 'a', self: '[Circular]' },
        list: [{ id: 1 }, { id: 1 }],
      });
    });

    it('names anything but arrays and plain objects by its class instead of walking it', () => {
      class Stream {
        socket: { stream?: Stream } = {};
        constructor() {
          this.socket.stream = this;
        }
      }

      expect(JSON.parse(maskJson({ Body: new Stream(), ContentLength: 2, bare: Object.create(null) }))).toEqual({
        Body: '[Stream]',
        ContentLength: 2,
        bare: {},
      });
    });

    it('masks every string under a credential-named key, whatever its own name', () => {
      const token = 'eyJraWQiOiJjYW5hcnkifQ.canary-token-body.cccc.dddd.eeee';
      const out = maskJson({
        authToken: { 'X-aws-proxy-auth': token },
        Credentials: { AccessKeyId: 'ASIACANARYCANARY0000', Expiration: new Date(0), list: ['canary-in-a-list-0000'] },
        endpoint: 'vm.example',
      });

      expect(out).not.toContain('canary');
      expect(out).toContain('"X-aws-proxy-auth":"eyJr…eeee (');
      expect(out).toContain('"Expiration":"1970-01-01T00:00:00.000Z"');
      expect(out).toContain('"endpoint":"vm.example"');
    });

    it('handles undefined and primitives', () => {
      expect(maskJson(undefined)).toBeUndefined();
      expect(maskJson('plain')).toBe('"plain"');
    });
  });
});

describe('Logger', () => {
  const ENV = ['ROWDY_LOG_LEVEL', 'ROWDY_LOG_FORMAT', 'ROWDY_DEBUG', 'ROWDY_TRACE'] as const;
  const saved: Record<string, string | undefined> = {};
  let lines: Array<{ sink: string; text: string }>;
  let spies: jest.SpyInstance[];
  const text = (): string[] => lines.map((line) => line.text);

  beforeEach(() => {
    for (const key of ENV) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    new Logger().withLevel(undefined).withFormat(undefined).withSink(undefined);
    Logger.unbind('req', 'requestId', 'instance');
    lines = [];
    spies = (['debug', 'info', 'warn', 'error'] as const).map((sink) =>
      jest.spyOn(console, sink).mockImplementation((...args: unknown[]) => {
        lines.push({ sink, text: args.map(String).join(' ') });
      })
    );
  });

  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    new Logger().withLevel(undefined).withFormat(undefined).withSink(undefined);
    Logger.unbind('req', 'requestId', 'instance');
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  describe('sink', () => {
    it('splits by level by default', () => {
      const log = new Logger().withLevel('debug');

      log.debug('d');
      log.info('i');
      log.warn('w');
      log.error('e');

      expect(lines.map(({ sink }) => sink)).toEqual(['debug', 'info', 'warn', 'error']);
    });

    it('sends every level to stderr when asked', () => {
      const log = new Logger().withLevel('trace').withSink('stderr');

      log.trace('t');
      log.debug('d');
      log.info('i');
      log.warn('w');
      log.error('e');

      expect(lines.map(({ sink }) => sink)).toEqual(['error', 'error', 'error', 'error', 'error']);
    });

    it('sends relayed lines there too', () => {
      new Logger().withSink('stderr').relay('info', 'hello');

      expect(lines).toEqual([{ sink: 'error', text: 'INFO hello' }]);
    });

    it('sends JSON lines there too', () => {
      new Logger().withSink('stderr').withFormat('json').info('hello');

      expect(lines.map(({ sink }) => sink)).toEqual(['error']);
    });

    it('applies to every logger', () => {
      new Logger().withSink('stderr');

      new Logger('other').child('child').info('hello');

      expect(lines.map(({ sink }) => sink)).toEqual(['error']);
    });

    it('can go back', () => {
      new Logger().withSink('stderr').withSink(undefined).info('hello');

      expect(lines.map(({ sink }) => sink)).toEqual(['info']);
    });
  });

  describe('level', () => {
    it('defaults to info: debug and trace are silent', () => {
      const log = new Logger();
      log.error('e');
      log.warn('w');
      log.info('i');
      log.debug('d');
      log.trace('t');
      expect(text()).toEqual(['ERROR E', 'WARN W', 'INFO I']);
    });

    it('follows ROWDY_LOG_LEVEL, case-insensitively', () => {
      process.env.ROWDY_LOG_LEVEL = 'WARN';
      const log = new Logger();
      log.info('i');
      log.warn('w');
      expect(text()).toEqual(['WARN W']);
      expect(log.level).toBe('warn');
    });

    it('keeps ROWDY_DEBUG and ROWDY_TRACE as aliases', () => {
      process.env.ROWDY_DEBUG = 'true';
      expect(new Logger().level).toBe('debug');
      process.env.ROWDY_TRACE = 'true';
      expect(new Logger().level).toBe('trace');
    });

    it('lets an explicit ROWDY_LOG_LEVEL override stale legacy flags', () => {
      process.env.ROWDY_DEBUG = 'true';
      process.env.ROWDY_TRACE = 'true';
      process.env.ROWDY_LOG_LEVEL = 'info';
      const log = new Logger();
      log.debug('d');
      expect(text()).toEqual([]);
      expect(log.isDebugging).toBe(false);
    });

    it('ignores an unknown level instead of failing', () => {
      process.env.ROWDY_LOG_LEVEL = 'chatty';
      expect(new Logger().level).toBe('info');
    });

    it('is shared by every logger, children included', () => {
      const child = new Logger().child('vfs');
      new Logger().withLevel('debug');
      child.debug('d');
      expect(text()).toEqual(['DEBUG Vfs D']);
    });
  });

  describe('text format', () => {
    it('follows the platform lines: level, component, message, then Key: value pairs, no timestamp', () => {
      new Logger().child('vfs').info('flushed', { key: 'db/nuss.sqlite', size: 12288, ok: true });
      expect(text()).toEqual(['INFO Vfs Flushed Key: db/nuss.sqlite Size: 12288 Ok: true']);
    });

    it('title-cases plain-word messages and leaves identifiers and punctuation alone', () => {
      const log = new Logger();
      log.info('gRPC server starting', { port: 7939 });
      log.info('URI is healthy');
      log.info('mirror.gcr.io/library/alpine: Pulling from library/alpine');
      log.info('m', { responseBytes: 12, empty: '', duration: '4.20 ms' });
      expect(text()).toEqual([
        'INFO gRPC Server Starting Port: 7939',
        'INFO URI Is Healthy',
        'INFO mirror.gcr.io/library/alpine: Pulling from library/alpine',
        'INFO M ResponseBytes: 12 Empty: "" Duration: 4.20 ms',
      ]);
    });

    it('keeps one event per line', () => {
      new Logger().warn('first\nsecond', { error: new Error('boom') });
      expect(text()).toHaveLength(1);
      expect(text()[0]).not.toContain('\n');
      expect(text()[0]).toBe('WARN first \\n second Error: boom');
    });

    it('logs an error as name and message, with its stack only at debug and above', () => {
      const log = new Logger();
      log.warn('upstream error', { error: new Error('read ECONNRESET') });
      expect(text()).toEqual(['WARN Upstream Error Error: read ECONNRESET']);
      log.warn('upstream error', { error: new TypeError('bad input') });
      expect(text()[1]).toBe('WARN Upstream Error Error: TypeError: bad input');
      log.withLevel('debug');
      log.warn('upstream error', { error: new Error('read ECONNRESET') });
      expect(text()[2]).toContain('WARN Upstream Error Error: Error: read ECONNRESET \\n at ');
    });

    it('sends warn and error to stderr sinks and the rest to stdout sinks', () => {
      new Logger().withLevel('trace');
      const log = new Logger();
      log.error('e');
      log.warn('w');
      log.info('i');
      log.debug('d');
      log.trace('t');
      expect(lines.map((line) => line.sink)).toEqual(['error', 'warn', 'info', 'debug', 'debug']);
      expect(text()[4]).toBe('TRACE T');
    });
  });

  it('leads every line with the bound RequestId, like START / END / REPORT, until unbound', () => {
    const id = '4a43db8d-4950-44f7-b92a-eb1cef487d8b';
    const log = new Logger();
    Logger.bind({ requestId: id });
    log.info('Request', { method: 'POST', path: '/api/db' });
    log.child('vfs').debug('hidden at info');
    log.child('http').warn('upstream error', { status: 502 });
    Logger.unbind('requestId');
    log.info('Rowdy Started', { version: '0.1.0' });
    expect(text()).toEqual([
      `INFO RequestId: ${id} Request Method: POST Path: /api/db`,
      `WARN RequestId: ${id} Http Upstream Error Status: 502`,
      'INFO Rowdy Started Version: 0.1.0',
    ]);
  });

  it('appends other bound context as ordinary fields', () => {
    Logger.bind({ instance: 'i-1' });
    new Logger().info('ready');
    Logger.unbind('instance');
    expect(text()).toEqual(['INFO Ready Instance: i-1']);
  });

  it('emits one JSON object per line when ROWDY_LOG_FORMAT=json', () => {
    process.env.ROWDY_LOG_FORMAT = 'json';
    Logger.bind({ requestId: '575b7bbe' });
    new Logger().child('vfs').warn('lock failed', { path: '/s3/db', errno: 11 });
    expect(JSON.parse(text()[0]!)).toEqual({
      level: 'warn',
      component: 'vfs',
      msg: 'lock failed',
      path: '/s3/db',
      errno: 11,
      requestId: '575b7bbe',
    });
  });

  describe('relay', () => {
    it("passes a line of the command's output through as written, in the same shape", () => {
      const id = '4a43db8d-4950-44f7-b92a-eb1cef487d8b';
      const log = new Logger();
      log.child('stdout').relay('info', '▲ Next.js 16.2.4');
      Logger.bind({ requestId: id });
      log.child('stdout').relay('info', 'sqlite ready at /s3/db/nuss.sqlite  ');
      log.child('stderr').relay('error', '(node:13) ExperimentalWarning: SQLite is an experimental feature');
      expect(lines).toEqual([
        { sink: 'info', text: 'INFO Stdout ▲ Next.js 16.2.4' },
        { sink: 'info', text: `INFO RequestId: ${id} Stdout sqlite ready at /s3/db/nuss.sqlite` },
        {
          sink: 'error',
          text: `INFO RequestId: ${id} Stderr (node:13) ExperimentalWarning: SQLite is an experimental feature`,
        },
      ]);
    });

    it('is not filtered by level, drops blank lines and leaves JSON lines untouched', () => {
      const log = new Logger().withLevel('error').child('stdout');
      log.relay('info', 'still here');
      log.relay('info', '   ');
      log.relay('info', '{"level":"info","msg":"from the app"}');
      expect(text()).toEqual(['INFO Stdout still here', '{"level":"info","msg":"from the app"}']);
    });

    it('wraps the line as an object in the json format', () => {
      process.env.ROWDY_LOG_FORMAT = 'json';
      new Logger().child('stderr').relay('error', 'boom');
      expect(JSON.parse(text()[0]!)).toEqual({ level: 'info', component: 'stderr', msg: 'boom' });
    });
  });

  it('returns the same child for the same component', () => {
    const log = new Logger();
    expect(log.child('vfs')).toBe(log.child('vfs'));
    expect(log.child('vfs').component).toBe('vfs');
  });

  describe('@Trace', () => {
    // Its trace lines, without the span and metric wiretaps.
    const only = (lines: string[]): string[] =>
      lines.filter((line) => !/\b(Span Started|Span Ended|Metric Recorded)\b/.test(line));
    class Arg implements ILoggable {
      constructor(private readonly n: number) {}
      repr(): string {
        return `Arg(${this.n})`;
      }
    }
    class Thing {
      @Trace
      into(arg: Arg): Observable<string> {
        return of(`got ${arg.repr()}`);
      }

      @Trace
      fail(): Observable<string> {
        return throwError(() => new Error('boom'));
      }

      @Trace
      slow(): Observable<string> {
        return NEVER;
      }

      @Trace
      fast(): Observable<string> {
        return timer(1).pipe(map(() => 'fast'));
      }

      @Trace
      unloggable(): Observable<string> {
        return of({} as unknown as string);
      }
    }
    const duration = expect.stringMatching(/^\d+\.\d\d ms$/);

    it('is silent below trace', () => {
      new Logger().withLevel('debug');
      expect(new Thing().into(new Arg(1)).subscribe()).toBeDefined();
      expect(only(text())).toEqual([]);
    });

    it('logs the call, each emission and the completion, with the component and the duration', (done) => {
      new Logger().withLevel('trace');
      new Thing().into(new Arg(1)).subscribe({
        complete: () => {
          expect(only(text())).toEqual([
            'TRACE @scaffoldly/rowdy-cdk Thing.into Called Args: [Arg(1)]',
            expect.stringMatching(
              /^TRACE @scaffoldly\/rowdy-cdk Thing.into Emitted Duration: \d+\.\d\d ms Value: got Arg\(1\)$/
            ),
            expect.stringMatching(
              /^TRACE @scaffoldly\/rowdy-cdk Thing.into Completed Duration: \d+\.\d\d ms Emissions: 1$/
            ),
          ]);
          done();
        },
      });
    });

    it('logs a failure with the error', (done) => {
      new Logger().withLevel('trace');
      new Thing().fail().subscribe({
        error: () => {
          expect(only(text())[0]).toBe('TRACE @scaffoldly/rowdy-cdk Thing.fail Called');
          expect(only(text())[1]).toMatch(
            /^TRACE @scaffoldly\/rowdy-cdk Thing.fail Failed Duration: \d+\.\d\d ms Emissions: 0 Error: Error: boom/
          );
          expect(only(text())).toHaveLength(2);
          done();
        },
      });
    });

    it('logs the loser of a race as unsubscribed', (done) => {
      new Logger().withLevel('trace');
      const thing = new Thing();
      race([thing.slow(), thing.fast()]).subscribe({
        complete: () => {
          expect(only(text())).toEqual([
            'TRACE @scaffoldly/rowdy-cdk Thing.slow Called',
            'TRACE @scaffoldly/rowdy-cdk Thing.fast Called',
            expect.stringMatching(/^TRACE @scaffoldly\/rowdy-cdk Thing.fast Emitted Duration: .* Value: fast$/),
            expect.stringMatching(/^TRACE @scaffoldly\/rowdy-cdk Thing.slow Unsubscribed Duration: .* Emissions: 0$/),
            expect.stringMatching(/^TRACE @scaffoldly\/rowdy-cdk Thing.fast Completed Duration: .* Emissions: 1$/),
          ]);
          done();
        },
      });
    });

    it('is JSON like any other line', (done) => {
      new Logger().withLevel('trace').withFormat('json');
      new Thing().into(new Arg(2)).subscribe({
        complete: () => {
          expect(JSON.parse(only(text())[1]!)).toEqual({
            level: 'trace',
            component: '@scaffoldly/rowdy-cdk',
            msg: 'Thing.into Emitted',
            duration,
            value: 'got Arg(2)',
          });
          done();
        },
      });
    });

    describe('spans', () => {
      const exporter = new InMemorySpanExporter();
      const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

      class Bar {
        constructor(readonly secret: string) {}
      }

      const RUN = Symbol('run');

      class Pending implements PromiseLike<string> {
        constructor(private readonly settled: Promise<string>) {}
        extra(): string {
          return 'extra';
        }
        then<A = string, B = never>(
          ok?: ((value: string) => A | PromiseLike<A>) | null,
          err?: ((reason: unknown) => B | PromiseLike<B>) | null
        ): Promise<A | B> {
          return this.settled.then(ok, err);
        }
      }

      class Traced {
        @Trace
        pending(fail: boolean): Pending {
          return new Pending(fail ? Promise.reject(new Error('pending failed')) : Promise.resolve('done'));
        }

        @Trace
        [RUN](): number {
          return 1;
        }

        @Trace
        static async create(): Promise<Traced> {
          await Promise.resolve();
          return new Traced();
        }

        @Trace
        async doWork(bar: Bar): Promise<Bar> {
          trace.getTracer('test').startSpan('before await').end();
          await new Promise((resolve) => setTimeout(resolve, 1));
          trace.getTracer('test').startSpan('after await').end();
          return bar;
        }

        @Trace
        async reject(): Promise<never> {
          throw new RangeError('nope');
        }

        @Trace
        doSyncWork(n: number): number {
          trace.getTracer('test').startSpan('sync child').end();
          return n * 2;
        }

        @Trace
        throwSync(): number {
          throw new Error('sync boom');
        }

        attempts = 0;

        @Trace
        flaky(): Observable<string> {
          return defer(() => {
            this.attempts += 1;
            return this.attempts < 3 ? throwError(() => new Error(`attempt ${this.attempts}`)) : of('ok');
          });
        }

        @Trace
        child(): Observable<string> {
          return defer(() => {
            trace.getTracer('test').startSpan('child').end();
            return of('child');
          });
        }

        @Trace
        twice(): Observable<number> {
          return of(1, 2);
        }
      }

      const finished = (): Array<{
        name: string;
        kind: SpanKind;
        status: SpanStatusCode;
        attributes: Record<string, unknown>;
        events: string[];
        parent?: string;
        id: string;
        ms: number;
      }> =>
        exporter.getFinishedSpans().map((s) => ({
          name: s.name,
          kind: s.kind,
          status: s.status.code,
          attributes: { ...s.attributes },
          events: s.events.map((e) => e.name),
          parent: s.parentSpanContext?.spanId,
          id: s.spanContext().spanId,
          ms: s.duration[0] * 1e3 + s.duration[1] / 1e6,
        }));

      beforeAll(() => {
        context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
        // The test's own spans come from the global provider; @Trace's, from CdkInstrumentation's.
        trace.setGlobalTracerProvider(provider);
        CdkInstrumentation.create({ tracerProvider: provider });
      });

      afterAll(async () => {
        await provider.shutdown();
        trace.disable();
        context.disable();
      });

      beforeEach(() => {
        exporter.reset();
        new Logger().withLevel('debug');
        // Options are merged into the one CdkInstrumentation: each test starts from the test provider only.
        const cdk = CdkInstrumentation as unknown as { instance?: CdkInstrumentation };
        cdk.instance?.disable();
        cdk.instance = undefined;
        CdkInstrumentation.create({ tracerProvider: provider });
      });

      it('makes one span per subscription, named for the method, below trace too', (done) => {
        new Thing().into(new Arg(1)).subscribe({
          complete: () => {
            expect(finished()).toEqual([
              expect.objectContaining({
                name: 'Thing.into',
                kind: SpanKind.INTERNAL,
                status: SpanStatusCode.UNSET,
                attributes: {
                  'code.function.name': 'Thing.into',
                  'cdk.trace.outcome': 'complete',
                  'cdk.observable.emissions': 1,
                },
                events: [],
              }),
            ]);
            done();
          },
        });
      });

      it('counts every emission', (done) => {
        new Traced().twice().subscribe({
          complete: () => {
            expect(finished()[0]!.attributes['cdk.observable.emissions']).toBe(2);
            done();
          },
        });
      });

      it('records the error and sets the status on failure', (done) => {
        new Thing().fail().subscribe({
          error: () => {
            expect(finished()).toEqual([
              expect.objectContaining({
                name: 'Thing.fail',
                status: SpanStatusCode.ERROR,
                attributes: {
                  'code.function.name': 'Thing.fail',
                  'cdk.trace.outcome': 'error',
                  'cdk.observable.emissions': 0,
                  'error.type': 'Error',
                },
                events: ['exception'],
              }),
            ]);
            done();
          },
        });
      });

      it('logs an emission that is a plain object as masked JSON', (done) => {
        new Logger().withLevel('trace');
        new Thing().unloggable().subscribe({
          complete: () => {
            expect(only(text())[1]).toMatch(
              /^TRACE @scaffoldly\/rowdy-cdk Thing.unloggable Emitted Duration: \d+\.\d\d ms Value: \{\}$/
            );
            expect(finished()[0]!.attributes['cdk.trace.outcome']).toBe('complete');
            done();
          },
        });
      });

      it('ends the loser of a race as unsubscribed, without an error', (done) => {
        const thing = new Thing();
        race([thing.slow(), thing.fast()]).subscribe({
          complete: () => {
            const slow = finished().find((s) => s.name === 'Thing.slow');
            expect(slow).toEqual(
              expect.objectContaining({
                status: SpanStatusCode.UNSET,
                attributes: expect.objectContaining({ 'cdk.trace.outcome': 'unsubscribe' }),
              })
            );
            done();
          },
        });
      });

      it('parents spans made while subscribing on the method span', (done) => {
        new Traced().child().subscribe({
          complete: () => {
            const spans = finished();
            const method = spans.find((s) => s.name === 'Traced.child')!;
            expect(spans.find((s) => s.name === 'child')!.parent).toBe(method.id);
            done();
          },
        });
      });

      it('parents the method span on the span active at subscribe', (done) => {
        const outer = trace.getTracer('test').startSpan('outer');
        context.with(trace.setSpan(context.active(), outer), () =>
          new Thing().into(new Arg(1)).subscribe({
            complete: () => {
              outer.end();
              expect(finished().find((s) => s.name === 'Thing.into')!.parent).toBe(outer.spanContext().spanId);
              done();
            },
          })
        );
      });

      it('ends an async method span when its Promise resolves, parenting spans on both sides of an await', async () => {
        const bar = new Bar('hunter2');
        await expect(new Traced().doWork(bar)).resolves.toBe(bar);
        const spans = finished();
        const method = spans.find((s) => s.name === 'Traced.doWork')!;
        expect(method).toEqual(
          expect.objectContaining({
            status: SpanStatusCode.UNSET,
            attributes: { 'code.function.name': 'Traced.doWork', 'cdk.trace.outcome': 'complete' },
          })
        );
        expect(spans.find((s) => s.name === 'before await')!.parent).toBe(method.id);
        expect(spans.find((s) => s.name === 'after await')!.parent).toBe(method.id);
      });

      it('records a rejected Promise on the span and still rejects', async () => {
        await expect(new Traced().reject()).rejects.toThrow('nope');
        expect(finished()).toEqual([
          expect.objectContaining({
            name: 'Traced.reject',
            status: SpanStatusCode.ERROR,
            attributes: expect.objectContaining({ 'cdk.trace.outcome': 'error', 'error.type': 'RangeError' }),
            events: ['exception'],
          }),
        ]);
      });

      it('names a static method for its class, with the bare decorator', async () => {
        await expect(Traced.create()).resolves.toBeInstanceOf(Traced);
        expect(finished().map((s) => s.name)).toEqual(['Traced.create']);
      });

      it('ends a sync method span with the call, parenting spans made in it', () => {
        expect(new Traced().doSyncWork(2)).toBe(4);
        const spans = finished();
        const method = spans.find((s) => s.name === 'Traced.doSyncWork')!;
        expect(method.attributes['cdk.trace.outcome']).toBe('complete');
        expect(spans.find((s) => s.name === 'sync child')!.parent).toBe(method.id);
      });

      it('records a sync throw on the span and rethrows it', () => {
        expect(() => new Traced().throwSync()).toThrow('sync boom');
        expect(finished()).toEqual([
          expect.objectContaining({
            name: 'Traced.throwSync',
            status: SpanStatusCode.ERROR,
            attributes: expect.objectContaining({ 'cdk.trace.outcome': 'error', 'error.type': 'Error' }),
          }),
        ]);
      });

      it('returns a promise-like as it is, methods and all, and ends the span when it settles', async () => {
        const pending = new Traced().pending(false);
        expect(pending).toBeInstanceOf(Pending);
        expect(pending.extra()).toBe('extra');
        await expect(pending).resolves.toBe('done');
        await new Promise((resolve) => setImmediate(resolve));
        expect(finished()).toEqual([
          expect.objectContaining({
            name: 'Traced.pending',
            attributes: expect.objectContaining({ 'cdk.trace.outcome': 'complete' }),
          }),
        ]);
      });

      it('still rejects a promise-like that fails, without an unhandled rejection of its own', async () => {
        const unhandled: unknown[] = [];
        const listener = (reason: unknown): void => void unhandled.push(reason);
        process.on('unhandledRejection', listener);
        try {
          await expect(new Traced().pending(true)).rejects.toThrow('pending failed');
          await new Promise((resolve) => setImmediate(resolve));
          expect(finished()).toEqual([
            expect.objectContaining({
              name: 'Traced.pending',
              status: SpanStatusCode.ERROR,
              attributes: expect.objectContaining({ 'cdk.trace.outcome': 'error' }),
            }),
          ]);
          expect(unhandled).toEqual([]);
        } finally {
          process.off('unhandledRejection', listener);
        }
      });

      it('adds no unhandled rejection to a failed async call that is awaited', async () => {
        const unhandled: unknown[] = [];
        const listener = (reason: unknown): void => void unhandled.push(reason);
        process.on('unhandledRejection', listener);
        try {
          await expect(new Traced().reject()).rejects.toThrow('nope');
          await new Promise((resolve) => setTimeout(resolve, 10));
          expect(unhandled).toEqual([]);
        } finally {
          process.off('unhandledRejection', listener);
        }
      });

      it('names a symbol method by its description', () => {
        expect(new Traced()[RUN]()).toBe(1);
        expect(finished().map((s) => s.name)).toEqual(['Traced.[run]']);
      });

      describe('with options of each call', () => {
        interface Options extends CdkOptions {
          name?: string;
        }

        const recorded: string[] = [];
        const sink = { write: (line: string): number => recorded.push(line.trimEnd()) };
        // Records into one of our Loggers, so they read as its lines.
        const linesAt = (level: Level): LoggerProvider => ({ getLogger: () => new Logger(undefined, sink, level) });

        class Factory {
          constructor(readonly options?: Options) {}

          @Trace((lookup: Options) => lookup)
          static async get(lookup: Options): Promise<Factory> {
            return new Factory(lookup);
          }

          @Trace((options?: Options) => options)
          static create(options?: Options): Factory {
            return new Factory(options);
          }

          @Trace(function (this: Factory, _cmd: string) {
            return this.options;
          })
          async run(cmd: string): Promise<string> {
            return `ran ${cmd}`;
          }
        }

        beforeEach(() => {
          recorded.length = 0;
          // The process-wide log traces too, so a line written there would show.
          new Logger().withLevel('trace');
        });

        it('logs on the loggerProvider of a static call with a required argument, at its level', async () => {
          await Factory.get({ name: 'box', loggerProvider: linesAt('trace') });
          expect(only(recorded)).toEqual([
            'TRACE Factory.get Called Args: [{"name":"box","loggerProvider":{}}]',
            expect.stringMatching(/^TRACE Factory.get Completed Duration: \d+\.\d\d ms Value: Factory$/),
          ]);
          expect(only(text())).toEqual([]);
          expect(finished().map((s) => s.name)).toEqual(['Factory.get']);
        });

        it('logs on the loggerProvider of a static call with an optional argument', () => {
          Factory.create({ loggerProvider: linesAt('trace') });
          expect(only(recorded)).toEqual([
            'TRACE Factory.create Called Args: [{"loggerProvider":{}}]',
            expect.stringMatching(/^TRACE Factory.create Completed Duration: .* Value: Factory$/),
          ]);
          expect(only(text())).toEqual([]);
        });

        it('logs as Logger.defaults() would without a loggerProvider, or without options', () => {
          Factory.create();
          Factory.create({ name: 'box' });
          expect(only(recorded)).toEqual([]);
          expect(only(text())).toEqual([
            'TRACE @scaffoldly/rowdy-cdk Factory.create Called',
            expect.stringMatching(
              /^TRACE @scaffoldly\/rowdy-cdk Factory.create Completed Duration: .* Value: Factory$/
            ),
            'TRACE @scaffoldly/rowdy-cdk Factory.create Called Args: [{"name":"box"}]',
            expect.stringMatching(
              /^TRACE @scaffoldly\/rowdy-cdk Factory.create Completed Duration: .* Value: Factory$/
            ),
          ]);
          expect(finished().map((s) => s.name)).toEqual(['Factory.create', 'Factory.create']);
        });

        it('logs nothing below its own level', () => {
          Factory.create({ loggerProvider: linesAt('debug') });
          expect(only(recorded)).toEqual([]);
          expect(only(text())).toEqual([]);
          expect(finished()).toHaveLength(1);
        });

        it('records each run on the meterProvider in its options', async () => {
          const recorded: Array<[number, unknown]> = [];
          const histogram = {
            record: (value: number, attributes: unknown): number => recorded.push([value, attributes]),
          };
          const meter = { createHistogram: jest.fn(() => histogram) };
          const meterProvider = { getMeter: jest.fn(() => meter) } as unknown as MeterProvider;
          await Factory.get({ meterProvider });
          expect(meter.createHistogram).toHaveBeenCalledWith(
            'cdk.trace.duration',
            expect.objectContaining({ unit: 's' })
          );
          expect(recorded).toEqual([
            [expect.any(Number), { 'code.function.name': 'Factory.get', 'cdk.trace.outcome': 'complete' }],
          ]);
        });

        it("emits each trace line on the loggerProvider in its options, in its span, at the call's logLevel", async () => {
          const records: LogRecord[] = [];
          const otelLogger = {
            emit: (record: LogRecord): number => records.push(record),
            enabled: (): boolean => true,
          };
          const loggerProvider = { getLogger: jest.fn(() => otelLogger) } as unknown as LoggerProvider;
          new Logger().withLevel('info');
          await Factory.get({ loggerProvider, logLevel: 'trace' });
          const span = finished().find((s) => s.name === 'Factory.get')!;
          // Its trace lines; the span and metric wiretaps are checked on their own.
          records.splice(
            0,
            records.length,
            ...records.filter(
              (r) => r.severityNumber === SeverityNumber.TRACE && !/^(Span|Metric) /.test(String(r.body))
            )
          );
          expect(records.map((r) => [r.severityNumber, r.body])).toEqual([
            [SeverityNumber.TRACE, 'Factory.get Called'],
            [SeverityNumber.TRACE, 'Factory.get Completed'],
          ]);
          expect(records[0]!.attributes).toEqual({ args: '[{"loggerProvider":{},"logLevel":"trace"}]' });
          expect(records[1]!.attributes).toEqual({ duration: expect.stringMatching(/ ms$/), value: 'Factory' });
          expect(records.map((r) => trace.getSpan(r.context!)?.spanContext().spanId)).toEqual([span.id, span.id]);
          expect(only(text())).toEqual([]);
        });

        it('emits nothing on a loggerProvider whose logger is not enabled for it', async () => {
          const otelLogger = { emit: jest.fn(), enabled: (): boolean => false };
          const loggerProvider = { getLogger: () => otelLogger } as unknown as LoggerProvider;
          await Factory.get({ loggerProvider });
          expect(otelLogger.emit).not.toHaveBeenCalled();
        });

        it("logs where the process-wide log does at a call's logLevel, over the process-wide one", () => {
          new Logger().withLevel('info');
          Factory.create({ logLevel: 'trace' });
          expect(only(text())).toEqual([
            'TRACE @scaffoldly/rowdy-cdk Factory.create Called Args: [{"logLevel":"trace"}]',
            expect.stringMatching(
              /^TRACE @scaffoldly\/rowdy-cdk Factory.create Completed Duration: .* Value: Factory$/
            ),
          ]);
        });

        it("logs nothing when a call's logLevel is below trace, whatever the process-wide one", () => {
          Factory.create({ logLevel: 'debug' });
          expect(only(text())).toEqual([]);
          expect(finished()).toHaveLength(1);
        });

        it("emits records on a loggerProvider only when the call's logLevel, or else the process-wide one, is trace", () => {
          Factory.create({ loggerProvider: linesAt('trace'), logLevel: 'info' });
          expect(only(recorded)).toEqual([]);
          Factory.create({ loggerProvider: linesAt('trace'), logLevel: 'trace' });
          expect(only(recorded)).toHaveLength(2);
          expect(only(text())).toEqual([]);
        });

        it('logs through the process-wide log with Logger.defaults(), under its logger name', () => {
          Factory.create({ ...Logger.defaults() });
          expect(only(text())).toEqual([
            'TRACE @scaffoldly/rowdy-cdk Factory.create Called Args: [{"loggerProvider":{},"logLevel":"trace"}]',
            expect.stringMatching(
              /^TRACE @scaffoldly\/rowdy-cdk Factory.create Completed Duration: .* Value: Factory$/
            ),
          ]);
          new Logger().withLevel('info');
          Factory.create({ ...Logger.defaults() });
          expect(only(text())).toHaveLength(2);
        });

        it('shows an object argument as masked JSON, and an instance by its class only', () => {
          class Credentials {
            secretAccessKey = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
          }
          Factory.create({
            loggerProvider: linesAt('trace'),
            name: 'box',
            env: { API_KEY: 'sk-live-abcdef1234567890' },
            credentials: new Credentials(),
          } as Options);
          expect(only(recorded)[0]).toBe(
            'TRACE Factory.create Called Args: [{"loggerProvider":{},"name":"box","env":{"API_KEY":"sk-…890 (24 chars)"},"credentials":"[Credentials]"}]'
          );
        });

        it('caps an object argument at 1024 characters', () => {
          Factory.create({ loggerProvider: linesAt('trace'), name: 'x'.repeat(5000) } as Options);
          expect(only(recorded)[0]).toMatch(
            /^TRACE Factory.create Called Args: \[\{"loggerProvider":\{\},"name":"x+… \(\d+ chars\)\]$/
          );
          expect(only(recorded)[0]!.length).toBeLessThan(1200);
        });

        it('names its lines and span after the name and version CdkInstrumentation was given, not a call', () => {
          CdkInstrumentation.create({ name: '@scaffoldly/rowdy', version: '1.2.3' });
          Factory.create({ name: 'box' } as Options);
          expect(only(text())[0]).toBe('TRACE @scaffoldly/rowdy Factory.create Called Args: [{"name":"box"}]');
          const [span] = exporter.getFinishedSpans();
          expect([span!.instrumentationScope.name, span!.instrumentationScope.version]).toEqual([
            '@scaffoldly/rowdy',
            '1.2.3',
          ]);
        });

        describe('wiretaps', () => {
          const ID = '[0-9a-f]{32}';
          const SPAN = '[0-9a-f]{16}';

          // A meter provider of its own, recording each value of cdk.trace.duration.
          const durations = (): { meterProvider: MeterProvider; values: number[] } => {
            const values: number[] = [];
            const histogram = { record: (value: number): number => values.push(value) };
            const meterProvider = {
              getMeter: (): { createHistogram: () => typeof histogram } => ({ createHistogram: () => histogram }),
            } as unknown as MeterProvider;
            return { meterProvider, values };
          };

          it('logs no span that completes at info, and still records it and its duration', () => {
            const { meterProvider, values } = durations();
            Factory.create({ loggerProvider: linesAt('info'), meterProvider });
            expect(recorded).toEqual([]);
            expect(finished().map((s) => s.name)).toEqual(['Factory.create']);
            expect(values).toHaveLength(1);
          });

          it('logs each span as it starts and ends at debug, with its attributes', () => {
            const { meterProvider, values } = durations();
            Factory.create({ loggerProvider: linesAt('debug'), meterProvider });
            expect(recorded).toEqual([
              expect.stringMatching(
                new RegExp(
                  `^DEBUG Span Started Name: Factory.create TraceId: ${ID} SpanId: ${SPAN} Code.function.name: Factory.create$`
                )
              ),
              expect.stringMatching(
                new RegExp(
                  `^DEBUG Span Ended Name: Factory.create Duration: \\d+\\.\\d\\d ms Outcome: complete TraceId: ${ID} SpanId: ${SPAN}$`
                )
              ),
            ]);
            expect(finished().map((s) => s.name)).toEqual(['Factory.create']);
            expect(values).toHaveLength(1);
          });

          it('also logs its trace lines and every metric value at trace', () => {
            Factory.create({ loggerProvider: linesAt('trace') });
            expect(recorded.map((line) => line.split(' ').slice(0, 3).join(' '))).toEqual([
              'DEBUG Span Started',
              'TRACE Factory.create Called',
              'TRACE Factory.create Completed',
              'DEBUG Span Ended',
              'TRACE Metric Recorded',
            ]);
            expect(recorded[4]).toMatch(
              /^TRACE Metric Recorded Name: cdk.trace.duration Value: [\d.e-]+ s Code.function.name: Factory.create Cdk.trace.outcome: complete$/
            );
          });

          it('logs a span that ended in error at warn, with its error, and still records it and its duration', async () => {
            const { meterProvider, values } = durations();
            class Failing {
              @Trace((options: Options) => options)
              static async fail(_options: Options): Promise<never> {
                throw new RangeError('nope');
              }
            }
            await expect(Failing.fail({ loggerProvider: linesAt('info'), meterProvider })).rejects.toThrow('nope');
            expect(recorded).toEqual([
              expect.stringMatching(
                /^WARN Span Ended Name: Failing.fail .* Outcome: error .* Exception: RangeError: nope$/
              ),
            ]);
            expect(finished().map((s) => s.name)).toEqual(['Failing.fail']);
            expect(values).toHaveLength(1);
          });

          it('leaves the ids out when there is no tracer provider to record the span', () => {
            const cdk = CdkInstrumentation as unknown as { instance?: CdkInstrumentation };
            cdk.instance?.disable();
            cdk.instance = undefined;
            Factory.create({ loggerProvider: linesAt('debug') });
            expect(recorded.filter((line) => line.includes('Span Ended'))).toEqual([
              expect.stringMatching(/^DEBUG Span Ended Name: Factory.create Duration: \d+\.\d\d ms Outcome: complete$/),
            ]);
          });
        });

        it("writes its lines to stderr with loggerProvider: 'stderr', at its logLevel", () => {
          new Logger().withLevel('info');
          Factory.create({ loggerProvider: 'stderr', logLevel: 'trace' });
          const errors = lines.filter((line) => line.sink === 'error').map((line) => line.text);
          expect(only(errors)).toEqual([
            'TRACE @scaffoldly/rowdy-cdk Factory.create Called Args: [{"loggerProvider":"stderr","logLevel":"trace"}]',
            expect.stringMatching(
              /^TRACE @scaffoldly\/rowdy-cdk Factory.create Completed Duration: .* Value: Factory$/
            ),
          ]);
          expect(errors).toContainEqual(
            expect.stringMatching(/^DEBUG @scaffoldly\/rowdy-cdk Span Ended Name: Factory.create /)
          );
          expect(lines.filter((line) => line.sink !== 'error')).toEqual([]);
        });

        it('writes nothing to stderr below its logLevel', () => {
          Factory.create({ loggerProvider: 'stderr', logLevel: 'warn' });
          expect(lines).toEqual([]);
        });

        it('traces through a loggerProvider whose loggers have only emit', () => {
          const emit = jest.fn();
          const loggerProvider = { getLogger: () => ({ emit }) } as unknown as LoggerProvider;
          expect(() => Factory.create({ loggerProvider, logLevel: 'trace' })).not.toThrow();
          expect(emit.mock.calls.map(([record]) => record.body)).toEqual(
            expect.arrayContaining(['Factory.create Called', 'Factory.create Completed', 'Span Ended'])
          );
        });

        it("sends a call's span to the tracerProvider in its options, not the global one", () => {
          const own = new InMemorySpanExporter();
          const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: own })] });
          Factory.create({ tracerProvider });
          expect(own.getFinishedSpans().map((s) => s.name)).toEqual(['Factory.create']);
          expect(finished()).toEqual([]);
        });

        it('takes options from an instance call, with its this', async () => {
          const factory = Factory.create({ loggerProvider: linesAt('trace') });
          recorded.length = 0;
          await expect(factory.run('ls')).resolves.toBe('ran ls');
          expect(only(recorded)).toEqual([
            'TRACE Factory.run Called Args: [ls]',
            expect.stringMatching(/^TRACE Factory.run Completed Duration: .* Value: ran ls$/),
          ]);
          expect(only(text())).toEqual([]);
        });
      });

      describe('on a class', () => {
        const aws = (value: string): Observable<string> =>
          defer(() => {
            trace.getTracer('test').startSpan('aws').end();
            return of(value);
          });

        @Trace
        class Compute {
          static list(): Observable<string> {
            return aws('vm-1');
          }

          status(): Observable<string> {
            return aws('RUNNING');
          }

          async stop(): Promise<string> {
            return lastValueFrom(this.status());
          }

          @Trace
          async own(): Promise<number> {
            return 1;
          }

          meta(): string {
            return 'plain';
          }

          get state(): string {
            return 'got';
          }
        }

        // A private constructor, made only through its statics, as rowdy's SandboxImpl.
        @Trace
        class Made {
          private constructor(readonly options?: CdkOptions) {}

          @Trace((options?: CdkOptions) => options)
          static async create(options?: CdkOptions): Promise<Made> {
            return new Made(options);
          }

          async stop(): Promise<string> {
            return 'stopped';
          }
        }

        it('traces a class with a private constructor, leaving its statics their own @Trace', async () => {
          const made = await Made.create();
          await expect(made.stop()).resolves.toBe('stopped');
          expect(finished().map((s) => s.name)).toEqual(['Made.create', 'Made.stop']);
        });

        it('traces an async method from its call, and an Observable a method returns as subscribed, nested', async () => {
          await expect(new Compute().stop()).resolves.toBe('RUNNING');
          const spans = finished();
          const stop = spans.find((s) => s.name === 'Compute.stop')!;
          const status = spans.find((s) => s.name === 'Compute.status')!;
          expect(stop.parent).toBeUndefined();
          expect(status.parent).toBe(stop.id);
          expect(spans.find((s) => s.name === 'aws')!.parent).toBe(status.id);
          expect(status.attributes).toEqual(
            expect.objectContaining({ 'cdk.trace.outcome': 'complete', 'cdk.observable.emissions': 1 })
          );
        });

        it('traces a static method', async () => {
          await expect(lastValueFrom(Compute.list())).resolves.toBe('vm-1');
          expect(finished().map((s) => s.name)).toEqual(['aws', 'Compute.list']);
        });

        it('makes a span for each subscription', async () => {
          const status = new Compute().status();
          await lastValueFrom(status);
          await lastValueFrom(status);
          expect(finished().filter((s) => s.name === 'Compute.status')).toHaveLength(2);
        });

        it('leaves methods that return a plain value, and getters, as they are', () => {
          const compute = new Compute();
          expect(compute.meta()).toBe('plain');
          expect(compute.state).toBe('got');
          expect(finished()).toEqual([]);
        });

        it('leaves a method with a @Trace of its own to it', async () => {
          await expect(new Compute().own()).resolves.toBe(1);
          expect(finished().map((s) => s.name)).toEqual(['Compute.own']);
        });
      });

      describe('with @Redact', () => {
        const records: string[] = [];
        const capture: LoggerProvider = {
          getLogger: () => ({ emit: (record): number => records.push(JSON.stringify(record)), enabled: () => true }),
        };
        // Everything @Trace wrote or recorded, as text.
        const everything = (): string =>
          [...records, ...exporter.getFinishedSpans().map((s) => JSON.stringify([s.attributes, s.events]))].join('\n');
        const SECRET = { url: 'https://x', headers: { 'X-aws-proxy-auth': 'secret', 'X-aws-proxy-port': '8080' } };
        type Url = typeof SECRET;

        @Trace
        class Sandbox {
          @Redact((url: Url) => ({ ...url, headers: '[redacted]' }))
          async url(): Promise<Url> {
            return SECRET;
          }

          @Redact((url: Url) => ({ ...url, headers: '[redacted]' }))
          urls(): Observable<Url> {
            return of(SECRET, SECRET);
          }

          @Redact({ args: (cmd: string) => [cmd, '[env]'], result: () => '[output]' })
          async runCommand(cmd: string, env: Record<string, string>): Promise<string> {
            return `${cmd} with ${env.TOKEN}`;
          }

          @Redact(() => {
            throw new Error('bad redactor');
          })
          async broken(): Promise<Url> {
            return SECRET;
          }

          @Redact((url: Url) => ({ ...url, headers: '[redacted]' }))
          @Trace
          async before(): Promise<Url> {
            return SECRET;
          }

          @Trace
          @Redact((url: Url) => ({ ...url, headers: '[redacted]' }))
          async after(): Promise<Url> {
            return SECRET;
          }
        }

        beforeEach(() => {
          records.length = 0;
          new Logger().withLevel('trace');
          CdkInstrumentation.create({ loggerProvider: capture });
        });

        it('logs what its redactor returns as the value, and the caller gets the real one', async () => {
          await expect(new Sandbox().url()).resolves.toBe(SECRET);
          expect(everything()).toContain('[redacted]');
          expect(everything()).toContain('https://x');
          expect(everything()).not.toContain('secret');
        });

        it("redacts each emission of an Observable method's", async () => {
          await expect(lastValueFrom(new Sandbox().urls().pipe(toArray()))).resolves.toEqual([SECRET, SECRET]);
          expect(records.filter((r) => r.includes('Sandbox.urls Emitted'))).toHaveLength(2);
          expect(everything()).not.toContain('secret');
        });

        it('redacts arguments with args', async () => {
          await expect(new Sandbox().runCommand('ls', { TOKEN: 'secret' })).resolves.toBe('ls with secret');
          expect(everything()).toContain('[env]');
          expect(everything()).toContain('[output]');
          expect(everything()).not.toContain('secret');
        });

        it('logs [redaction failed] when its redactor throws, never the value', async () => {
          await expect(new Sandbox().broken()).resolves.toBe(SECRET);
          expect(everything()).toContain('[redaction failed]');
          expect(everything()).not.toContain('secret');
        });

        it("works with a method's own @Trace, in either order, once", async () => {
          await new Sandbox().before();
          await new Sandbox().after();
          expect(finished().map((s) => s.name)).toEqual(['Sandbox.before', 'Sandbox.after']);
          expect(records.filter((r) => r.includes('[redacted]'))).toHaveLength(2);
          expect(everything()).not.toContain('secret');
        });
      });

      describe('with @Attributes({ self })', () => {
        // A span with attributes not yet complete ends once the current microtasks drain.
        const drained = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
        const span = (name: string): Record<string, unknown> => finished().find((s) => s.name === name)!.attributes;
        let subscriptions = 0;
        let hooks = 0;
        let colds = 0;

        @Trace
        class Box {
          readonly status$ = new BehaviorSubject('PENDING');
          readonly ready = Promise.resolve('ready');

          constructor(readonly name: string) {}

          // Settles a few microtasks after a call that reads it ends.
          get readySoon(): Promise<string> {
            return this.ready.then((r) => r).then((r) => r);
          }

          @Attributes({
            self: function (this: typeof Box) {
              return { 'box.class': this.name };
            },
          })
          static async create(name: string): Promise<Box> {
            return new Box(name);
          }

          @Attributes({
            self: (self: Box) => ({
              'box.name': self.name,
              'box.ready': self.readySoon,
              'box.status': self.status$,
            }),
          })
          async start(): Promise<void> {
            this.status$.next('RUNNING');
          }

          @Attributes({
            self: (self: Box) => {
              hooks += 1;
              return { 'box.name': self.name };
            },
          })
          statuses(): Observable<string> {
            return defer(() => {
              subscriptions += 1;
              return of('PENDING', 'RUNNING');
            });
          }

          @Trace
          @Attributes({ self: (self: Box) => ({ 'box.name': self.name }) })
          size(): number {
            return 3;
          }

          @Attributes({ self: (self: Box) => ({ 'box.name': self.name }) })
          @Trace
          size2(): number {
            return 4;
          }

          @Attributes({ self: () => ({ 'box.late': new Promise((resolve) => setTimeout(() => resolve('late'), 20)) }) })
          async late(): Promise<number> {
            return 1;
          }

          @Attributes({
            self: () => {
              throw new Error('bad hook');
            },
          })
          async throwing(): Promise<number> {
            return 2;
          }

          @Attributes({
            self: () => ({
              'box.error': new Error('not a value') as never,
              'box.missing': undefined,
              'box.ok': true,
            }),
          })
          async odd(): Promise<number> {
            return 3;
          }

          @Attributes({
            self: (self: Box) => ({
              'box.cold': defer(() => {
                colds += 1;
                return of('cold');
              }),
              'box.piped': self.status$.pipe(map((status) => status)),
              'box.view': self.status$.asObservable(),
              'box.subject': self.status$,
            }),
          })
          async observed(): Promise<void> {
            return undefined;
          }

          @Redact(() => '[redacted]')
          @Attributes({ self: (self: Box) => ({ 'box.name': self.name }) })
          async secret(): Promise<string> {
            return 'secret';
          }
        }

        beforeEach(() => {
          subscriptions = 0;
          hooks = 0;
          colds = 0;
        });

        it('follows only a Subject or its asObservable(), never subscribing to any other Observable', async () => {
          await new Box('b10').observed();
          await drained();
          const attributes = span('Box.observed');
          expect(colds).toBe(0);
          expect(attributes['box.subject']).toBe('PENDING');
          expect(attributes['box.view']).toBe('PENDING');
          expect(Object.keys(attributes)).not.toContain('box.cold');
          expect(Object.keys(attributes)).not.toContain('box.piped');
        });

        it("sets a primitive, a Promise's value and an Observable's last emission from the instance", async () => {
          await new Box('b1').start();
          await drained();
          expect(span('Box.start')).toEqual(
            expect.objectContaining({ 'box.name': 'b1', 'box.ready': 'ready', 'box.status': 'RUNNING' })
          );
        });

        it('gives a static method its class as this', async () => {
          await expect(Box.create('b2')).resolves.toHaveProperty('name', 'b2');
          expect(span('Box.create')['box.class']).toBe('Box');
        });

        it('calls the hook for each subscription of an Observable method, subscribing to it only once each', async () => {
          const statuses = new Box('b3').statuses();
          await expect(lastValueFrom(statuses.pipe(toArray()))).resolves.toEqual(['PENDING', 'RUNNING']);
          await lastValueFrom(statuses);
          expect(subscriptions).toBe(2);
          expect(hooks).toBe(2);
          expect(
            finished()
              .filter((s) => s.name === 'Box.statuses')
              .map((s) => s.attributes['box.name'])
          ).toEqual(['b3', 'b3']);
        });

        it('works with a method-level @Trace in either order', () => {
          expect(new Box('b4').size()).toBe(3);
          expect(new Box('b5').size2()).toBe(4);
          expect(span('Box.size')['box.name']).toBe('b4');
          expect(span('Box.size2')['box.name']).toBe('b5');
        });

        it('drops a value that arrives after its span ended', async () => {
          await new Box('b6').late();
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(Object.keys(span('Box.late'))).not.toContain('box.late');
        });

        it('sets nothing for a hook that throws, and the call goes on', async () => {
          await expect(new Box('b7').throwing()).resolves.toBe(2);
          expect(Object.keys(span('Box.throwing')).filter((k) => k.startsWith('box.'))).toEqual([]);
        });

        it('sets nothing for an Error or undefined value', async () => {
          await new Box('b8').odd();
          const attributes = span('Box.odd');
          expect(attributes['box.ok']).toBe(true);
          expect(Object.keys(attributes)).not.toContain('box.error');
          expect(Object.keys(attributes)).not.toContain('box.missing');
        });

        it('works next to @Redact', async () => {
          await expect(new Box('b9').secret()).resolves.toBe('secret');
          expect(span('Box.secret')['box.name']).toBe('b9');
        });
      });

      describe('with @Attributes({ args, result }) and self', () => {
        const span = (name: string): Record<string, unknown> => finished().find((s) => s.name === name)!.attributes;
        let subscriptions = 0;

        // As rowdy's SandboxPromiseImpl: a thenable that is not a Promise.
        class Pending<T> implements PromiseLike<T> {
          constructor(private readonly promise: Promise<T>) {}

          then<A = T, B = never>(
            onfulfilled?: ((value: T) => A | PromiseLike<A>) | null,
            onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null
          ): PromiseLike<A | B> {
            return this.promise.then(onfulfilled, onrejected);
          }
        }

        @Trace
        class Sandbox {
          constructor(
            readonly name: string,
            readonly status = 'RUNNING'
          ) {}

          @Attributes({
            args: (name: string) => ({ 'sandbox.name': name }),
            result: (sandbox: Sandbox) => ({ 'sandbox.status': sandbox.status }),
          })
          static async get(name: string): Promise<Sandbox> {
            return new Sandbox(name, 'SUSPENDED');
          }

          @Trace
          @Attributes({
            result: (sandbox: Sandbox) => ({ 'sandbox.name': sandbox.name, 'sandbox.status': sandbox.status }),
          })
          static create(name: string): Pending<Sandbox> {
            return new Pending(Promise.resolve(new Sandbox(name)));
          }

          @Attributes({ result: ({ status }: { status: string }) => ({ 'sandbox.status': status }) })
          async stop(): Promise<{ status: string }> {
            return { status: 'STOPPED' };
          }

          @Attributes({ result: (status: string) => ({ 'sandbox.status': status }) })
          statuses(): Observable<string> {
            return defer(() => {
              subscriptions += 1;
              return of('PENDING', 'RUNNING');
            });
          }

          @Attributes({
            args: (): Record<string, string> => {
              throw new Error('bad args');
            },
            result: (): Record<string, string> => {
              throw new Error('bad result');
            },
          })
          async broken(n: number): Promise<number> {
            return n;
          }

          @Attributes({ result: (n: number) => ({ 'sandbox.n': n }) })
          @Trace
          one(): number {
            return 1;
          }

          @Trace
          @Attributes({ result: (n: number) => ({ 'sandbox.n': n }) })
          two(): number {
            return 2;
          }

          @Attributes({
            self: (self: Sandbox) => ({ 'sandbox.self': self.name }),
            args: (n: number) => ({ 'sandbox.arg': n }),
            result: (n: number) => ({ 'sandbox.n': n }),
          })
          async all(n: number): Promise<number> {
            return n + 1;
          }

          // As a command's stdout(): a Promise of buffered output, settling just after the call.
          @Attributes({
            result: (out: string) => ({
              'sandbox.size': Promise.resolve(out).then((o) => o.length),
              'sandbox.rejected': Promise.reject(new Error('gone')),
              'sandbox.late': new Promise<string>((resolve) => setTimeout(() => resolve('late'), 20)),
            }),
          })
          async output(): Promise<string> {
            return 'hello';
          }
        }

        const drained = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

        beforeEach(() => {
          subscriptions = 0;
        });

        it("sets a static call's args at once, and its result's when its Promise resolves", async () => {
          await expect(Sandbox.get('s1')).resolves.toHaveProperty('status', 'SUSPENDED');
          expect(span('Sandbox.get')).toEqual(
            expect.objectContaining({ 'sandbox.name': 's1', 'sandbox.status': 'SUSPENDED' })
          );
        });

        it('sets a result from a thenable that is not a Promise', async () => {
          await expect(Sandbox.create('s2')).resolves.toHaveProperty('name', 's2');
          expect(span('Sandbox.create')).toEqual(
            expect.objectContaining({ 'sandbox.name': 's2', 'sandbox.status': 'RUNNING' })
          );
        });

        it("sets an instance method's result from what it resolves to", async () => {
          await new Sandbox('s3').stop();
          expect(span('Sandbox.stop')['sandbox.status']).toBe('STOPPED');
        });

        it("sets an Observable's result on each emission of its one subscription, the last winning", async () => {
          await expect(lastValueFrom(new Sandbox('s4').statuses().pipe(toArray()))).resolves.toEqual([
            'PENDING',
            'RUNNING',
          ]);
          expect(subscriptions).toBe(1);
          expect(span('Sandbox.statuses')['sandbox.status']).toBe('RUNNING');
        });

        it('sets nothing for args or result functions that throw, and the call goes on', async () => {
          await expect(new Sandbox('s5').broken(7)).resolves.toBe(7);
          expect(Object.keys(span('Sandbox.broken')).filter((k) => k.startsWith('sandbox.'))).toEqual([]);
        });

        it('works with a method-level @Trace in either order', () => {
          expect(new Sandbox('s6').one()).toBe(1);
          expect(new Sandbox('s6').two()).toBe(2);
          expect(span('Sandbox.one')['sandbox.n']).toBe(1);
          expect(span('Sandbox.two')['sandbox.n']).toBe(2);
        });

        it("sets a result's Promise as it resolves, and nothing for a rejection or a late one", async () => {
          await expect(new Sandbox('s8').output()).resolves.toBe('hello');
          await drained();
          const attributes = span('Sandbox.output');
          expect(attributes['sandbox.size']).toBe(5);
          await new Promise((resolve) => setTimeout(resolve, 40));
          const keys = Object.keys(span('Sandbox.output'));
          expect(keys).not.toContain('sandbox.rejected');
          expect(keys).not.toContain('sandbox.late');
        });

        it('sets self, args and result together, on the one span', async () => {
          await expect(new Sandbox('s7').all(4)).resolves.toBe(5);
          expect(finished().filter((s) => s.name === 'Sandbox.all')).toHaveLength(1);
          expect(span('Sandbox.all')).toEqual(
            expect.objectContaining({ 'sandbox.self': 's7', 'sandbox.arg': 4, 'sandbox.n': 5 })
          );
        });

        it('takes one @Attributes per method, a second throwing as the class is made', () => {
          const twice = (): unknown =>
            class Twice {
              @Attributes({ result: (n: number) => ({ a: n }) })
              @Attributes({ result: (n: number) => ({ b: n }) })
              one(): number {
                return 1;
              }
            };
          const acrossTrace = (): unknown =>
            class Across {
              @Attributes({ result: (n: number) => ({ a: n }) })
              @Trace
              @Attributes({ result: (n: number) => ({ b: n }) })
              one(): number {
                return 1;
              }
            };
          expect(twice).toThrow('@Attributes is once per method: one');
          expect(acrossTrace).toThrow('@Attributes is once per method: one');
        });
      });

      describe('@Attributes values, the same through args, result and the instance form', () => {
        const drained = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
        let colds = 0;
        const kinds = (): Record<string, AttributeInput> => {
          const subject = new BehaviorSubject('subject');
          return {
            'v.plain': 'plain',
            'v.promise': Promise.resolve('promise'),
            'v.subject': subject,
            'v.view': subject.asObservable(),
            'v.cold': defer(() => {
              colds += 1;
              return of('cold');
            }),
            'v.piped': subject.pipe(map((value) => `${value}!`)),
          };
        };

        @Trace
        class Matrix {
          @Attributes({ args: () => kinds() })
          async viaArgs(): Promise<void> {
            return undefined;
          }

          @Attributes({ result: () => kinds() })
          async viaResult(): Promise<void> {
            return undefined;
          }

          @Attributes({ self: () => kinds() })
          async viaSelf(): Promise<void> {
            return undefined;
          }
        }

        beforeEach(() => {
          colds = 0;
        });

        it.each(['viaArgs', 'viaResult', 'viaSelf'] as const)(
          'with %s, sets a primitive, a Promise, a Subject and its asObservable(), and no other Observable',
          async (method) => {
            await new Matrix()[method]();
            await drained();
            const attributes = finished().find((s) => s.name === `Matrix.${method}`)!.attributes;
            expect(attributes).toEqual(
              expect.objectContaining({
                'v.plain': 'plain',
                'v.promise': 'promise',
                'v.subject': 'subject',
                'v.view': 'subject',
              })
            );
            expect(colds).toBe(0);
            expect(Object.keys(attributes)).not.toContain('v.cold');
            expect(Object.keys(attributes)).not.toContain('v.piped');
          }
        );
      });

      describe('on generic methods', () => {
        interface Options<R extends string> extends CdkOptions {
          runtime?: R;
        }

        // As rowdy's SandboxPromiseImpl<R>: a thenable carrying the method's type parameter.
        class Handle<R extends string> implements PromiseLike<{ runtime: R }> {
          constructor(readonly runtime: R) {}

          then<A = { runtime: R }, B = never>(
            onfulfilled?: ((value: { runtime: R }) => A | PromiseLike<A>) | null,
            onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null
          ): PromiseLike<A | B> {
            return Promise.resolve({ runtime: this.runtime }).then(onfulfilled, onrejected);
          }
        }

        @Trace
        class Generic {
          constructor(readonly name: string) {}

          @Trace((options?: Options<string>) => options)
          @Attributes({
            args: (options?: Options<string>) => ({ 'generic.runtime': options?.runtime }),
            result: ({ runtime }: { runtime: string }) => ({ 'generic.result': runtime }),
          })
          static create<R extends string = 'lambda'>(options?: Options<R>): Handle<R> {
            return new Handle((options?.runtime ?? 'lambda') as R);
          }

          @Trace
          static named<R extends string>(runtime: R): R {
            return runtime;
          }

          @Redact((value: string) => value.length)
          @Attributes({ self: (self: Generic) => ({ 'generic.name': self.name }) })
          async echo<T extends string>(value: T): Promise<T> {
            return value;
          }

          // A generic method traced by the class-level @Trace alone.
          async same<T>(value: T): Promise<T> {
            return value;
          }
        }

        it('keeps their type parameters, and traces them', async () => {
          const handle: Handle<'microvm'> = Generic.create({ runtime: 'microvm' });
          const resolved: { runtime: 'microvm' } = await handle;
          const named: 'x' = Generic.named('x');
          const echoed: 'hi' = await new Generic('g').echo('hi');
          const same: number = await new Generic('g').same(1);
          expect([resolved.runtime, named, echoed, same]).toEqual(['microvm', 'x', 'hi', 1]);
          const span = (name: string): Record<string, unknown> => finished().find((s) => s.name === name)!.attributes;
          expect(span('Generic.create')).toEqual(
            expect.objectContaining({ 'generic.runtime': 'microvm', 'generic.result': 'microvm' })
          );
          expect(span('Generic.echo')['generic.name']).toBe('g');
          expect(finished().map((s) => s.name)).toEqual(
            expect.arrayContaining(['Generic.create', 'Generic.named', 'Generic.echo', 'Generic.same'])
          );
        });
      });

      describe('poll', () => {
        const states = (...seq: string[]): Observable<string> => {
          let i = 0;
          return defer(() => {
            trace.getTracer('test').startSpan('get').end();
            return of(seq[Math.min(i++, seq.length - 1)]!);
          });
        };

        it('resubscribes until a value matches, emits it, and makes a span of the wait', async () => {
          const value = await lastValueFrom(
            states('PENDING', 'PENDING', 'RUNNING').pipe(poll('wait for running', (s) => s !== 'PENDING', { delay: 1 }))
          );
          expect(value).toBe('RUNNING');
          const spans = finished();
          const wait = spans.find((s) => s.name === 'wait for running')!;
          expect(wait.attributes).toEqual(
            expect.objectContaining({
              'cdk.poll.attempts': 3,
              'cdk.poll.outcome': 'satisfied',
              'cdk.trace.outcome': 'complete',
            })
          );
          expect(spans.filter((s) => s.name === 'get').map((s) => s.parent)).toEqual([wait.id, wait.id, wait.id]);
        });

        it('completes without a value once its timeout is up', async () => {
          const seen: string[] = [];
          await lastValueFrom(
            states('PENDING').pipe(
              poll('never', () => false, { delay: 5, timeout: 30 }),
              tap((s) => seen.push(s))
            ),
            { defaultValue: undefined }
          );
          expect(seen).toEqual([]);
          const span = finished().find((s) => s.name === 'never')!;
          expect(span.attributes['cdk.poll.outcome']).toBe('timeout');
          expect(span.attributes['cdk.poll.attempts']).toBeGreaterThan(1);
        });

        it('sets the attributes it is given on its span', async () => {
          await lastValueFrom(
            states('RUNNING').pipe(
              poll('wait for microvm', () => true, { delay: 1, attributes: { 'aws.microvm.id': 'vm-1' } })
            )
          );
          expect(finished().find((s) => s.name === 'wait for microvm')!.attributes['aws.microvm.id']).toBe('vm-1');
        });

        it('fails with the source', async () => {
          await expect(
            lastValueFrom(throwError(() => new Error('gone')).pipe(poll('broken', () => true, { delay: 1 })))
          ).rejects.toThrow('gone');
          expect(finished()).toEqual([
            expect.objectContaining({
              name: 'broken',
              status: SpanStatusCode.ERROR,
              attributes: expect.objectContaining({ 'cdk.poll.outcome': 'error', 'cdk.poll.attempts': 1 }),
            }),
          ]);
        });
      });

      describe('retrying', () => {
        const failing = (times: number, value = 'ok'): Observable<string> => {
          let calls = 0;
          return defer(() => (++calls <= times ? throwError(() => new Error(`attempt ${calls}`)) : of(value)));
        };

        it('retries after each delay, and makes a span of the attempts, an exception event for each failure', async () => {
          await expect(lastValueFrom(failing(2).pipe(retrying('create role', () => timer(1))))).resolves.toBe('ok');
          const span = finished().find((s) => s.name === 'create role')!;
          expect(span.attributes).toEqual(
            expect.objectContaining({ 'cdk.retry.attempts': 3, 'cdk.trace.outcome': 'complete' })
          );
          expect(span.events).toEqual(['exception', 'exception']);
        });

        it('stops when the delay throws, and fails with that error', async () => {
          const delay = (error: unknown): Observable<number> => {
            throw error;
          };
          await expect(lastValueFrom(failing(5).pipe(retrying('fatal', delay)))).rejects.toThrow('attempt 1');
          expect(finished()).toEqual([
            expect.objectContaining({
              name: 'fatal',
              status: SpanStatusCode.ERROR,
              attributes: expect.objectContaining({ 'cdk.retry.attempts': 1 }),
            }),
          ]);
        });

        it('retries once a Promise its delay returns settles, and sets the attributes it is given', async () => {
          const written: string[] = [];
          const write = (): Promise<void> => Promise.resolve(void written.push('role'));
          await expect(
            lastValueFrom(failing(1).pipe(retrying('create role', write, { attributes: { 'aws.iam.role': 'r' } })))
          ).resolves.toBe('ok');
          expect(written).toEqual(['role']);
          expect(finished().find((s) => s.name === 'create role')!.attributes['aws.iam.role']).toBe('r');
        });

        it('stops after count retries', async () => {
          await expect(
            lastValueFrom(failing(5).pipe(retrying('limited', () => timer(1), { count: 2 })))
          ).rejects.toThrow('attempt 3');
          expect(finished().find((s) => s.name === 'limited')!.attributes['cdk.retry.attempts']).toBe(3);
        });
      });

      it('makes a span for each attempt of a retried Observable', (done) => {
        new Traced()
          .flaky()
          .pipe(retry(2))
          .subscribe({
            complete: () => {
              expect(finished().map((s) => s.attributes['cdk.trace.outcome'])).toEqual(['error', 'error', 'complete']);
              done();
            },
          });
      });

      it('logs sync and async calls, and values that are not Loggable by class name only', async () => {
        new Logger().withLevel('trace');
        const traced = new Traced();
        traced.doSyncWork(2);
        await traced.doWork(new Bar('hunter2'));
        expect(only(text())).toEqual([
          'TRACE @scaffoldly/rowdy-cdk Traced.doSyncWork Called Args: [2]',
          expect.stringMatching(
            /^TRACE @scaffoldly\/rowdy-cdk Traced.doSyncWork Completed Duration: \d+\.\d\d ms Value: 4$/
          ),
          'TRACE @scaffoldly/rowdy-cdk Traced.doWork Called Args: [Bar]',
          expect.stringMatching(
            /^TRACE @scaffoldly\/rowdy-cdk Traced.doWork Completed Duration: \d+\.\d\d ms Value: Bar$/
          ),
        ]);
        expect(only(text()).join('\n')).not.toContain('hunter2');
      });

      const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

      it('ends the call span at return for an Observable subscribed later, under the span active then', async () => {
        const built = new Traced().twice();
        await tick(20);
        const request = trace.getTracer('test').startSpan('request');
        await context.with(trace.setSpan(context.active(), request), () => lastValueFrom(built));
        request.end();

        const spans = finished().filter((s) => s.name === 'Traced.twice');
        expect(spans.map((s) => s.attributes['cdk.trace.outcome'])).toEqual(['returned', 'complete']);
        expect(spans[0]!.parent).toBeUndefined();
        expect(spans[0]!.ms).toBeLessThan(10);
        expect(spans[1]!.parent).toBe(request.spanContext().spanId);
        expect(spans[1]!.attributes['cdk.observable.emissions']).toBe(2);
      });

      it('ends the call span of an Observable never subscribed, and logs that it returned', async () => {
        new Logger().withLevel('trace');
        new Traced().twice();
        await tick();
        expect(finished()).toEqual([
          expect.objectContaining({
            name: 'Traced.twice',
            attributes: expect.objectContaining({ 'cdk.trace.outcome': 'returned' }),
          }),
        ]);
        expect(only(text())).toEqual([
          'TRACE @scaffoldly/rowdy-cdk Traced.twice Called',
          expect.stringMatching(/^TRACE @scaffoldly\/rowdy-cdk Traced.twice Returned Duration: \d+\.\d\d ms$/),
        ]);
      });

      it('gives a subscription under another span its own span, even straight after the call', async () => {
        const built = new Traced().twice();
        const other = trace.getTracer('test').startSpan('other');
        await context.with(trace.setSpan(context.active(), other), () => lastValueFrom(built));
        other.end();

        const spans = finished().filter((s) => s.name === 'Traced.twice');
        expect(spans.map((s) => s.attributes['cdk.trace.outcome'])).toEqual(['returned', 'complete']);
        expect(spans[1]!.parent).toBe(other.spanContext().spanId);
      });

      it('makes a span for each subscription to the same observable', (done) => {
        const once = new Traced().twice();
        once.subscribe();
        once.subscribe({
          complete: () => {
            expect(finished().filter((s) => s.name === 'Traced.twice')).toHaveLength(2);
            done();
          },
        });
      });
    });
  });
});

describe('Logger as a sink', () => {
  const lines: string[] = [];
  const stream = { write: (line: string): number => lines.push(line.trimEnd()) };

  beforeEach(() => {
    lines.length = 0;
  });

  it('takes the call, writing it under the logger that made it', () => {
    new Logger('outer', new Logger('inner', stream, 'trace'), 'trace').info('sandbox ready', { sandboxId: 'box' });
    expect(lines).toEqual(['INFO Outer Sandbox Ready SandboxId: box']);
  });

  it('applies both levels', () => {
    new Logger('outer', new Logger('inner', stream, 'trace'), 'warn').info('dropped by outer');
    new Logger('outer', new Logger('inner', stream, 'warn'), 'trace').info('dropped by inner');
    new Logger('outer', new Logger('inner', stream, 'warn'), 'trace').warn('kept');
    expect(lines).toEqual(['WARN Outer Kept']);
  });

  it('relays through it', () => {
    new Logger('outer', new Logger('inner', stream, 'trace')).relay('info', 'from the command');
    expect(lines).toEqual(['INFO Outer from the command']);
  });
});

describe('Logger.defaults', () => {
  afterEach(() => {
    new Logger().withLevel(undefined);
  });

  it('is a logger provider of the process-wide log, at the process-wide level', () => {
    new Logger().withLevel('debug');
    const defaults = Logger.defaults();
    expect(defaults.logLevel).toBe('debug');
    const sandbox = defaults.loggerProvider!.getLogger('sandbox');
    expect(sandbox).toBe(defaults.loggerProvider!.getLogger('sandbox'));
    expect(sandbox).toBe(log.child('sandbox'));
    expect(Logger.defaults().loggerProvider).toBe(defaults.loggerProvider);
  });

  it('filters a logger provider at a level, or live at the process-wide one', () => {
    const emit = jest.fn();
    const provider = { getLogger: (): OtelLogger => ({ emit, enabled: (): boolean => true }) };
    const warn = Logger.filter(provider, 'warn').getLogger('x');
    warn.emit({ severityNumber: SeverityNumber.INFO, body: 'dropped' });
    warn.emit({ severityNumber: SeverityNumber.ERROR, body: 'kept' });
    expect(emit.mock.calls.map(([record]) => record.body)).toEqual(['kept']);
    expect(warn.enabled({ severityNumber: SeverityNumber.INFO })).toBe(false);
    expect(warn.enabled({ severityNumber: SeverityNumber.WARN })).toBe(true);
    expect(Logger.filter(provider, 'warn')).toBe(Logger.filter(provider, 'warn'));

    const live = Logger.filter(provider).getLogger('x');
    new Logger().withLevel('info');
    expect(live.enabled({ severityNumber: SeverityNumber.DEBUG })).toBe(false);
    new Logger().withLevel('debug');
    expect(live.enabled({ severityNumber: SeverityNumber.DEBUG })).toBe(true);
  });

  it('filters a logger that has no enabled() of its own, as if it were always enabled', () => {
    const emit = jest.fn();
    const provider = { getLogger: (): OtelLogger => ({ emit }) as unknown as OtelLogger };
    const info = Logger.filter(provider, 'info').getLogger('x');
    expect(info.enabled({ severityNumber: SeverityNumber.INFO })).toBe(true);
    expect(info.enabled({ severityNumber: SeverityNumber.DEBUG })).toBe(false);
    info.emit({ severityNumber: SeverityNumber.INFO, body: 'kept' });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('gives a logger provider that writes to a sink, the same one for the same sink and level', () => {
    const provider = Logger.to('stderr', 'debug');
    expect(Logger.to('stderr', 'debug')).toBe(provider);
    const logger = provider.getLogger('sandbox') as Logger;
    expect(logger).toBe(provider.getLogger('sandbox'));
    expect(logger.level).toBe('debug');
    expect(logger.component).toBe('sandbox');
  });

  it('gives a logger provider at a level of its own, the same one for the same level', () => {
    const provider = Logger.at('trace');
    expect(Logger.at('trace')).toBe(provider);
    const logger = provider.getLogger('sandbox') as Logger;
    expect(logger).toBe(provider.getLogger('sandbox'));
    expect(logger.level).toBe('trace');
  });
});

describe('Logger as an OpenTelemetry Logger', () => {
  const lines: string[] = [];
  const sink = { write: (line: string): number => lines.push(line.trimEnd()) };

  beforeEach(() => {
    lines.length = 0;
  });

  it('is one', () => {
    const otel: OtelLogger = new Logger('otel', sink, 'trace');
    expect(typeof otel.emit).toBe('function');
  });

  it('writes a log record as a line, at the level its severity falls in', () => {
    const log = new Logger('otel', sink, 'trace');
    for (const [severityNumber, body] of [
      [SeverityNumber.TRACE, 'trace line'],
      [SeverityNumber.DEBUG3, 'debug line'],
      [SeverityNumber.INFO, 'info line'],
      [SeverityNumber.WARN4, 'warn line'],
      [SeverityNumber.ERROR2, 'error line'],
      [SeverityNumber.FATAL, 'fatal line'],
    ] as const) {
      log.emit({ severityNumber, body });
    }
    expect(lines).toEqual([
      'TRACE Otel Trace Line',
      'DEBUG Otel Debug Line',
      'INFO Otel Info Line',
      'WARN Otel Warn Line',
      'ERROR Otel Error Line',
      'ERROR Otel Fatal Line',
    ]);
  });

  it('writes its attributes and exception as fields', () => {
    new Logger('otel', sink, 'info').emit({
      severityNumber: SeverityNumber.WARN,
      body: 'request done',
      attributes: { status: 503, path: '/sandbox', retried: true },
      exception: new Error('boom'),
    });
    expect(lines).toEqual(['WARN Otel Request Done Status: 503 Path: /sandbox Retried: true Error: boom']);
  });

  it('logs an unspecified severity at info, and a body that is not a string as JSON', () => {
    const log = new Logger('otel', sink, 'info');
    log.emit({ body: { id: 1, tags: ['a'] } });
    log.emit({ eventName: 'sandbox.ready' });
    expect(lines).toEqual(['INFO Otel {"id":1,"tags":["a"]}', 'INFO Otel sandbox.ready']);
  });

  it('writes nothing below its level, and says so through enabled()', () => {
    const log = new Logger('otel', sink, 'info');
    log.emit({ severityNumber: SeverityNumber.DEBUG, body: 'hidden' });
    expect(lines).toEqual([]);
    expect(log.enabled({ severityNumber: SeverityNumber.DEBUG })).toBe(false);
    expect(log.enabled({ severityNumber: SeverityNumber.WARN })).toBe(true);
    expect(log.enabled()).toBe(true);
    expect(log.enabled('debug')).toBe(false);
    expect(log.enabled('error')).toBe(true);
  });
});

describe('Logger with an OpenTelemetry logger as its sink', () => {
  const otel = (
    enabled?: (options?: { severityNumber?: SeverityNumber }) => boolean
  ): {
    records: LogRecord[];
    emit(record: LogRecord): void;
    enabled?: (options?: { severityNumber?: SeverityNumber }) => boolean;
  } => {
    const records: LogRecord[] = [];
    return { records, emit: (record): number => records.push(record), ...(enabled ? { enabled } : {}) };
  };

  it('is a Sink', () => {
    const sink: Sink = otel();
    expect(new Logger('sandbox', sink)).toBeInstanceOf(Logger);
  });

  it('writes each line as a record: its severity, the message as the body, its component and fields as attributes', () => {
    const logger = otel();
    const log = new Logger('sandbox', logger, 'debug');
    log.info('Sandbox Ready', { sandboxId: 'box', bytes: 12 });
    log.warn('slow');
    log.debug('detail', { n: 1 });
    log.trace('dropped below its level');
    expect(logger.records).toEqual([
      {
        severityNumber: SeverityNumber.INFO,
        severityText: 'INFO',
        body: 'Sandbox Ready',
        attributes: { component: 'sandbox', sandboxId: 'box', bytes: 12 },
      },
      { severityNumber: SeverityNumber.WARN, severityText: 'WARN', body: 'slow', attributes: { component: 'sandbox' } },
      {
        severityNumber: SeverityNumber.DEBUG,
        severityText: 'DEBUG',
        body: 'detail',
        attributes: { component: 'sandbox', n: 1 },
      },
    ]);
  });

  it('puts an error in the exception', () => {
    const logger = otel();
    const boom = new Error('boom');
    new Logger('sandbox', logger, 'info').error('Failed', { error: boom, sandboxId: 'box' });
    expect(logger.records).toEqual([
      {
        severityNumber: SeverityNumber.ERROR,
        severityText: 'ERROR',
        body: 'Failed',
        attributes: { component: 'sandbox', sandboxId: 'box' },
        exception: boom,
      },
    ]);
  });

  it('puts an error in the exception at debug too, where a line would show its stack', () => {
    const logger = otel();
    const boom = new Error('boom');
    new Logger('sandbox', logger, 'debug').error('Failed', { error: boom });
    expect(logger.records[0]!.exception).toBe(boom);
    expect(logger.records[0]!.attributes).toEqual({ component: 'sandbox' });
  });

  it('gives a child the same logger, under its own component', () => {
    const logger = otel();
    new Logger('sandbox', logger, 'info').child('lambda').info('Invoked');
    expect(logger.records.map((r) => [r.body, r.attributes?.component])).toEqual([['Invoked', 'lambda']]);
  });

  it('asks the logger too, when it says whether it is enabled', () => {
    const logger = otel((options) => (options?.severityNumber ?? 0) >= SeverityNumber.WARN);
    const log = new Logger('sandbox', logger, 'trace');
    log.info('asked and dropped');
    log.warn('kept');
    expect(logger.records.map((r) => r.body)).toEqual(['kept']);
  });

  it('relays a line as a record', () => {
    const logger = otel();
    new Logger('sandbox', logger, 'info').relay('error', 'from the command\n');
    expect(logger.records).toEqual([
      {
        severityNumber: SeverityNumber.ERROR,
        severityText: 'ERROR',
        body: 'from the command',
        attributes: { component: 'sandbox' },
      },
    ]);
  });
});

describe('Logger sinks', () => {
  const ENV = ['ROWDY_LOG_LEVEL', 'ROWDY_LOG_FORMAT', 'ROWDY_DEBUG', 'ROWDY_TRACE'] as const;
  const saved: Record<string, string | undefined> = {};
  let consoled: unknown[][];
  let spies: jest.SpyInstance[];

  beforeEach(() => {
    for (const key of ENV) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    new Logger().withLevel('debug').withFormat(undefined).withSink(undefined);
    consoled = [];
    spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => void consoled.push(args))
    );
  });

  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    new Logger().withLevel(undefined).withFormat(undefined).withSink(undefined);
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  type Recorded = Record<'debug' | 'info' | 'warn' | 'error', (...args: unknown[]) => void>;
  const recorder = (): { sink: Recorded; calls: Array<[string, unknown[]]> } => {
    const calls: Array<[string, unknown[]]> = [];
    const sink: Recorded = {
      debug: (...args) => void calls.push(['debug', args]),
      info: (...args) => void calls.push(['info', args]),
      warn: (...args) => void calls.push(['warn', args]),
      error: (...args) => void calls.push(['error', args]),
    };
    return { sink, calls };
  };

  it("gives a console-like sink each level's method, fields first and the message second", () => {
    const { sink, calls } = recorder();
    const log = new Logger('sandbox', sink);

    log.info('Sandbox Ready', { sandboxId: 'box' });
    log.warn('Slow');
    log.trace('Hidden at debug');
    log.debug('Seen at debug', { n: 1 });

    expect(calls).toEqual([
      ['info', [{ component: 'sandbox', sandboxId: 'box' }, 'Sandbox Ready']],
      ['warn', [{ component: 'sandbox' }, 'Slow']],
      ['debug', [{ component: 'sandbox', n: 1 }, 'Seen at debug']],
    ]);
    expect(consoled).toEqual([]);
  });

  it('writes a stream sink one formatted line at a time', () => {
    const written: string[] = [];
    const log = new Logger('sandbox', { write: (line: string): number => written.push(line) });

    log.info('Sandbox Ready', { sandboxId: 'box' });

    expect(written).toEqual(['INFO Sandbox Sandbox Ready SandboxId: box\n']);
    expect(consoled).toEqual([]);
  });

  it("gives its children its sink, and keeps them from another logger's", () => {
    const first = recorder();
    const second = recorder();

    new Logger('a', first.sink).child('client').info('One');
    new Logger('b', second.sink).child('client').info('Two');
    new Logger().child('client').info('Three');

    expect(first.calls).toEqual([['info', [{ component: 'client' }, 'One']]]);
    expect(second.calls).toEqual([['info', [{ component: 'client' }, 'Two']]]);
    expect(consoled.map((args) => args.join(' '))).toEqual(['INFO Client Three']);
  });

  it("names a child for a string, a class, or an instance's class, never an instance's own name", () => {
    const { sink, calls } = recorder();
    const log = new Logger('root', sink);
    class MicrovmImage {
      readonly name = 'sandbox-bcdf2';
      static make(): Logger {
        return log.child(this);
      }
      logger(): Logger {
        return log.child(this);
      }
    }

    log.child('http').info('A');
    log.child(MicrovmImage).info('B');
    MicrovmImage.make().info('C');
    new MicrovmImage().logger().info('D');

    expect(calls.map(([, [fields]]) => (fields as { component: string }).component)).toEqual([
      'http',
      'MicrovmImage',
      'MicrovmImage',
      'MicrovmImage',
    ]);
  });

  it('logs at its own level, its children too, whatever the process-wide one', () => {
    const quiet = recorder();
    const loud = recorder();
    new Logger().withLevel('info');

    const a = new Logger('a', quiet.sink, 'warn');
    const b = new Logger('b', loud.sink, 'debug');
    a.info('Dropped');
    a.child('client').warn('Kept');
    b.child('client').debug('Kept too');
    new Logger().withLevel('error');
    b.info('Still kept');

    expect(quiet.calls.map(([, [, message]]) => message)).toEqual(['Kept']);
    expect(loud.calls.map(([, [, message]]) => message)).toEqual(['Kept too', 'Still kept']);
    expect(a.child('client').level).toBe('warn');
    expect(new Logger('c', quiet.sink).level).toBe('error');
  });

  it('relays a command line to its sink', () => {
    const { sink, calls } = recorder();

    new Logger('cmd', sink).relay('error', 'oops\n');

    expect(calls).toEqual([['error', [{ component: 'cmd' }, 'oops']]]);
  });

  it('keeps the process-wide sink for a logger without its own', () => {
    new Logger().withSink('stderr');

    new Logger('x').info('To stderr');

    expect(spies[3]).toHaveBeenCalledWith('INFO X To Stderr');
  });

  describe('pino', () => {
    const capture = (): { lines: Array<Record<string, unknown>>; destination: { write(line: string): void } } => {
      const lines: Array<Record<string, unknown>> = [];
      const destination = { write: (line: string): void => void lines.push(JSON.parse(line)) };
      return { lines, destination };
    };

    it('plugs in as a logger, its fields merged into its own JSON', () => {
      const { lines, destination } = capture();
      const log = new Logger('sandbox', pino({ level: 'debug', base: undefined, timestamp: false }, destination));

      log.info('Sandbox Ready', { sandboxId: 'box', error: new Error('nope') });
      log.debug('Polling');

      expect(lines).toEqual([
        // At debug an error carries its stack, as it does for any sink.
        {
          level: 30,
          component: 'sandbox',
          sandboxId: 'box',
          error: expect.stringMatching(/^Error: nope\n/),
          msg: 'Sandbox Ready',
        },
        { level: 20, component: 'sandbox', msg: 'Polling' },
      ]);
    });

    it("plugs in as a stream, through pino's destination", () => {
      const written: string[] = [];
      const destination = pino.destination({ dest: 2, sync: true });
      const write = jest.spyOn(destination, 'write').mockImplementation((line: string) => {
        written.push(line);
        return true;
      });

      new Logger('sandbox', destination).info('Sandbox Ready');

      expect(write).toHaveBeenCalled();
      expect(written).toEqual(['INFO Sandbox Sandbox Ready\n']);
    });

    it('is still filtered by rowdy level first', () => {
      const { lines, destination } = capture();
      new Logger().withLevel('info');

      new Logger('sandbox', pino({ level: 'debug', base: undefined, timestamp: false }, destination)).debug('Dropped');

      expect(lines).toEqual([]);
    });
  });
});
