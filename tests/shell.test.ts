import { Environment, Logger } from '@scaffoldly/rowdy';
import {
  EXEC_CONTENT_TYPE,
  EXEC_STREAM,
  execFrame,
  ExitContext,
  parseStatus,
  ShellExit,
  ShellProxy,
  ShellRequest,
  ShellResponse,
} from '../src/proxy/shell';
import { runtimeLog as log } from '../src/runtime-log';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ShellPipeline } from '../src/shell/pipeline';
import {
  config,
  toArray,
  EMPTY,
  firstValueFrom,
  lastValueFrom,
  Observable,
  of,
  Subject,
  Subscription,
  take,
  timeout,
} from 'rxjs';
import { Chunk, Pipeline, Proxy, Request } from '../src/pipeline';
import { createServer as createHttpServer } from 'http';
import type { CRI } from '@scaffoldly/rowdy-grpc';
import { createServer, Server, AddressInfo } from 'net';
import { Routes } from '@scaffoldly/rowdy';
import { LambdaPipeline, LambdaRequest, LambdaResponse } from '../src/aws/lambda';
import { HttpProxy } from '../src/proxy/http';
import type { ChildProcess } from 'child_process';
import type { ExecaError, ExecaReturnValue, Options } from 'execa';

// execa is ESM-only, so stand in a spawn that settles the way execa does: it resolves on exit code 0
// and rejects with an ExecaError on a non-zero exit, a signal, or a failed spawn.
jest.mock('execa', () => {
  // execa looks spawn up on the module as it's called.
  const childProcess = jest.requireActual<typeof import('child_process')>('child_process');

  type MockExecaChildProcess = ChildProcess & Pick<Promise<ExecaReturnValue>, 'then' | 'catch'>;

  class MockExecaError extends Error implements ExecaError {
    readonly escapedCommand: string;
    // execa types exitCode as a number but leaves it undefined for a signal or a failed spawn.
    readonly exitCode!: number;
    readonly signal?: string;
    readonly originalMessage?: string;
    readonly stdout = '';
    readonly stderr = '';
    readonly failed = true;
    readonly timedOut = false;
    readonly killed = false;
    readonly isCanceled = false;
    readonly cwd = process.cwd();

    constructor(
      readonly shortMessage: string,
      readonly command: string,
      ended: Pick<ExecaError, 'signal' | 'originalMessage'> & { exitCode?: number }
    ) {
      super(shortMessage);
      this.escapedCommand = command;
      Object.assign(this, ended);
    }
  }

  const execa = (file: string, args: readonly string[], options: Options): MockExecaChildProcess => {
    const proc = childProcess.spawn(file, args, {
      stdio: 'pipe',
      env: options.env,
      cwd: options.cwd,
      detached: options.detached,
    });
    const command = [file, ...args].join(' ');
    const done = new Promise<ExecaReturnValue>((resolve, reject) => {
      proc.on('error', (error: NodeJS.ErrnoException) =>
        reject(
          new MockExecaError(`Command failed with ${error.code}: ${command}`, command, {
            originalMessage: error.message,
          })
        )
      );
      proc.on('exit', (exitCode, signal) => {
        if (signal) {
          return reject(new MockExecaError(`Command was killed with ${signal}: ${command}`, command, { signal }));
        }
        if (exitCode) {
          return reject(
            new MockExecaError(`Command failed with exit code ${exitCode}: ${command}`, command, { exitCode })
          );
        }
        const result: ExecaReturnValue = {
          command,
          escapedCommand: command,
          exitCode: 0,
          stdout: '',
          stderr: '',
          failed: false,
          timedOut: false,
          killed: false,
          isCanceled: false,
          cwd: process.cwd(),
        };
        resolve(result);
      });
    });
    return Object.assign(proc, { then: done.then.bind(done), catch: done.catch.bind(done) });
  };

  return { execa };
});

describe('shell', () => {
  const unhandled = jest.fn();

  beforeEach(() => {
    unhandled.mockReset();
    config.onUnhandledError = unhandled;
  });

  afterEach(() => {
    config.onUnhandledError = null;
  });

  const pipeline = (): ShellPipeline => {
    const environment = new Environment(new Logger());
    Object.defineProperty(environment, 'Env', { get: () => of({ ...process.env }) });
    return new ShellPipeline(environment);
  };

  const background = async (script: string): Promise<ShellResponse> => {
    const shell = pipeline();
    const proxy = new ShellProxy(shell, new ShellRequest(shell, [process.execPath, '-e', script])).background();
    return firstValueFrom(proxy.invoke().pipe(timeout(2000)));
  };

  const exit = (response: ShellResponse): Promise<ShellExit> => lastValueFrom(response.pipe(timeout(5000)));

  describe('exec options', () => {
    const run = async (
      command: string[],
      options?: ConstructorParameters<typeof ShellRequest>[2]
    ): Promise<{ stdout: string; stderr: string; exit: ShellExit }> => {
      const shell = pipeline();
      const request = new ShellRequest(shell, command, options);
      request.fds.stdin.end();
      const proxy = new ShellProxy(shell, request).background();
      const response = await firstValueFrom(proxy.invoke().pipe(timeout(2000)));
      const out = { stdout: '', stderr: '' };
      response.fds.stdout.on('data', (chunk: Buffer) => (out.stdout += chunk));
      response.fds.stderr.on('data', (chunk: Buffer) => (out.stderr += chunk));
      const ended = await exit(response);
      return { ...out, exit: ended };
    };

    it('runs in the given cwd', async () => {
      const { stdout } = await run([process.execPath, '-e', 'process.stdout.write(process.cwd())'], { cwd: '/tmp' });
      expect(realpathSync(stdout)).toBe(realpathSync('/tmp'));
    });

    it('layers the given env over its own', async () => {
      const script = 'process.stdout.write(`${process.env.FOO}:${!!process.env.PATH}`)';
      const { stdout } = await run([process.execPath, '-e', script], { env: { FOO: 'bar' } });
      expect(stdout).toBe('bar:true');
    });

    it('keeps stdout and stderr apart', async () => {
      const script = 'process.stdout.write("out"); process.stderr.write("err")';
      const { stdout, stderr } = await run([process.execPath, '-e', script]);
      expect({ stdout, stderr }).toEqual({ stdout: 'out', stderr: 'err' });
    });

    it('reports a non-zero exit as its code', async () => {
      const { exit } = await run([process.execPath, '-e', 'process.exit(3)']);
      expect(exit.code).toBe(3);
    });

    it('ends a command reading stdin once stdin closes', async () => {
      const script = 'process.stdin.resume().on("end", () => process.exit(7))';
      const { exit } = await run([process.execPath, '-e', script]);
      expect(exit.code).toBe(7);
    });

    it('reports a cwd that does not exist', async () => {
      const { exit } = await run([process.execPath, '-e', ''], { cwd: '/nonexistent/rowdy-test-dir' });
      expect(exit).toEqual({ code: 1, message: 'Working directory does not exist: /nonexistent/rowdy-test-dir' });
    });

    it('reports a missing binary in a cwd that exists', async () => {
      const { exit } = await run(['/nonexistent/rowdy-test-bin'], { cwd: '/tmp' });
      expect(exit.code).toBe(127);
    });

    it('logs no arguments or env', () => {
      const shell = pipeline();
      const request = new ShellRequest(shell, ['curl', '--token', 'secret'], { env: { TOKEN: 'secret' } });

      expect(request.repr()).toBe('ShellRequest(bin=curl, args=2)');
      expect(request.brief()).toEqual({ exec: 'curl' });
      expect(new ShellProxy(shell, request).repr()).not.toContain('secret');
    });
  });

  describe('exec over lambda', () => {
    const { ROWDY_SANDBOX } = process.env;
    beforeEach(() => {
      process.env.ROWDY_SANDBOX = 'true';
    });
    afterEach(() => {
      if (ROWDY_SANDBOX === undefined) {
        delete process.env.ROWDY_SANDBOX;
      } else {
        process.env.ROWDY_SANDBOX = ROWDY_SANDBOX;
      }
    });

    const lambda = (): LambdaPipeline => {
      const environment = new Environment(new Logger());
      Object.defineProperty(environment, 'Env', { get: () => of({ ...process.env }) });
      return Object.assign(new LambdaPipeline(environment), { _requestId: 'request-1' });
    };

    const exec = (spec: Record<string, unknown>): string =>
      JSON.stringify({ apiVersion: 'rowdy.run/v1alpha1', kind: 'Exec', spec });

    const proxy = (data: string, deadline?: Date): Promise<Proxy<LambdaPipeline, unknown>> => {
      const request = new LambdaRequest(lambda(), data);
      if (deadline) {
        request.withDeadline(deadline);
      }
      return firstValueFrom(request.into());
    };

    const frames = (chunks: Chunk[]): { stream: number; payload: string }[] => {
      let buffer = Buffer.concat(chunks.map((c) => Buffer.from(c.data)));
      const out: { stream: number; payload: string }[] = [];
      while (buffer.length) {
        const size = buffer.readUInt32BE(4);
        expect(buffer.subarray(1, 4)).toEqual(Buffer.alloc(3));
        out.push({ stream: buffer.readUInt8(0), payload: buffer.subarray(8, 8 + size).toString() });
        buffer = buffer.subarray(8 + size);
      }
      return out;
    };

    const collect = async (data: string): Promise<{ stream: number; payload: string }[]> => {
      const response = await firstValueFrom((await proxy(data)).into());
      return frames(await lastValueFrom(response.pipe(toArray(), timeout(5000))));
    };

    it('frames stdout and stderr, ending with the exit', async () => {
      const script = 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 3';
      const sent = await collect(exec({ cmd: process.execPath, args: ['-e', script] }));

      expect(sent).toContainEqual({ stream: EXEC_STREAM.STDOUT, payload: 'out' });
      expect(sent).toContainEqual({ stream: EXEC_STREAM.STDERR, payload: 'err' });
      expect(sent[sent.length - 1]!.stream).toBe(EXEC_STREAM.EXIT);
      expect(JSON.parse(sent[sent.length - 1]!.payload).code).toBe(3);
    });

    it('starts by saying where its log lines land', async () => {
      process.env.AWS_LAMBDA_LOG_GROUP_NAME = '/aws/lambda/sandbox';
      process.env.AWS_LAMBDA_LOG_STREAM_NAME = '2026/11/07/[$LATEST]abc';
      try {
        const [first] = await collect(exec({ cmd: process.execPath, args: ['-e', ''] }));

        expect(first!.stream).toBe(EXEC_STREAM.LOG);
        expect(JSON.parse(first!.payload)).toEqual({
          logGroupName: '/aws/lambda/sandbox',
          logStreamName: '2026/11/07/[$LATEST]abc',
        });
      } finally {
        delete process.env.AWS_LAMBDA_LOG_GROUP_NAME;
        delete process.env.AWS_LAMBDA_LOG_STREAM_NAME;
      }
    });

    it('leaves its output to the frames, not to lines in the log', async () => {
      const info = jest.spyOn(console, 'info').mockImplementation(() => {});
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const script = 'console.log("out-line"); console.error("err-line")';
        const sent = await collect(exec({ cmd: process.execPath, args: ['-e', script] }));

        expect(sent).toContainEqual({ stream: EXEC_STREAM.STDOUT, payload: 'out-line\n' });
        expect(JSON.stringify([info.mock.calls, error.mock.calls])).not.toMatch(/out-line|err-line/);
      } finally {
        info.mockRestore();
        error.mockRestore();
      }
    });

    it('applies the event cwd and env', async () => {
      const script = 'process.stdout.write(process.env.FOO)';
      const sent = await collect(
        exec({ cmd: process.execPath, args: ['-e', script], cwd: '/tmp', env: { FOO: 'bar' } })
      );

      expect(sent).toContainEqual({ stream: EXEC_STREAM.STDOUT, payload: 'bar' });
    });

    it('closes stdin', async () => {
      const script = 'process.stdin.resume().on("end", () => process.exit(7))';
      const sent = await collect(exec({ cmd: process.execPath, args: ['-e', script] }));

      expect(JSON.parse(sent[sent.length - 1]!.payload).code).toBe(7);
    });

    it('reports a command that cannot start through its exit', async () => {
      const sent = await collect(exec({ cmd: '/nonexistent/rowdy-test-bin' }));

      expect(sent.map(({ stream }) => stream).filter((stream) => stream !== EXEC_STREAM.TIMING)).toEqual([
        EXEC_STREAM.LOG,
        EXEC_STREAM.EXIT,
      ]);
      expect(JSON.parse(sent.find(({ stream }) => stream === EXEC_STREAM.EXIT)!.payload).code).toBe(127);
    });

    it('carries binary output intact', async () => {
      const script = 'process.stdout.write(Buffer.from([0, 255, 10]))';
      const data = exec({ cmd: process.execPath, args: ['-e', script] });
      const response = await firstValueFrom((await proxy(data)).into());
      const chunks = await lastValueFrom(response.pipe(toArray(), timeout(5000)));
      const output = Buffer.from(
        chunks.map(({ data }) => Buffer.from(data)).find((data) => data.readUInt8(0) === EXEC_STREAM.STDOUT)!
      );

      expect(output.subarray(8)).toEqual(Buffer.from([0, 255, 10]));
    });

    it('fails the response at the deadline', async () => {
      const data = exec({ cmd: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'] });
      const response = await firstValueFrom((await proxy(data, new Date(Date.now() + 200))).into());

      await expect(lastValueFrom(response.pipe(toArray(), timeout(3000)))).rejects.toThrow('Request deadline reached');
    });

    it('posts to the runtime with its content type', async () => {
      const posted = new Promise<{ type?: string; mode?: unknown; body: Buffer }>((resolve) => {
        const server = createHttpServer((req, res) => {
          const body: Buffer[] = [];
          req.on('data', (chunk: Buffer) => body.push(chunk));
          req.on('end', () => {
            res.end();
            server.close();
            resolve({
              type: req.headers['content-type'],
              mode: req.headers['lambda-runtime-function-response-mode'],
              body: Buffer.concat(body),
            });
          });
        });
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address() as AddressInfo;
          const pipeline = lambda();
          Object.defineProperty(pipeline, 'runtimeApi', { get: () => `127.0.0.1:${port}` });
          Object.defineProperty(pipeline, 'requestId', { get: () => 'abc' });
          const response = new LambdaResponse(pipeline, new LambdaRequest(pipeline, '{}'));
          response.withContentType(EXEC_CONTENT_TYPE);
          response.next(new Chunk(execFrame(EXEC_STREAM.STDOUT, Buffer.from('hi')), 2));
          response.complete();
          response.into().subscribe();
        });
      });

      const { type, mode, body } = await posted;
      expect(type).toBe('application/vnd.rowdy.multiplexed-stream');
      expect(mode).toBe('streaming');
      expect(body).toEqual(Buffer.from([1, 0, 0, 0, 0, 0, 0, 2, 104, 105]));
    });
  });

  describe('background command', () => {
    it('hands back the response while the command is still running', async () => {
      const response = await background('setTimeout(() => {}, 1000)');
      let done = false;
      response.subscribe({ complete: () => (done = true) });
      expect(done).toBe(false);
      await expect(exit(response)).resolves.toEqual({ code: 0 });
    });

    it('reports a non-zero exit code without an unhandled error', async () => {
      const response = await background('setTimeout(() => process.exit(3), 50)');
      await expect(exit(response)).resolves.toEqual({
        code: 3,
        message: expect.stringMatching(/^Command failed with exit code 3: /),
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('reports a signal as 128 + its number without an unhandled error', async () => {
      const response = await background("setTimeout(() => process.kill(process.pid, 'SIGSEGV'), 50)");
      await expect(exit(response)).resolves.toEqual({
        code: 139,
        signal: 'SIGSEGV',
        message: expect.stringMatching(/^Command was killed with SIGSEGV: /),
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('keeps the last 50 lines of output for the exit report', async () => {
      const response = await background('for (let i = 0; i < 60; i++) console.log(`line ${i}`)');
      await exit(response);
      const { recent, uptimeMs } = response.context();
      expect(recent).toHaveLength(50);
      expect(recent[0]).toBe('stdout: line 10');
      expect(recent[49]).toBe('stdout: line 59');
      expect(uptimeMs).toBeGreaterThan(0);
    });

    (existsSync('/proc/self/status') ? it : it.skip)('samples memory and threads while the command runs', async () => {
      const response = await background('setTimeout(() => {}, 300)');
      await exit(response);
      expect(response.context().sample).toEqual({
        rssKb: expect.any(Number),
        hwmKb: expect.any(Number),
        sizeKb: expect.any(Number),
        threads: expect.any(Number),
        fds: expect.any(Number),
        at: expect.any(Number),
      });
    });

    it('reports a command that cannot be started as 127', async () => {
      const shell = pipeline();
      const proxy = new ShellProxy(shell, new ShellRequest(shell, ['/nonexistent/rowdy-test-bin'])).background();
      const response = await firstValueFrom(proxy.invoke().pipe(timeout(2000)));
      await expect(exit(response)).resolves.toEqual({
        code: 127,
        message: 'Command failed with ENOENT: /nonexistent/rowdy-test-bin',
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).not.toHaveBeenCalled();
    });
  });
});

describe("pkg's child_process", () => {
  const childProcess = jest.requireActual<typeof import('child_process')>('child_process');
  const { spawn } = childProcess;
  const wrapped = jest.fn(spawn);
  const kept = { spawn: jest.fn(spawn) };

  beforeEach(() => {
    childProcess.spawn = wrapped as unknown as typeof spawn;
    Reflect.set(childProcess, Symbol.for('pkg.child_process'), kept);
  });

  afterEach(() => {
    childProcess.spawn = spawn;
    Reflect.deleteProperty(childProcess, Symbol.for('pkg.child_process'));
    jest.clearAllMocks();
  });

  it('spawns with the function pkg wrapped, then puts the wrapper back', async () => {
    const shell = new ShellPipeline(new Environment(new Logger()));
    Object.defineProperty(shell.environment, 'Env', { get: () => of({ ...process.env }) });
    const request = new ShellRequest(shell, [process.execPath, '-e', '']);
    request.fds.stdin.end();

    const response = await firstValueFrom(new ShellProxy(shell, request).background().invoke().pipe(timeout(2000)));
    await lastValueFrom(response.pipe(timeout(5000)));

    expect(kept.spawn).toHaveBeenCalledTimes(1);
    expect(wrapped).not.toHaveBeenCalled();
    expect(childProcess.spawn).toBe(wrapped);
  });
});

describe('process status', () => {
  it('reads VmRSS, VmHWM, VmSize and Threads, with the descriptor count', () => {
    const status = 'Name:\tnode\nVmSize:\t 1048576 kB\nVmHWM:\t  307200 kB\nVmRSS:\t  204800 kB\nThreads:\t11\n';
    expect(parseStatus(status, 5, 42)).toEqual({
      rssKb: 204800,
      hwmKb: 307200,
      sizeKb: 1048576,
      threads: 11,
      fds: 42,
      at: 5,
    });
  });

  it('leaves out what it cannot read', () => {
    expect(parseStatus('VmRSS:\t  204800 kB\nThreads:\t11\n', 5)).toEqual({ rssKb: 204800, threads: 11, at: 5 });
  });

  it('is undefined without them', () => {
    expect(parseStatus('Name:\tnode\n', 5)).toBeUndefined();
  });
});

describe('command exit', () => {
  // A request the test finishes by completing it.
  class TestRequest extends Request<Pipeline> {
    readonly done = new Subject<Proxy<Pipeline, unknown>>();

    override into(): Observable<Proxy<Pipeline, unknown>> {
      return this.done;
    }

    override brief(): Record<string, string> {
      return { method: 'DELETE', path: '/tunnel' };
    }

    override repr(): string {
      return 'TestRequest()';
    }
  }

  // A pipeline that waits for the next request until the test hands one out.
  class TestPipeline extends Pipeline {
    private readonly next = new Subject<Request<Pipeline>>();
    fetches = 0;

    override get name(): string {
      return 'TestPipeline';
    }

    override into(): Observable<Request<Pipeline>> {
      this.fetches++;
      return this.next.pipe(take(1));
    }

    override version(): Observable<CRI.VersionResponse> {
      return EMPTY;
    }

    override repr(): string {
      return 'TestPipeline()';
    }

    receive(): TestRequest {
      const request = new TestRequest(this);
      this.next.next(request);
      return request;
    }
  }

  // process.exit never returns, so its stand-in throws; the timer that calls it surfaces the throw.
  class ProcessExit extends Error {
    constructor(readonly code: Parameters<typeof process.exit>[0]) {
      super(`process.exit(${code})`);
    }
  }

  type Harness = {
    environment: Environment;
    pipeline: TestPipeline;
    exit: jest.SpiedFunction<typeof process.exit>;
  };

  let rowdy: Harness;

  beforeEach(() => {
    jest.useFakeTimers();
    const environment = new Environment(new Logger());
    environment.abort = new AbortController();
    const pipeline = new TestPipeline(environment);
    environment['_pipelines'] = [pipeline];
    const exit = jest.spyOn(process, 'exit').mockImplementation((code): never => {
      throw new ProcessExit(code);
    });
    rowdy = { environment, pipeline, exit };
  });

  afterEach(() => {
    rowdy.exit.mockRestore();
    jest.useRealTimers();
    process.exitCode = undefined;
  });

  const start = (port?: number): Subscription => {
    rowdy.environment['_port'] = port;
    return rowdy.environment.poll().subscribe();
  };

  it('shuts down with the code when the command crashes while rowdy waits for a request', () => {
    start();
    rowdy.environment['commandExited']('node', { code: 139, signal: 'SIGSEGV' });
    expect(rowdy.environment.abort.signal.aborted).toBe(true);
    expect(process.exitCode).toBe(139);
    expect(() => jest.advanceTimersByTime(Environment.EXIT_GRACE_MS)).toThrow(new ProcessExit(139));
  });

  it('lets the request in flight answer, fetches no next one, then shuts down', () => {
    start();
    const request = rowdy.pipeline.receive();
    expect(rowdy.pipeline.fetches).toBe(1);

    rowdy.environment['commandExited']('node', { code: 3 });
    jest.advanceTimersByTime(Environment.EXIT_GRACE_MS);
    expect(rowdy.environment.abort.signal.aborted).toBe(false);
    expect(rowdy.exit).not.toHaveBeenCalled();

    request.done.complete();
    jest.advanceTimersByTime(0);
    expect(rowdy.pipeline.fetches).toBe(1);
    expect(rowdy.environment.abort.signal.aborted).toBe(true);
    expect(() => jest.advanceTimersByTime(Environment.EXIT_GRACE_MS)).toThrow(new ProcessExit(3));
  });

  it('logs what rowdy knew when the command crashed: uptime, memory, threads, last request, last output', () => {
    const error = jest.spyOn(log, 'error');
    start();
    rowdy.pipeline.receive();
    const context: ExitContext = {
      uptimeMs: 12345,
      sample: { rssKb: 204800, hwmKb: 307200, sizeKb: 1048576, threads: 11, fds: 42, at: performance.now() },
      recent: ['stdout: ready', 'stderr: fetch failed'],
    };
    const report = [
      'rowdy-vfs: fatal SIGSEGV (signal 11, code 1 SEGV_MAPERR) at 0x0, pid 7, tid 7, shim 1964f91',
      'rowdy-vfs: pc 0x1',
    ];
    const faultFile = join(mkdtempSync(join(tmpdir(), 'rowdy-fault-')), 'fault-report');
    writeFileSync(faultFile, `${report.join('\n')}\n`);
    rowdy.environment['_faultFile'] = faultFile;
    rowdy.environment['commandExited']('node', { code: 139, signal: 'SIGSEGV', message: 'killed' }, context);
    expect(error).toHaveBeenCalledWith(
      'Command Exited',
      expect.objectContaining({
        code: 139,
        signal: 'SIGSEGV',
        uptime: '12.3 s',
        rss: '200 MB',
        peakRss: '300 MB',
        vsz: '1024 MB',
        threads: 11,
        fds: 42,
        lastRequest: 'method=DELETE path=/tunnel',
      })
    );
    expect(error).toHaveBeenCalledWith('Command Fault Report', { n: 1, line: report[0] });
    expect(error).toHaveBeenCalledWith('Command Fault Report', { n: 2, line: 'rowdy-vfs: pc 0x1' });
    expect(existsSync(faultFile)).toBe(false); // read once
    expect(error).toHaveBeenCalledWith('Command Output', { n: -1, line: 'stdout: ready' });
    expect(error).toHaveBeenCalledWith('Command Output', { n: 0, line: 'stderr: fetch failed' });
    error.mockRestore();
  });

  it('keeps fetching requests while the command runs', () => {
    start();
    rowdy.pipeline.receive().done.complete();
    jest.advanceTimersByTime(0);
    expect(rowdy.pipeline.fetches).toBe(2);
    expect(rowdy.environment.abort.signal.aborted).toBe(false);
  });

  it('shuts down cleanly when the command exits zero', () => {
    start();
    rowdy.environment['commandExited']('node', { code: 0 });
    expect(rowdy.environment.abort.signal.aborted).toBe(true);
    expect(process.exitCode).toBeUndefined();
    jest.advanceTimersByTime(Environment.EXIT_GRACE_MS);
    expect(rowdy.exit).not.toHaveBeenCalled();
  });

  it('keeps serving with a gRPC port', () => {
    start(50051);
    rowdy.environment['commandExited']('node', { code: 139, signal: 'SIGSEGV' });
    jest.advanceTimersByTime(Environment.EXIT_GRACE_MS);
    expect(rowdy.environment.abort.signal.aborted).toBe(false);
    expect(process.exitCode).toBeUndefined();
    expect(rowdy.exit).not.toHaveBeenCalled();
  });
});

describe('upstream dropped by a crashed command', () => {
  const MESSAGE = 'Command was killed with SIGSEGV (Segmentation fault): docker-entrypoint.sh node server.js';
  let server: Server;
  let port: number;

  beforeAll(async () => {
    // Accepts the connection (so the health check passes), then drops it when the request arrives.
    server = createServer((socket) => socket.on('data', () => socket.destroy()));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  type Answer = { status: number; body: string };

  const respond = async (exit?: ShellExit): Promise<Answer> => {
    const environment = new Environment(new Logger());
    environment['_routes'] = Routes.fromSchema({ default: `http://127.0.0.1:${port}/` });
    if (exit) {
      setTimeout(() => environment['_commandExit'].next(exit), 100);
    }
    const pipeline = new LambdaPipeline(environment);
    const event = {
      version: '2.0',
      routeKey: '$default',
      rawPath: '/tunnel',
      rawQueryString: '',
      headers: { host: 'example.com' },
      requestContext: { http: { method: 'DELETE' } },
      isBase64Encoded: false,
    };
    const request = new LambdaRequest(pipeline, JSON.stringify(event));
    const proxy = (await lastValueFrom(request['intoHttp']())) as HttpProxy<LambdaPipeline>;
    const response = await lastValueFrom(proxy.invoke());
    let body = '';
    for await (const chunk of response.data) body += chunk;
    return { status: response.status, body };
  };

  it("answers with the command's exit message", async () => {
    await expect(respond({ code: 139, signal: 'SIGSEGV', message: MESSAGE })).resolves.toEqual({
      status: 500,
      body: MESSAGE,
    });
  });

  it("fails a cron request with the command's exit message, for the log and the invocation error", async () => {
    const line = `*/15 * * * * DELETE http://127.0.0.1:${port}/tunnel`;
    const environment = new Environment(new Logger());
    environment.routes.withCrontab([line]);
    setTimeout(() => environment['_commandExit'].next({ code: 139, signal: 'SIGSEGV', message: MESSAGE }), 100);
    const pipeline = new LambdaPipeline(environment);
    const request = new LambdaRequest(
      pipeline,
      JSON.stringify({ apiVersion: 'rowdy.run/v1alpha1', kind: 'Cron', spec: { line } })
    );
    const proxy = (await lastValueFrom(request['intoHttp']())) as HttpProxy<LambdaPipeline>;
    const response = await lastValueFrom(proxy.into());
    await expect(lastValueFrom(response)).rejects.toThrow(
      `Cron request to http://127.0.0.1:${port}/tunnel failed with status 500: ${MESSAGE}`
    );
  });

  it('answers with the connection error when the command is still running', async () => {
    const { status, body } = await respond();
    expect(status).toBe(500);
    expect(body).toMatch(/socket hang up|ECONNRESET/);
  });
});

describe('upstream that never listens', () => {
  let port: number;

  // A port nothing listens on: taken, then released.
  beforeAll(async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  });

  const environmentFor = (exit: ShellExit, delayMs?: number): Environment => {
    const environment = new Environment(new Logger());
    environment['_routes'] = Routes.fromSchema({ default: `http://127.0.0.1:${port}/` });
    if (delayMs === undefined) {
      environment['_commandExit'].next(exit);
    } else {
      setTimeout(() => environment['_commandExit'].next(exit), delayMs);
    }
    return environment;
  };

  const respond = async (environment: Environment): Promise<{ status: number; body: string; ms: number }> => {
    const started = Date.now();
    const pipeline = new LambdaPipeline(environment);
    const event = {
      version: '2.0',
      routeKey: '$default',
      rawPath: '/',
      rawQueryString: '',
      headers: { host: 'example.com' },
      requestContext: { http: { method: 'GET' } },
      isBase64Encoded: false,
    };
    const request = new LambdaRequest(pipeline, JSON.stringify(event));
    const proxy = (await lastValueFrom(request['intoHttp']())) as HttpProxy<LambdaPipeline>;
    const response = await lastValueFrom(proxy.invoke());
    let body = '';
    for await (const chunk of response.data) body += chunk;
    return { status: response.status, body, ms: Date.now() - started };
  };

  it('answers as soon as the command exits, instead of waiting for it to listen', async () => {
    const { status, body, ms } = await respond(environmentFor({ code: 1 }, 300));
    expect(status).toBe(500);
    expect(body).toBe(`The command exited with code 1 before http://127.0.0.1:${port} answered`);
    expect(ms).toBeLessThan(2000);
  });

  it("answers a request that arrives after the command already exited, with the command's exit message", async () => {
    const { status, body, ms } = await respond(environmentFor({ code: 139, signal: 'SIGSEGV', message: 'killed' }));
    expect(status).toBe(500);
    expect(body).toBe('killed');
    expect(ms).toBeLessThan(1000);
  });

  it('fails a cron request the same way, as an invocation error', async () => {
    const line = `*/15 * * * * GET http://127.0.0.1:${port}/`;
    const environment = environmentFor({ code: 1 }, 300);
    environment.routes.withCrontab([line]);
    const pipeline = new LambdaPipeline(environment);
    const request = new LambdaRequest(
      pipeline,
      JSON.stringify({ apiVersion: 'rowdy.run/v1alpha1', kind: 'Cron', spec: { line } })
    );
    const proxy = (await lastValueFrom(request['intoHttp']())) as HttpProxy<LambdaPipeline>;
    const response = await lastValueFrom(proxy.into());
    await expect(lastValueFrom(response)).rejects.toThrow(
      `failed with status 500: The command exited with code 1 before http://127.0.0.1:${port} answered`
    );
  });
});
