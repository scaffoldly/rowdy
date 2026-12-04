import { Logger } from '@scaffoldly/rowdy';
import { CdkInstrumentation } from '../src/log';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { context } from '@opentelemetry/api';
import {
  CommandFinished,
  Exec,
  SandboxFactory,
  RowdyInstrumentation,
  RuntimeContext,
  WithRuntime,
  Sandbox,
  ISandboxCompute,
  SandboxLookup,
  SandboxMetadata,
  SandboxOptions,
  ISandboxRuntime,
  AwsCredentials,
} from '@scaffoldly/rowdy/sandbox';
import { AxiosError, AxiosHeaders, InternalAxiosRequestConfig } from 'axios';
import { InvokeWithResponseStreamResponseEvent, LambdaClient } from '@aws-sdk/client-lambda';
import { EMPTY, from, lastValueFrom, map, NEVER, Observable, of, Subject, throwError, timer, toArray } from 'rxjs';
import { PassThrough } from 'stream';
import { inspect } from 'util';
import { ROWDY_LAYERS } from '../src/api/internal/layers';
import { IAMClient } from '@aws-sdk/client-iam';
import { LambdaCompute, LambdaRuntime } from '../src/aws/lambda/compute';
import { AwsRegistry } from '../src/aws/registry';
import { LambdaFunction } from '../src/aws/lambda/index';
import { MicrovmCompute, MicrovmRuntime } from '../src/aws/microvm/compute';
import { LambdaImageService } from '../src/aws/lambda/image';
import { SandboxEnvironment } from '../src/sandbox/internal/environment';
import { Credentials } from '../src/aws/credentials';
import { LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { ExecFinished, ExecFrame } from '../src/api/types';
import { CmdId, execOf, toAsyncIterable } from '../src/aws/exec';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { S3Client } from '@aws-sdk/client-s3';
import { SandboxError } from '../src/sandbox/internal/compute';
import { SandboxUrlImpl } from '../src/sandbox/internal/url';
import { SandboxUrl } from '../src/sandbox';
import { EXEC_STREAM, execFrame } from '../src/proxy/shell';
import { computeHash, SandboxImpl } from '../src/sandbox/internal/sandbox';

const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:sandbox-box';
const FUNCTION_NAME = 'sandbox-box';

const lambdaOf = (sandbox: SandboxImpl): LambdaFunction => (sandbox['compute'] as LambdaCompute)['lambda']!;

type Event = InvokeWithResponseStreamResponseEvent;

const payload = (Payload: Buffer): Event => ({ PayloadChunk: { Payload } });

async function* stream(...events: Event[]): AsyncGenerator<Event> {
  yield* events;
}

// Compiled, not called: ts-jest fails the suite if the types drift from these shapes.
const _shapes = async (sandbox: Sandbox): Promise<void> => {
  const finished: CommandFinished = await sandbox.runCommand('echo', ['hello world']);
  const _exitCode: number = finished.exitCode;
  const _output: string = await finished.stdout();
  // As JSON, its times are ISO strings.
  const _started: string | undefined = sandbox.toJSON().startedAt;
};

const _options: SandboxOptions[] = [
  { memory: 1024 },
  { runtime: 'aws.lambda', memory: 2048 },
  { runtime: 'aws.microvm', memory: 16384 },
  // @ts-expect-error A sandbox's memory is one of SANDBOX_MEMORY's sizes.
  { memory: 600 },
  // @ts-expect-error On every runtime.
  { runtime: 'aws.lambda', memory: 600 },
];

// A runtime of the caller's own is typed by its R; rowdy's Sandbox takes only rowdy's runtimes.
type Firecracker = { credentials?: () => Promise<{ socket: string }>; kernel?: string };
const _custom = async (
  local: SandboxFactory<{ 'local.firecracker': Firecracker }>,
  firecracker: ISandboxRuntime<'local.firecracker', Firecracker>
): Promise<void> => {
  const options: SandboxOptions<'local.firecracker'> & Firecracker = { runtime: 'local.firecracker', memory: 1024 };
  const sandbox = await local.create(options);
  const _runtime: 'local.firecracker' = sandbox.runtime;
  const _stopped: SandboxMetadata<'local.firecracker'> = await sandbox.stop();
  const _listed: 'local.firecracker' = (await local.list()).sandboxes[0]!.runtime;
  // @ts-expect-error A custom factory takes only its own runtime.
  await local.create({ runtime: 'aws.lambda' });
  // @ts-expect-error rowdy's Sandbox runs another runtime only when it's given the runtime itself.
  await Sandbox.create({ runtime: 'local.firecracker' });
  const _passed: 'local.firecracker' = (
    await Sandbox.create({ runtime: firecracker, memory: 1024, credentials: async () => ({ socket: '/run/fc.sock' }) })
  ).runtime;
  // @ts-expect-error Its credentials are what its runtime takes.
  await Sandbox.create({ runtime: firecracker, credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 's' }) });
  await Sandbox.create({ runtime: firecracker, kernel: 'vmlinux' });
  await local.create({ runtime: 'local.firecracker', kernel: 'vmlinux' });
  // @ts-expect-error What a runtime adds is that runtime's alone.
  await Sandbox.create({ runtime: 'aws.lambda', kernel: 'vmlinux' });
  const _found: 'local.firecracker' = (await Sandbox.get({ name: 'box', runtime: firecracker })).runtime;
  const lookup: WithRuntime<SandboxLookup<'local.firecracker'>, 'local.firecracker', Firecracker> = {
    name: 'box',
    runtime: firecracker,
  };
  const _byVariable: 'local.firecracker' = (await Sandbox.get(lookup)).runtime;
  const _all: 'local.firecracker' = (await Sandbox.list({ runtime: firecracker })).sandboxes[0]!.runtime;
  const _gone: SandboxMetadata<'local.firecracker'> | undefined = await Sandbox.delete({
    name: 'box',
    runtime: firecracker,
  });
  const _rowdy: SandboxFactory = Sandbox;
  const _default: 'aws.lambda' | 'aws.microvm' = (await Sandbox.create()).runtime;
};

const missing = (): Observable<never> =>
  throwError(() => Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' }));

// The default options as they were hashed before compute joined them.
const UNHASHED =
  '{"image":"scaffoldly/sandbox","timeout":900000,"memory":512,"env":[["HOME","/tmp"],["XDG_CACHE_HOME","/tmp/.cache"],["XDG_CONFIG_HOME","/tmp/.config"],["XDG_DATA_HOME","/tmp/.local/share"],["XDG_STATE_HOME","/tmp/.local/state"]]}';

describe('sandbox', () => {
  const deployed = (): Observable<LambdaFunction> => of(LambdaFunction.prototype);
  let observe: jest.SpyInstance<Observable<LambdaFunction>>;

  beforeEach(() => {
    observe = jest.spyOn(LambdaFunction.prototype, 'observe').mockImplementation(deployed);
    // A get looks a name up on every runtime, and one a test doesn't set up hasn't got it.
    jest.spyOn(MicrovmCompute.prototype, 'lookup').mockImplementation(() => lastValueFrom(missing()));
    jest.spyOn(LambdaFunction.prototype, 'withArn').mockImplementation(missing);
    // Where a build is, as AWS would say for one that's done.
    [MicrovmCompute, LambdaCompute].forEach((compute) =>
      jest
        .spyOn(compute.prototype, 'metadata')
        .mockResolvedValue({ name: 'box', runtime: 'aws.microvm', meta: {}, status: 'running' })
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('create', () => {
    it('deploys once, then resolves to the sandbox', async () => {
      const deploy = new Subject<LambdaFunction>();
      observe.mockReturnValue(deploy);
      let resolved = false;

      const created = SandboxImpl.create({ runtime: 'aws.lambda' }).then((sandbox) => {
        resolved = true;
        return sandbox;
      });
      // The deployer loads on demand, so its deploy starts a few ticks later.
      while (!observe.mock.calls.length) await new Promise((resolve) => setTimeout(resolve, 0));
      deploy.next(LambdaFunction.prototype);
      await Promise.resolve();
      expect(resolved).toBe(false);

      deploy.complete();

      expect(await created).toBeInstanceOf(SandboxImpl);
      expect(observe).toHaveBeenCalledTimes(1);
    });

    it("adds rowdy's layer", async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

      expect(lambdaOf(sandbox).imageService['_layersFrom']).toEqual([ROWDY_LAYERS]);
    });

    it("adds the options' layers after rowdy's", async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda', layersFrom: ['tunneld/tunneld:latest'] });

      expect(lambdaOf(sandbox).imageService['_layersFrom']).toEqual([ROWDY_LAYERS, 'tunneld/tunneld:latest']);
    });

    it('gives different layers a different name, and no layers the name it had before', async () => {
      const name = jest.spyOn(LambdaFunction.prototype, 'withName');

      await SandboxImpl.create({ runtime: 'aws.lambda' });
      await SandboxImpl.create({ runtime: 'aws.lambda', layersFrom: [] });
      await SandboxImpl.create({ runtime: 'aws.lambda', layersFrom: ['tunneld/tunneld:latest'] });

      const [none, empty, layered] = name.mock.calls.map(([each]) => each);
      expect(empty).toBe(none);
      expect(layered).not.toBe(none);
    });

    it.each([
      ['no options', undefined],
      ['an undefined image', { image: undefined }],
    ])('defaults to the sandbox image with %s', async (_, options) => {
      const image = jest.spyOn(LambdaFunction.prototype, 'withImage');

      await SandboxImpl.create({ runtime: 'aws.lambda', ...options } as SandboxOptions);

      expect(image).toHaveBeenCalledWith('scaffoldly/sandbox');
    });

    it('runs a microvm on its own compute', async () => {
      const create = jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });

      const sandbox = await SandboxImpl.create();

      expect(sandbox['compute']).toBeInstanceOf(MicrovmCompute);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'scaffoldly/sandbox', memory: 512, env: {} }),
        expect.any(AbortSignal)
      );
      expect(observe).not.toHaveBeenCalled();
    });

    it('holds a microvm to its own limits, before anything reaches AWS', async () => {
      const create = jest.spyOn(MicrovmCompute.prototype, 'create');

      await expect(SandboxImpl.create({ runtime: 'aws.microvm', memory: 600 as never })).rejects.toThrow(
        'memory must be one of'
      );
      expect(create).not.toHaveBeenCalled();
    });

    it('gives the same options a different name on each compute', async () => {
      const name = jest.fn();
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute, spec) {
        name(spec.name);
        return Promise.resolve(this);
      });
      const lambda = jest.spyOn(LambdaFunction.prototype, 'withName');

      await SandboxImpl.create({ runtime: 'aws.lambda' });
      await SandboxImpl.create({ runtime: 'aws.microvm' });

      expect(name.mock.calls[0]?.[0]).not.toEqual(lambda.mock.calls[0]?.[0]);
    });

    it('hashes the compute', async () => {
      const name = jest.spyOn(LambdaFunction.prototype, 'withName');

      await SandboxImpl.create({ runtime: 'aws.lambda' });
      await SandboxImpl.create({ runtime: 'aws.lambda' });

      expect(name.mock.calls[0]).toEqual(name.mock.calls[1]);
      expect(name.mock.calls[0]).not.toEqual([`sandbox-${computeHash(UNHASHED)}`]);
    });

    it('gives different meta a different name, and no meta the name it had before', async () => {
      const name = jest.spyOn(LambdaFunction.prototype, 'withName');
      const tag = jest.spyOn(LambdaFunction.prototype, 'withTag');

      await SandboxImpl.create({ runtime: 'aws.lambda' });
      await SandboxImpl.create({ runtime: 'aws.lambda', meta: {} });
      await SandboxImpl.create({ runtime: 'aws.lambda', meta: { sub: 'github:1' } });
      await SandboxImpl.create({ runtime: 'aws.lambda', meta: { sub: 'github:2' } });

      const [none, empty, one, two] = name.mock.calls.map(([each]) => each);
      expect(empty).toBe(none);
      expect(new Set([none, one, two]).size).toBe(3);
      expect(tag).toHaveBeenCalledWith('run.rowdy.meta.sub', 'github:1');
    });

    it('refuses meta AWS would not tag, before anything reaches AWS', async () => {
      const name = jest.spyOn(LambdaFunction.prototype, 'withName');

      await expect(SandboxImpl.create({ runtime: 'aws.lambda', meta: { 'a/b': 'x' } })).rejects.toThrow(
        'meta must be what AWS takes in a tag'
      );
      expect(name).not.toHaveBeenCalled();
    });

    it('deploys a sandbox, marked so it may exec', async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

      expect(lambdaOf(sandbox).isSandbox()).toBe(true);
      expect(lambdaOf(sandbox)['Environment'].value.ROWDY_SANDBOX).toBe('true');
    });

    it("drops the image's command", async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

      expect(lambdaOf(sandbox)['Command'].value).toEqual([]);
    });

    it('applies its timeout in seconds', async () => {
      const timeout = jest.spyOn(LambdaFunction.prototype, 'withTimeout');

      await SandboxImpl.create({ runtime: 'aws.lambda', timeout: 60_000 });

      expect(timeout).toHaveBeenCalledWith(60);
    });

    it('defaults to the 15 minute timeout', async () => {
      const timeout = jest.spyOn(LambdaFunction.prototype, 'withTimeout');

      await SandboxImpl.create({ runtime: 'aws.lambda' });

      expect(timeout).toHaveBeenCalledWith(900);
    });

    it.each([
      [undefined, /^sandbox-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ image: 'python:3.14' }, /^sandbox-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ name: '' }, /^sandbox-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ image: 'ghcr.io/acme/app:v1', name: 'box' }, /^sandbox-box-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ name: 'sandbox-box' }, /^sandbox-box-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ name: 'sandbox' }, /^sandbox-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ name: 'acme/My App_1' }, /^sandbox-acme-My-App-1-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ name: '--box--' }, /^sandbox-box-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ name: 'sandboxes' }, /^sandbox-sandboxes-[bcdfghjklmnpqrstvwxz2456789]{1,10}$/],
      [{ name: 'a'.repeat(100) }, new RegExp(`^sandbox-${'a'.repeat(45)}-[bcdfghjklmnpqrstvwxz2456789]{1,10}$`)],
    ])('names %j %s', async (options, expected) => {
      const name = jest.spyOn(LambdaFunction.prototype, 'withName');

      await SandboxImpl.create({ runtime: 'aws.lambda', ...options } as SandboxOptions);

      expect(name).toHaveBeenCalledWith(expect.stringMatching(expected));
    });

    it.each([
      ['', '65bb57b6b5'],
      ['a', '7d6b446664'],
      ['foobar', '7658c79c64'],
      ['{"image":"e2bdev/base","timeout":900000,"memory":512,"env":[]}', '5d7cf9cbb'],
    ])("matches Kubernetes' ComputeHash for %j", (template, expected) => {
      expect(computeHash(template)).toBe(expected);
    });

    describe('suffix', () => {
      const named = async (options?: SandboxOptions): Promise<string> => {
        const name = jest.spyOn(LambdaFunction.prototype, 'withName');
        await SandboxImpl.create({ runtime: 'aws.lambda', ...options } as SandboxOptions);
        const generated = name.mock.calls[name.mock.calls.length - 1]![0];
        name.mockRestore();
        return generated;
      };

      it('hashes the resolved config as its pod template', async () => {
        expect(await named()).toBe('sandbox-bc889d8b9');
      });

      it('is the same for the same options', async () => {
        expect(await named({ memory: 1024 })).toBe(await named({ memory: 1024 }));
      });

      it('resolves defaults first', async () => {
        expect(await named()).toBe(
          await named({ image: 'scaffoldly/sandbox', memory: 512, timeout: 900_000, env: {} })
        );
      });

      it.each<[string, SandboxOptions]>([
        ['image', { image: 'python:3.14' }],
        ['memory', { memory: 1024 }],
        ['timeout', { timeout: 60_000 }],
        ['env', { env: { FOO: 'bar' } }],
      ])('changes with %s', async (_, options) => {
        expect(await named(options)).not.toBe(await named());
      });

      it('ignores the order of env', async () => {
        expect(await named({ env: { A: '1', B: '2' } })).toBe(await named({ env: { B: '2', A: '1' } }));
      });

      it('ignores logLevel and signal, which do not reach the function', async () => {
        const options: SandboxOptions = { logLevel: 'warn', signal: new AbortController().signal };

        expect(await named(options)).toBe(await named());
      });

      it('leaves the suffix to the options, not the name', async () => {
        const [box, bag] = [await named({ name: 'box' }), await named({ name: 'bag' })];

        expect(box.replace('sandbox-box-', '')).toBe(bag.replace('sandbox-bag-', ''));
      });
    });

    it('keeps a sandbox off the function of an unnamed deploy', async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });
      const { value } = lambdaOf(sandbox)['Image'];

      expect(LambdaFunction.roleName(value.normalized, lambdaOf(sandbox)['Name'].value)).not.toBe(
        LambdaFunction.roleName(value.normalized)
      );
    });

    it('rejects an invalid image before deploying', async () => {
      await expect(SandboxImpl.create({ runtime: 'aws.lambda', image: 'acme/' })).rejects.toThrow(
        'Unable to normalize'
      );

      expect(observe).not.toHaveBeenCalled();
    });

    it('applies its options to the function', async () => {
      const image = jest.spyOn(LambdaFunction.prototype, 'withImage');
      const name = jest.spyOn(LambdaFunction.prototype, 'withName');
      const memory = jest.spyOn(LambdaFunction.prototype, 'withMemory');
      const env = jest.spyOn(LambdaFunction.prototype, 'withEnvironment');

      await SandboxImpl.create({
        runtime: 'aws.lambda',
        image: 'busybox',
        name: 'box',
        memory: 512,
        env: { FOO: 'bar' },
      });

      expect(image).toHaveBeenCalledWith('busybox');
      expect(name).toHaveBeenCalledWith(expect.stringMatching(/^sandbox-box-/));
      expect(memory).toHaveBeenCalledWith(512);
      expect(env).toHaveBeenCalledWith('FOO', 'bar');
    });

    it.each([
      ['a timeout under 1 second', { timeout: 999 }],
      ['a timeout over 15 minutes', { timeout: 900_001 }],
      ['a timeout of partial seconds', { timeout: 1500 }],
      ['a timeout that is not a number', { timeout: NaN }],
      ['memory under 128 MB', { memory: 127 }],
      ['memory over 10240 MB', { memory: 10241 }],
      ['memory of partial MB', { memory: 512.5 }],
    ])('rejects %s before deploying', async (_, options) => {
      await expect(SandboxImpl.create({ runtime: 'aws.lambda', ...options } as SandboxOptions)).rejects.toThrow(
        RangeError
      );

      expect(observe).not.toHaveBeenCalled();
    });

    it.each([[{ timeout: 1000, memory: 128 }], [{ timeout: 900_000, memory: 10240 }]])(
      'accepts the limits %j',
      async (options) => {
        await expect(
          SandboxImpl.create({ runtime: 'aws.lambda', ...options } as SandboxOptions)
        ).resolves.toBeInstanceOf(SandboxImpl);
      }
    );

    it('keeps HOME and the XDG directories under /tmp, apart', async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

      expect(lambdaOf(sandbox)['Environment'].value).toMatchObject({
        HOME: '/tmp',
        XDG_CACHE_HOME: '/tmp/.cache',
        XDG_CONFIG_HOME: '/tmp/.config',
        XDG_DATA_HOME: '/tmp/.local/share',
        XDG_STATE_HOME: '/tmp/.local/state',
      });
    });

    it('lets env override the defaults', async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda', env: { HOME: '/mnt', FOO: 'bar' } });

      expect(lambdaOf(sandbox)['Environment'].value).toMatchObject({
        HOME: '/mnt',
        FOO: 'bar',
        XDG_DATA_HOME: '/tmp/.local/share',
      });
    });

    it('reduces an http failure to its method, url and status', async () => {
      const config: InternalAxiosRequestConfig = {
        headers: new AxiosHeaders({ Authorization: 'Bearer secret' }),
        method: 'get',
        url: 'https://mirror.gcr.io/v2/e2bdev/base/blobs/sha256:abc',
      };
      const response = { status: 404, statusText: '', data: '', headers: {}, config };
      observe.mockReturnValue(throwError(() => new AxiosError('failed', 'ERR_BAD_REQUEST', config, null, response)));

      const error = await SandboxImpl.create({ runtime: 'aws.lambda' }).catch((e) => e);

      expect(error).not.toBeInstanceOf(AxiosError);
      expect(error.message).toBe('GET https://mirror.gcr.io/v2/e2bdev/base/blobs/sha256:abc: 404');
    });

    it('keeps what failed when an http request gets no response', async () => {
      const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders(), method: 'get', url: 'https://x/v2/' };
      observe.mockReturnValue(throwError(() => new AxiosError('Too many subrequests.', 'ERR_NETWORK', config)));

      const error = await SandboxImpl.create({ runtime: 'aws.lambda' }).catch((e) => e);

      expect(error.message).toBe('GET https://x/v2/: Too many subrequests.');
    });

    it('aborts its environment when the deploy fails', async () => {
      const error = new Error('Region is missing');
      const abort = jest.spyOn(AbortController.prototype, 'abort');
      observe.mockReturnValue(throwError(() => error));

      await expect(SandboxImpl.create({ runtime: 'aws.lambda' })).rejects.toBe(error);

      expect(abort).toHaveBeenCalledWith(error);
    });

    describe('log level', () => {
      const { ROWDY_LOG_LEVEL } = process.env;

      beforeEach(() => {
        delete process.env.ROWDY_LOG_LEVEL;
        new Logger().withLevel(undefined);
      });

      afterEach(() => {
        delete process.env.ROWDY_DEBUG;
        if (ROWDY_LOG_LEVEL === undefined) {
          delete process.env.ROWDY_LOG_LEVEL;
        } else {
          process.env.ROWDY_LOG_LEVEL = ROWDY_LOG_LEVEL;
        }
        new Logger().withLevel(undefined);
      });

      it('is info by default, as its traces are', async () => {
        const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

        expect(sandbox['environment'].log.level).toBe('info');
      });

      it("is each sandbox's own, and never the process's", async () => {
        const quiet = await SandboxImpl.create({ runtime: 'aws.lambda', logLevel: 'error' });
        const loud = await SandboxImpl.create({ runtime: 'aws.lambda', logLevel: 'debug' });

        expect(quiet['environment'].log.level).toBe('error');
        expect(quiet['environment'].log.child('client').level).toBe('error');
        expect(loud['environment'].log.level).toBe('debug');
        expect(new Logger().level).toBe('info');
      });

      it('takes logLevel on get too, for a process that never creates', async () => {
        jest.spyOn(LambdaCompute.prototype, 'lookup').mockImplementation(function (this: LambdaCompute) {
          return Promise.resolve(this);
        });

        const sandbox = await SandboxImpl.get({ name: FUNCTION_NAME, logLevel: 'error' });

        expect(sandbox['environment'].log.level).toBe('error');
      });

      it('takes logLevel over ROWDY_LOG_LEVEL', async () => {
        process.env.ROWDY_LOG_LEVEL = 'trace';

        const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda', logLevel: 'error' });

        expect(sandbox['environment'].log.level).toBe('error');
      });

      it('follows ROWDY_LOG_LEVEL', async () => {
        process.env.ROWDY_LOG_LEVEL = 'info';

        const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

        expect(sandbox['environment'].log.level).toBe('info');
      });

      it('follows ROWDY_DEBUG', async () => {
        process.env.ROWDY_DEBUG = 'true';

        const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

        expect(sandbox['environment'].log.level).toBe('debug');
      });

      it('leaves stdout to the host: by default a sandbox writes to stderr', async () => {
        const info = jest.spyOn(console, 'info').mockImplementation(() => {});
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});

        const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda', logLevel: 'info' });
        sandbox['environment'].log.info('hello');

        expect(info).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(expect.stringMatching(/INFO .*Hello/));
      });

      it('logs to its loggerProvider, at its level', async () => {
        const emit = jest.fn();
        const getLogger = jest.fn((_name: string) => ({ emit, enabled: () => true }));

        const sandbox = await SandboxImpl.create({
          runtime: 'aws.lambda',
          loggerProvider: { getLogger },
          logLevel: 'info',
        });
        sandbox['environment'].log.info('hello');
        sandbox['environment'].log.debug('hidden');
        // A loggerProvider is kept for the process: later tests are back on stderr.
        CdkInstrumentation.create({ loggerProvider: 'stderr' });

        expect(getLogger.mock.calls.map(([name]) => name)).toContain('@scaffoldly/rowdy');
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.stringMatching(/hello/i),
            attributes: expect.objectContaining({ component: 'sandbox' }),
          })
        );
        expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringMatching(/hidden/i) }));
      });

      it("never logs a secret's value, even at trace", async () => {
        const emit = jest.fn();
        const sandbox = await SandboxImpl.create({
          runtime: 'aws.lambda',
          loggerProvider: { getLogger: () => ({ emit, enabled: () => true }) },
          logLevel: 'trace',
        });
        const { compute } = sandbox as unknown as { compute: ISandboxCompute };

        await sandbox.putSecret('TOKEN', 'hunter2').catch(() => undefined);
        await compute.putSecret('TOKEN', 'hunter2').catch(() => undefined);
        await sandbox.putSecret('GONE', null).catch(() => undefined);
        await new Promise(setImmediate);
        CdkInstrumentation.create({ loggerProvider: 'stderr' });

        const records = JSON.stringify(emit.mock.calls);
        expect(records).toContain('putSecret');
        expect(records).toContain('(7 chars)');
        expect(records).toContain('[deleted]');
        expect(records).not.toContain('hunter2');
      });

      it("logs to console.error with loggerProvider 'stderr'", async () => {
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});

        const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda', loggerProvider: 'stderr', logLevel: 'info' });
        sandbox['environment'].log.info('hello');

        expect(error).toHaveBeenCalledWith(expect.stringMatching(/hello/i));
      });

      it('traces nothing of a call to the process, whatever its level', async () => {
        process.env.ROWDY_LOG_LEVEL = 'trace';
        const info = jest.spyOn(console, 'info').mockImplementation(() => {});
        const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
        const write = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

        await SandboxImpl.create({ runtime: 'aws.lambda' });

        const written = [...write.mock.calls, ...info.mock.calls, ...debug.mock.calls].map(String).join('\n');
        expect(written).not.toContain('SandboxImpl.create');
      });
    });

    it('rejects when the deploy fails', async () => {
      observe.mockReturnValue(throwError(() => new Error('AccessDenied')));

      await expect(SandboxImpl.create({ runtime: 'aws.lambda' })).rejects.toThrow('AccessDenied');
    });

    it('rejects with the reason and stops the deploy when aborted', async () => {
      let stopped = false;
      observe.mockReturnValue(
        new Observable<LambdaFunction>(() => () => {
          stopped = true;
        })
      );
      const controller = new AbortController();

      const created = SandboxImpl.create({ runtime: 'aws.lambda', signal: controller.signal });
      // The deployer loads on demand, so its deploy starts a few ticks later.
      while (!observe.mock.calls.length) await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort('stop');

      await expect(created).rejects.toBe('stop');
      expect(stopped).toBe(true);
    });

    it('does not deploy when already aborted', async () => {
      observe.mockReturnValue(NEVER);

      await expect(SandboxImpl.create({ runtime: 'aws.lambda', signal: AbortSignal.abort('stop') })).rejects.toBe(
        'stop'
      );
      expect(observe).not.toHaveBeenCalled();
    });
  });

  it('runs the documented example', async () => {
    const send = jest.spyOn(LambdaClient.prototype, 'send');
    send.mockImplementation(() =>
      Promise.resolve({
        $metadata: { requestId: 'req' },
        EventStream: stream(payload(execFrame(EXEC_STREAM.EXIT, Buffer.from('{"code":0}')))),
      })
    );
    observe.mockImplementation(function (this: LambdaFunction) {
      this.State.FunctionArn = FUNCTION_ARN;
      return of(this);
    });

    const sandbox = await Sandbox.create({ runtime: 'aws.lambda', timeout: 15 * 60 * 1000 });
    const finished = await sandbox.runCommand({
      cmd: 'echo',
      args: ['hello world'],
      stdout: process.stdout,
      stderr: process.stderr,
    });

    expect(finished.exitCode).toBe(0);
  });

  describe("the sandbox's signal", () => {
    const microvm = (signal: AbortSignal): Promise<Sandbox> => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'exec').mockReturnValue(lastValueFrom(NEVER));
      return Sandbox.create({ runtime: 'aws.microvm', signal });
    };

    it('aborts a command on a microvm', async () => {
      const controller = new AbortController();
      const sandbox = await microvm(controller.signal);
      const command = sandbox.runCommand('sleep', ['60']);

      controller.abort('bye');

      await expect(command).rejects.toBe('bye');
    });

    it('aborts a command with its own signal as well', async () => {
      const controller = new AbortController();
      const sandbox = await microvm(controller.signal);
      const command = sandbox.runCommand({ cmd: 'sleep', signal: new AbortController().signal });

      controller.abort('bye');

      await expect(command).rejects.toBe('bye');
    });

    it("leaves the sandbox alone when only a command's signal aborts", async () => {
      const controller = new AbortController();
      const sandbox = (await microvm(new AbortController().signal)) as SandboxImpl;
      const command = sandbox.runCommand({ cmd: 'sleep', signal: controller.signal });

      controller.abort('bye');

      await expect(command).rejects.toBe('bye');
      expect(sandbox['environment'].signal.aborted).toBe(false);
    });

    it('rejects a command on a sandbox already aborted', async () => {
      const controller = new AbortController();
      const sandbox = await microvm(controller.signal);
      controller.abort('bye');

      await expect(sandbox.runCommand('sleep', ['60'])).rejects.toBe('bye');
    });

    describe('stopping', () => {
      let stop: jest.SpyInstance;

      beforeEach(() => {
        stop = jest.spyOn(MicrovmCompute.prototype, 'stop').mockImplementation(function (this: MicrovmCompute) {
          return Promise.resolve(this);
        });
      });

      it('stops a microvm sandbox', async () => {
        const controller = new AbortController();
        await microvm(controller.signal);

        controller.abort('bye');

        expect(stop).toHaveBeenCalledTimes(1);
      });

      it('stops one reached by get', async () => {
        jest.spyOn(MicrovmCompute.prototype, 'lookup').mockImplementation(function (this: MicrovmCompute) {
          return Promise.resolve(this);
        });
        const controller = new AbortController();
        await Sandbox.get({
          name: 'sandbox-box',
          signal: controller.signal,
        });

        controller.abort('bye');

        expect(stop).toHaveBeenCalledTimes(1);
      });

      it('stops once, with one signal on the sandbox and its command', async () => {
        const controller = new AbortController();
        const sandbox = await microvm(controller.signal);
        const command = sandbox.runCommand({ cmd: 'sleep', signal: controller.signal });

        controller.abort('bye');

        await expect(command).rejects.toBe('bye');
        expect(stop).toHaveBeenCalledTimes(1);
      });

      it("doesn't stop for a command's own signal", async () => {
        const controller = new AbortController();
        const sandbox = await microvm(new AbortController().signal);
        const command = sandbox.runCommand({ cmd: 'sleep', signal: controller.signal });

        controller.abort('bye');

        await expect(command).rejects.toBe('bye');
        expect(stop).not.toHaveBeenCalled();
      });

      it('has nothing to stop when aborted during create', async () => {
        const deploy = new Subject<never>();
        jest.spyOn(MicrovmCompute.prototype, 'create').mockReturnValue(lastValueFrom(deploy));
        const controller = new AbortController();
        const created = Sandbox.create({ runtime: 'aws.microvm', signal: controller.signal });
        await Promise.resolve();

        controller.abort('bye');

        await expect(created).rejects.toBe('bye');
        expect(stop).not.toHaveBeenCalled();
      });

      it('survives a stop that fails', async () => {
        stop.mockRejectedValue(new Error('nope'));
        const controller = new AbortController();
        await microvm(controller.signal);

        controller.abort('bye');
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(stop).toHaveBeenCalledTimes(1);
      });

      it("leaves lambda, which can't stop", async () => {
        const controller = new AbortController();
        await Sandbox.create({ runtime: 'aws.lambda', signal: controller.signal });

        expect(() => controller.abort('bye')).not.toThrow();
        expect(stop).not.toHaveBeenCalled();
      });
    });

    it('aborts a command on lambda', async () => {
      jest.spyOn(LambdaFunction.prototype, 'exec').mockReturnValue(NEVER);
      const controller = new AbortController();
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda', signal: controller.signal });
      const command = sandbox.runCommand('sleep', ['60']);

      controller.abort('bye');

      await expect(command).rejects.toBe('bye');
    });
  });

  describe('ctrl+c during a command', () => {
    const listeners = process.listeners('SIGINT');
    let kill: jest.SpyInstance;
    let stop: jest.SpyInstance;

    const microvm = async (): Promise<Sandbox> => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'exec').mockReturnValue(lastValueFrom(NEVER));
      return Sandbox.create({ runtime: 'aws.microvm' });
    };

    const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

    beforeEach(() => {
      process.removeAllListeners('SIGINT');
      kill = jest.spyOn(process, 'kill').mockReturnValue(true);
      stop = jest.spyOn(MicrovmCompute.prototype, 'stop').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
    });

    afterEach(() => {
      process.removeAllListeners('SIGINT');
      listeners.forEach((listener) => process.on('SIGINT', listener));
    });

    it('stops the sandbox, then exits as usual', async () => {
      const sandbox = await microvm();
      void sandbox.runCommand('sleep', ['60']);
      await settled();

      process.emit('SIGINT');
      await settled();

      expect(stop).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    });

    it('still exits when stop fails', async () => {
      stop.mockRejectedValue(new Error('nope'));
      const sandbox = await microvm();
      void sandbox.runCommand('sleep', ['60']);
      await settled();

      process.emit('SIGINT');
      await settled();

      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    });

    it("rejects with the command's own failure", async () => {
      const failed = new Subject<never>();
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'exec').mockReturnValue(lastValueFrom(failed));
      const sandbox = await Sandbox.create({ runtime: 'aws.microvm' });
      const command = sandbox.runCommand('sleep', ['60']);
      await settled();

      process.emit('SIGINT');
      failed.error(new Error('Sandbox stopped'));

      await expect(command).rejects.toThrow('Sandbox stopped');
    });

    it("leaves the exit to a host's own handler", async () => {
      const host = jest.fn();
      const sandbox = await microvm();
      void sandbox.runCommand('sleep', ['60']);
      await settled();
      process.on('SIGINT', host);

      process.emit('SIGINT');
      await settled();

      expect(stop).toHaveBeenCalledTimes(1);
      expect(host).toHaveBeenCalledTimes(1);
      expect(kill).not.toHaveBeenCalled();
    });

    it('lets go after the first, so a second quits', async () => {
      const sandbox = await microvm();
      void sandbox.runCommand('sleep', ['60']);
      await settled();

      process.emit('SIGINT');

      expect(process.listenerCount('SIGINT')).toBe(0);
    });

    it('listens only while a command runs', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      const exec = {
        cmdId: 'c',
        exitCode: 0,
        frames: toAsyncIterable(EMPTY),
        wait: async () => exec,
      } as unknown as ExecFinished;
      jest.spyOn(MicrovmCompute.prototype, 'exec').mockResolvedValue(exec);
      const sandbox = await Sandbox.create({ runtime: 'aws.microvm' });

      expect(process.listenerCount('SIGINT')).toBe(0);
      await sandbox.runCommand('echo', ['hi']);

      expect(process.listenerCount('SIGINT')).toBe(0);
    });

    it("leaves Ctrl+C alone where a sandbox can't stop", async () => {
      jest.spyOn(LambdaFunction.prototype, 'exec').mockReturnValue(NEVER);
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });
      void sandbox.runCommand('sleep', ['60']);
      await settled();

      expect(process.listenerCount('SIGINT')).toBe(0);
    });
  });

  describe('list', () => {
    const IMAGE = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:box-bcdf2';
    const OTHER = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:not-rowdy';
    const DELETED = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:box-deleted';
    const STARTED = new Date('2026-11-07T21:00:00.000Z');

    const functions = (): jest.SpyInstance =>
      jest.spyOn(LambdaClient.prototype, 'send').mockImplementation(((command: { input: { Marker?: string } }) =>
        Promise.resolve(
          command.input.Marker
            ? {
                Functions: [
                  {
                    FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:app',
                    FunctionName: 'app',
                    Environment: { Variables: {} },
                  },
                ],
              }
            : {
                Functions: [
                  {
                    FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:sandbox-ghjk4',
                    FunctionName: 'sandbox-ghjk4',
                    Environment: { Variables: { ROWDY_SANDBOX: 'true' } },
                  },
                ],
                NextMarker: 'next',
              }
        )) as never);

    const microvms = (): jest.SpyInstance =>
      jest.spyOn(LambdaMicrovmsClient.prototype, 'send').mockImplementation(((command: {
        constructor: { name: string };
        input: { Resource?: string };
      }) => {
        switch (command.constructor.name) {
          case 'ListMicrovmsCommand':
            return Promise.resolve({
              items: [
                { microvmId: 'gone', imageArn: IMAGE, state: 'TERMINATED', startedAt: new Date(0) },
                { microvmId: 'up', imageArn: IMAGE, state: 'RUNNING', startedAt: STARTED },
              ],
            });
          case 'ListMicrovmImagesCommand':
            return Promise.resolve({
              items: [
                { imageArn: IMAGE, name: 'box-bcdf2', state: 'CREATED', latestActiveImageVersion: '1' },
                { imageArn: OTHER, name: 'not-rowdy' },
                { imageArn: DELETED, name: 'box-deleted', state: 'DELETING' },
              ],
            });
          default:
            return Promise.reject(new Error(`unexpected ${command.constructor.name}`));
        }
      }) as never);

    // Tag search, with the sandbox images it has: the deleting one's tags linger in it.
    const tagged = (): jest.SpyInstance =>
      jest.spyOn(ResourceGroupsTaggingAPIClient.prototype, 'send').mockImplementation(((command: {
        constructor: { name: string };
      }) =>
        command.constructor.name === 'GetResourcesCommand'
          ? Promise.resolve({
              ResourceTagMappingList: [IMAGE, DELETED].map((ResourceARN) => ({
                ResourceARN,
                Tags: [
                  { Key: 'run.rowdy.aws', Value: 'microvm' },
                  { Key: 'run.rowdy.timeout', Value: '600' },
                  { Key: 'run.rowdy.meta.sub', Value: 'github:1' },
                ],
              })),
            })
          : Promise.reject(new Error(`unexpected ${command.constructor.name}`))) as never);

    const RECORD = {
      microvmId: 'microvm-11111111-2222-3333-4444-555555555555',
      name: 'box-prebuilt',
      meta: { sub: 'github:2' },
      timeout: 300_000,
      imageArn: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:prebuilt',
      imageVersion: '1',
      bucket: 'rowdy-sandboxes-abc',
      startedAt: STARTED.toISOString(),
    };

    // The sandbox bucket, with `records` in it, or none at all.
    const buckets = (records?: object[]): jest.SpyInstance =>
      jest.spyOn(S3Client.prototype, 'send').mockImplementation(((command: {
        constructor: { name: string };
        input: { Key?: string };
      }) => {
        switch (command.constructor.name) {
          case 'ListBucketsCommand':
            return Promise.resolve({ Buckets: records ? [{ Name: 'rowdy-sandboxes-abc' }] : [] });
          case 'GetBucketTaggingCommand':
            return Promise.resolve({ TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] });
          case 'ListObjectsV2Command':
            return Promise.resolve({
              Contents: (records ?? []).map((record) => ({
                Key: `sandboxes/${(record as { microvmId: string }).microvmId}.json`,
              })),
            });
          case 'GetObjectCommand': {
            const record = (records ?? []).find((r) =>
              command.input.Key?.includes((r as { microvmId: string }).microvmId)
            );
            return record
              ? Promise.resolve({ Body: { transformToString: async () => JSON.stringify(record) } })
              : Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
          }
          default:
            return Promise.reject(new Error(`unexpected ${command.constructor.name}`));
        }
      }) as never);

    const region = process.env.AWS_REGION;
    beforeEach(() => {
      process.env.AWS_REGION = 'us-east-1';
      buckets();
      tagged();
    });
    afterEach(() => {
      if (region === undefined) delete process.env.AWS_REGION;
      else process.env.AWS_REGION = region;
    });

    it('finds a sandbox started from a prebuilt image by its record, named for its VM', async () => {
      buckets([RECORD]);
      microvms().mockImplementation(((command: { constructor: { name: string } }) =>
        Promise.resolve(
          command.constructor.name === 'ListMicrovmsCommand'
            ? {
                items: [
                  { microvmId: RECORD.microvmId, imageArn: RECORD.imageArn, state: 'RUNNING', startedAt: STARTED },
                ],
              }
            : { items: [] }
        )) as never);

      const found = await (await Sandbox.list({ runtime: 'aws.microvm', meta: { sub: 'github:2' } })).toArray();

      expect(found).toHaveLength(1);
      expect(found).toMatchObject([
        {
          name: RECORD.microvmId,
          runtime: 'aws.microvm',
          meta: { sub: 'github:2' },
          status: 'running',
          startedAt: STARTED,
          expiresAt: new Date(STARTED.getTime() + 28_800_000),
        },
      ]);
    });

    it("reads only a live VM's record, by its id, and lists no record that has outlived its VM", async () => {
      const ENDED = { ...RECORD, microvmId: 'microvm-99999999-2222-3333-4444-555555555555' };
      const send = buckets([RECORD, ENDED]);
      microvms().mockImplementation(((command: { constructor: { name: string } }) =>
        Promise.resolve(
          command.constructor.name === 'ListMicrovmsCommand'
            ? {
                items: [
                  { microvmId: RECORD.microvmId, imageArn: RECORD.imageArn, state: 'RUNNING', startedAt: STARTED },
                  { microvmId: ENDED.microvmId, imageArn: RECORD.imageArn, state: 'TERMINATED', startedAt: STARTED },
                  { microvmId: 'microvm-not-rowdy', imageArn: RECORD.imageArn, state: 'RUNNING', startedAt: STARTED },
                ],
              }
            : { items: [] }
        )) as never);

      const found = await (await Sandbox.list({ runtime: 'aws.microvm' })).toArray();

      expect(found.map(({ name }) => name)).toEqual([RECORD.microvmId]);
      const sent = send.mock.calls.map(
        ([command]) => command as { constructor: { name: string }; input: { Key?: string } }
      );
      expect(sent.map(({ constructor }) => constructor.name)).not.toContain('ListObjectsV2Command');
      expect(
        sent.filter(({ constructor }) => constructor.name === 'GetObjectCommand').map(({ input }) => input.Key)
      ).toEqual([`sandboxes/${RECORD.microvmId}.json`, 'sandboxes/microvm-not-rowdy.json']);
    });

    it("reads no record for a VM on a sandbox's own image", async () => {
      const send = buckets([RECORD]);
      microvms();

      await Sandbox.list({ runtime: 'aws.microvm' });

      expect(send.mock.calls.map(([command]) => (command as object).constructor.name)).not.toContain(
        'GetObjectCommand'
      );
    });

    it('says a suspended VM is suspended', async () => {
      buckets([RECORD]);
      microvms().mockImplementation(((command: { constructor: { name: string } }) =>
        Promise.resolve(
          command.constructor.name === 'ListMicrovmsCommand'
            ? {
                items: [
                  { microvmId: RECORD.microvmId, imageArn: RECORD.imageArn, state: 'SUSPENDED', startedAt: STARTED },
                ],
              }
            : { items: [] }
        )) as never);

      const [found] = await (await Sandbox.list({ runtime: 'aws.microvm' })).toArray();

      expect(found).toMatchObject({ name: RECORD.microvmId, status: 'suspended' });
    });

    it('never makes a sandbox bucket to list from', async () => {
      const send = buckets();
      microvms();

      await Sandbox.list({ runtime: 'aws.microvm' });

      expect(send.mock.calls.map(([command]) => (command as object).constructor.name)).not.toContain(
        'CreateBucketCommand'
      );
    });

    it("skips an image that's being deleted, though tag search still has it", async () => {
      microvms();

      const found = await (await Sandbox.list({ runtime: 'aws.microvm' })).toArray();

      expect(found.map(({ name }) => name)).toEqual(['box-bcdf2']);
    });

    it("finds sandbox images by one tag search, never one image's tags at a time", async () => {
      const send = microvms();
      const search = tagged();

      await Sandbox.list({ runtime: 'aws.microvm' });

      expect(send.mock.calls.map(([command]) => (command as object).constructor.name)).not.toContain('ListTagsCommand');
      expect(search.mock.calls.map(([command]) => (command as { input: object }).input)).toEqual([
        { TagFilters: [{ Key: 'run.rowdy.aws', Values: ['microvm'] }] },
      ]);
    });

    it('finds sandboxes on every runtime, and only sandboxes', async () => {
      functions();
      microvms();

      const found = await (await Sandbox.list()).toArray();

      expect(found).toHaveLength(2);
      expect(
        found.map(({ name, runtime, meta, status, startedAt, expiresAt }) => ({
          name,
          runtime,
          meta,
          status,
          startedAt,
          expiresAt,
        }))
      ).toEqual(
        expect.arrayContaining([
          {
            name: 'box-bcdf2',
            runtime: 'aws.microvm',
            meta: { sub: 'github:1' },
            status: 'running',
            startedAt: STARTED,
            expiresAt: new Date(STARTED.getTime() + 28_800_000),
          },
          {
            name: 'sandbox-ghjk4',
            runtime: 'aws.lambda',
            meta: {},
            status: 'running',
            startedAt: undefined,
            expiresAt: undefined,
          },
        ])
      );
    });

    it('says a microVM with no VM up is stopped', async () => {
      microvms().mockImplementationOnce((() => Promise.resolve({ items: [] })) as never);

      const [found] = await (await Sandbox.list({ runtime: 'aws.microvm' })).toArray();

      expect(found).toMatchObject({ status: 'stopped', startedAt: undefined, expiresAt: undefined });
    });

    it('asks only the runtime it was given', async () => {
      const lambda = functions();
      microvms();

      await Sandbox.list({ runtime: 'aws.microvm' });

      expect(lambda).not.toHaveBeenCalled();
    });

    it('keeps only sandboxes whose meta has every entry asked for', async () => {
      functions();
      microvms();

      const found = await (await Sandbox.list({ meta: { sub: 'github:1' } })).toArray();

      expect(found.map(({ name, meta }) => ({ name, meta }))).toEqual([
        { name: 'box-bcdf2', meta: { sub: 'github:1' } },
      ]);
    });

    it('rejects on abort', async () => {
      functions();
      microvms();

      await expect(Sandbox.list({ signal: AbortSignal.abort('stop') })).rejects.toBe('stop');
    });

    it('iterates each sandbox, as its array does', async () => {
      functions();
      microvms();
      const found = await Sandbox.list({ runtime: 'aws.lambda' });

      const each = [];
      for await (const sandbox of found) each.push(sandbox);

      expect(each).toEqual(await found.toArray());
      expect(each.map(({ name }) => name)).toEqual(['sandbox-ghjk4']);
    });

    it('is its one page, and says so as JSON', async () => {
      functions();
      microvms();
      const found = await Sandbox.list({ runtime: 'aws.lambda' });

      const pages = [];
      for await (const page of found.pages()) pages.push(page);

      const page = { sandboxes: await found.toArray(), pagination: { count: 1, next: null } };
      expect(pages).toEqual([page]);
      expect(JSON.parse(JSON.stringify(found))).toEqual(JSON.parse(JSON.stringify(page)));
    });
  });

  describe('errors', () => {
    const throttled = (): Error =>
      Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 429 } });

    it('say what a person can do next', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(() => Promise.reject(throttled()));

      await expect(Sandbox.create()).rejects.toThrow('Rate exceeded Retrying may help.');
    });

    it('keep their class', async () => {
      await expect(Sandbox.create({ runtime: 'aws.lambda', memory: 1 as never })).rejects.toBeInstanceOf(RangeError);
    });

    it('say it on a command too', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'exec').mockImplementation(() => Promise.reject(throttled()));
      const sandbox = await Sandbox.create();

      await expect(sandbox.runCommand('true')).rejects.toThrow('Rate exceeded Retrying may help.');
    });
  });

  describe('files', () => {
    const microvm = (): void => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
    };

    it('writes each file in order, a string as UTF-8', async () => {
      microvm();
      const write = jest.spyOn(MicrovmCompute.prototype, 'writeFile').mockResolvedValue(undefined);
      const sandbox = await Sandbox.create();
      const bytes = new Uint8Array([0, 255]);

      await sandbox.writeFiles([
        { path: 'a.txt', content: 'hé' },
        { path: 'b.bin', content: bytes, mode: 0o644 },
      ]);

      expect(write.mock.calls.map(([path, content, mode]) => [path, Buffer.from(content), mode])).toEqual([
        ['a.txt', Buffer.from('hé'), undefined],
        ['b.bin', Buffer.from(bytes), 0o644],
      ]);
    });

    it('writes nothing for no files', async () => {
      microvm();
      const write = jest.spyOn(MicrovmCompute.prototype, 'writeFile');
      const sandbox = await Sandbox.create();

      await expect(sandbox.writeFiles([])).resolves.toBeUndefined();
      expect(write).not.toHaveBeenCalled();
    });

    it.each([
      [{ path: 'x.txt', cwd: '/app' }, '/app/x.txt'],
      [{ path: '/etc/hosts', cwd: '/app' }, '/etc/hosts'],
      [{ path: 'x.txt' }, 'x.txt'],
    ])('reads %j from %s', async (file, expected) => {
      microvm();
      const read = jest.spyOn(MicrovmCompute.prototype, 'readFile').mockResolvedValue(Buffer.from('hi'));
      const sandbox = await Sandbox.create();

      await expect(sandbox.readFileToBuffer(file)).resolves.toEqual(Buffer.from('hi'));
      expect(read.mock.calls[0]![0]).toBe(expected);
    });

    it('reads a range', async () => {
      microvm();
      const read = jest.spyOn(MicrovmCompute.prototype, 'readFile').mockResolvedValue(Buffer.from('hi'));
      const sandbox = await Sandbox.create();

      await sandbox.readFileToBuffer({ path: 'x.txt', offset: 5, length: 2 });

      expect(read.mock.calls[0]![1]).toEqual({ offset: 5, length: 2 });
    });

    it('resolves to null for a file that is not there', async () => {
      microvm();
      jest.spyOn(MicrovmCompute.prototype, 'readFile').mockResolvedValue(null);
      const sandbox = await Sandbox.create();

      await expect(sandbox.readFileToBuffer({ path: 'missing' })).resolves.toBeNull();
    });

    it('makes a directory', async () => {
      microvm();
      const mkDir = jest.spyOn(MicrovmCompute.prototype, 'mkDir').mockResolvedValue(undefined);
      const sandbox = await Sandbox.create();

      await sandbox.mkDir('cache');

      expect(mkDir.mock.calls[0]![0]).toBe('cache');
    });

    it.each([
      ['writeFiles', (sandbox: Sandbox) => sandbox.writeFiles([{ path: 'a', content: 'x' }])],
      ['readFileToBuffer', (sandbox: Sandbox) => sandbox.readFileToBuffer({ path: 'a' })],
      ['mkDir', (sandbox: Sandbox) => sandbox.mkDir('a')],
    ])('rejects %s on Lambda', async (_, call) => {
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });

      await expect(call(sandbox)).rejects.toThrow(new SandboxError('files are not implemented on runtime aws.lambda'));
    });

    it.each(['suspend', 'resume', 'stop'] as const)('resolves %s to its status after', async (method) => {
      microvm();
      const order: string[] = [];
      jest.spyOn(MicrovmCompute.prototype, method).mockImplementation(function (this: MicrovmCompute) {
        order.push(method);
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'metadata').mockImplementation(() => {
        order.push('metadata');
        return Promise.resolve({ name: 'box', runtime: 'aws.microvm', meta: {}, status: 'suspended' });
      });
      const sandbox = await Sandbox.create();
      order.length = 0;

      await expect(sandbox[method]()).resolves.toMatchObject({ name: 'box', status: 'suspended' });
      expect(sandbox.status).toBe('suspended');
      expect(order).toEqual([method, 'metadata']);
    });

    it.each(['suspend', 'resume'] as const)('rejects %s on Lambda', async (method) => {
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });

      await expect(sandbox[method]()).rejects.toThrow(
        new SandboxError(`${method} is not implemented on runtime aws.lambda`)
      );
    });

    it('rejects secrets on Lambda', async () => {
      const { compute } = (await SandboxImpl.create({ runtime: 'aws.lambda' })) as unknown as {
        compute: ISandboxCompute;
      };
      const refused = new SandboxError('secrets are not implemented on runtime aws.lambda');

      await expect(compute.putSecret('TOKEN', 'value')).rejects.toThrow(refused);
      await expect(compute.listSecrets()).rejects.toThrow(refused);
      expect(() => compute.onPayload({}, async () => undefined)).toThrow(refused);
    });

    it('passes the options of putSecret and listSecrets on, with its own signal too', async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });
      const { compute } = sandbox as unknown as { compute: ISandboxCompute };
      const put = jest.spyOn(compute, 'putSecret').mockResolvedValue();
      const list = jest.spyOn(compute, 'listSecrets').mockResolvedValue([]);

      await sandbox.putSecret('TOKEN', 'value', { meta: { sub: 'github:1' } });
      await sandbox.listSecrets({ meta: { sub: 'github:1' } });

      expect(put).toHaveBeenCalledWith(
        'TOKEN',
        'value',
        expect.objectContaining({ meta: { sub: 'github:1' }, signal: expect.any(AbortSignal) })
      );
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ meta: { sub: 'github:1' }, signal: expect.any(AbortSignal) })
      );
    });

    it('passes putSecret and listSecrets on to its runtime, from a sandbox on its way too', async () => {
      const refused = new SandboxError('secrets are not implemented on runtime aws.lambda');
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });

      await expect(sandbox.putSecret('TOKEN', 'value')).rejects.toThrow(refused);
      await expect(sandbox.listSecrets()).rejects.toThrow(refused);
      await expect(Sandbox.create({ runtime: 'aws.lambda' }).listSecrets()).rejects.toThrow(refused);
      await expect(Sandbox.create({ runtime: 'aws.lambda' }).putSecret('TOKEN', 'value')).rejects.toThrow(refused);
    });

    it('rejects url on Lambda', async () => {
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });

      await expect(sandbox.url(8080)).rejects.toThrow(new SandboxError('url is not implemented on runtime aws.lambda'));
    });

    it('gives a URL that proxies, renews through this sandbox, and keeps as its fields alone', async () => {
      microvm();
      jest.spyOn(MicrovmCompute.prototype, 'url').mockResolvedValue({
        url: 'https://vm.example',
        headers: { 'X-aws-proxy-port': '3000' },
        expiresAt: new Date(0),
      });
      const sandbox = await Sandbox.create();

      const url = await sandbox.url(3000);

      expect(url).toBeInstanceOf(SandboxUrlImpl);
      expect(url['sandbox' as keyof typeof url]).toBe(sandbox);
      expect(JSON.parse(JSON.stringify(url))).toEqual({
        url: 'https://vm.example',
        headers: { 'X-aws-proxy-port': '3000' },
        expiresAt: new Date(0).toISOString(),
        name: sandbox.name,
        runtime: 'aws.microvm',
        meta: sandbox.meta,
        issuedAt: expect.any(String),
      });
    });

    describe('SandboxUrl.from', () => {
      const STORED = {
        url: 'https://vm.example',
        headers: { 'X-aws-proxy-auth': 't', 'X-aws-proxy-port': '3000' },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        issuedAt: new Date(Date.now() - 1000).toISOString(),
        name: 'box',
        runtime: 'aws.microvm',
        meta: { sub: 'github:1' },
      };
      const sandboxed = (url = jest.fn()) => ({ name: 'box', runtime: 'aws.microvm', meta: { sub: 'github:1' }, url });

      it('makes a kept URL again with what get finds by the name, runtime and meta it kept: Sandbox.get, here', async () => {
        const found = sandboxed();
        const sandboxGet = jest.spyOn(SandboxImpl, 'get').mockResolvedValue(found as unknown as SandboxImpl);
        const credentials = jest.fn();

        const url = await SandboxUrl.from({
          json: JSON.parse(JSON.stringify(STORED)),
          get: ({ name, meta }) => Sandbox.get({ name, meta, runtime: 'aws.microvm', credentials }),
        });

        expect(sandboxGet).toHaveBeenCalledWith({
          name: 'box',
          meta: { sub: 'github:1' },
          runtime: 'aws.microvm',
          credentials,
        });
        expect(url).toBeInstanceOf(SandboxUrlImpl);
        expect(url['sandbox' as keyof typeof url]).toBe(found);
        expect(found.url).not.toHaveBeenCalled();
        expect(url.toJSON()).toEqual(STORED);
      });

      it('rejects as its get does', async () => {
        const get = jest.fn().mockRejectedValue(new SandboxError('Not a sandbox: box'));

        await expect(SandboxUrl.from({ json: STORED, get })).rejects.toThrow('Not a sandbox: box');
      });

      it.each([
        ['without its name', { ...STORED, name: undefined }],
        ['without its runtime', { ...STORED, runtime: undefined }],
      ])('makes one kept %s again with no sandbox, asking get nothing', async (_, stored) => {
        const get = jest.fn();

        const url = await SandboxUrl.from({ json: stored, get });

        expect(get).not.toHaveBeenCalled();
        expect(url).toBeInstanceOf(SandboxUrlImpl);
        expect(url['sandbox' as keyof typeof url]).toBeUndefined();
      });

      it.each([
        [
          'past its half-life, still before it expires',
          {
            issuedAt: new Date(Date.now() - 40 * 60_000).toISOString(),
            expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
          },
        ],
        ['expired', { expiresAt: new Date(0).toISOString() }],
      ])('renews one kept %s right away, for its port, through what get found', async (_, times) => {
        const fresh = new SandboxUrlImpl({ ...STORED, headers: { 'X-aws-proxy-port': '3000' } });
        const found = sandboxed(jest.fn().mockResolvedValue(fresh));

        const url = await SandboxUrl.from({ json: { ...STORED, ...times }, get: async () => found });

        expect(found.url).toHaveBeenCalledWith(3000);
        expect(url.headers).toEqual(fresh.headers);
        expect(url['sandbox' as keyof typeof url]).toBe(found);
        expect(url.toJSON()).toMatchObject({ name: 'box', runtime: 'aws.microvm', meta: { sub: 'github:1' } });
      });

      it.each([
        ["rowdy's own port", { 'X-aws-proxy-auth': 't', 'X-aws-proxy-port': '32768' }],
        ["no port, which is url()'s default, rowdy's own", { 'X-aws-proxy-auth': 't' }],
      ])(
        'never renews one kept expired for %s, which would mint a token that runs any command as root',
        async (_, headers) => {
          const found = sandboxed();

          const url = await SandboxUrl.from({
            json: { ...STORED, headers, expiresAt: new Date(0).toISOString() },
            get: async () => found,
          });

          expect(found.url).not.toHaveBeenCalled();
          expect(url).toBeInstanceOf(SandboxUrlImpl);
        }
      );
    });

    it('asks for a 60 minute token unless told otherwise', async () => {
      microvm();
      const url = jest
        .spyOn(MicrovmCompute.prototype, 'url')
        .mockResolvedValue({ url: 'https://vm.example', headers: {}, expiresAt: new Date(0) });
      const sandbox = await Sandbox.create();

      await sandbox.url();
      await sandbox.url(3000, { expiresIn: 5 });

      expect(url.mock.calls.map(([port, expiresIn]) => [port, expiresIn])).toEqual([
        [undefined, 60],
        [3000, 5],
      ]);
    });
  });

  describe("a runtime of the caller's own", () => {
    // A runtime that holds what it made, and finds and lists it there.
    const local = (): ISandboxRuntime<'local.firecracker'> & { contexts: RuntimeContext[] } => {
      const contexts: RuntimeContext[] = [];
      const made = new Map<string, ISandboxCompute<'local.firecracker'>>();
      const refused = async (): Promise<never> => {
        throw new SandboxError('not here');
      };
      return {
        runtime: 'local.firecracker',
        contexts,
        env: { HOME: '/root' },
        // Takes any meta: whose a sandbox is, rowdy says.
        assert: () => undefined,
        create: async ({ name, env, meta, memory, timeout }, context) => {
          contexts.push(context);
          const compute: ISandboxCompute<'local.firecracker'> = {
            name: `${name}-${env.HOME!.slice(1)}`,
            runtime: 'local.firecracker',
            meta,
            memory,
            timeout,
            status: 'running',
            startedAt: new Date('2026-11-30T00:00:00Z'),
            stoppable: false,
            exec: async ({ cmd }) =>
              Exec.create(
                'c-1',
                (async function* () {
                  yield { stream: EXEC_STREAM.STDOUT, payload: Buffer.from(`ran ${cmd}`) };
                  yield { stream: EXEC_STREAM.EXIT, payload: Buffer.from('{"code":0}') };
                })()
              ),
            metadata: async () => compute,
            delete: async () => {
              made.delete(compute.name);
              return Object.assign(compute, { status: 'deleted' as const });
            },
            output: refused,
            stop: refused,
            suspend: refused,
            resume: refused,
            writeFile: refused,
            readFile: refused,
            mkDir: refused,
            url: refused,
            putSecret: refused,
            listSecrets: refused,
            onPayload: () => () => undefined,
          };
          made.set(compute.name, compute);
          return compute;
        },
        lookup: async (name, context) => {
          contexts.push(context);
          return made.get(name);
        },
        list: async (context) => {
          contexts.push(context);
          return [...made.values()];
        },
      };
    };

    it("creates on it and runs a command there, with its env, rowdy's log and its credentials as given", async () => {
      const runtime = local();
      const credentials = async (): Promise<AwsCredentials> => ({ accessKeyId: 'a', secretAccessKey: 's' });

      const sandbox = await Sandbox.create({ runtime, name: 'box', credentials });
      const done = await sandbox.runCommand('ls');

      expect(sandbox.runtime).toBe('local.firecracker');
      expect(sandbox.name).toMatch(/^sandbox-box-[a-z0-9]+-root$/);
      expect(done.exitCode).toBe(0);
      await expect(done.stdout()).resolves.toBe('ran ls');
      expect(runtime.contexts[0]!.log).toBeInstanceOf(Logger);
      expect(runtime.contexts[0]!.signal).toBeInstanceOf(AbortSignal);
      expect(runtime.contexts[0]!.credentials).toBe(credentials);
    });

    it('says its fields as JSON, its times as ISO strings, and to util.inspect, not its environment', async () => {
      const sandbox = await Sandbox.create({ runtime: local(), name: 'box' });

      const json = JSON.parse(JSON.stringify(sandbox));

      expect(json).toEqual({
        name: sandbox.name,
        runtime: 'local.firecracker',
        meta: {},
        memory: 512,
        timeout: 900_000,
        status: 'running',
        startedAt: '2026-11-30T00:00:00.000Z',
      });
      expect(sandbox.toJSON()).toEqual(json);
      expect(inspect(sandbox)).toContain(sandbox.name);
      expect(inspect(sandbox)).not.toContain('environment');
    });

    it('copies as its fields alone, by spread, Object.assign or structuredClone, created or listed', async () => {
      const runtime = local();
      const sandbox = await Sandbox.create({ runtime, name: 'box', memory: 2048, timeout: 60_000 });
      const [listed] = (await Sandbox.list({ runtime })).sandboxes;
      const fields = {
        name: sandbox.name,
        runtime: 'local.firecracker',
        meta: {},
        memory: 2048,
        timeout: 60_000,
        status: 'running',
        startedAt: new Date('2026-11-30T00:00:00Z'),
      };

      for (const each of [sandbox, listed!]) {
        expect({ ...each }).toEqual(fields);
        expect(Object.assign({}, each)).toEqual(fields);
        expect(structuredClone(each)).toEqual(fields);
        expect(Object.keys(each).sort()).toEqual([
          'expiresAt',
          'memory',
          'meta',
          'name',
          'reason',
          'runtime',
          'startedAt',
          'status',
          'timeout',
        ]);
        expect(JSON.parse(JSON.stringify(each))).toMatchObject({ memory: 2048, timeout: 60_000 });
      }
    });

    it("refuses another's sandbox by its meta, though its runtime never checks", async () => {
      const runtime = local();
      const { name } = await Sandbox.create({ runtime, name: 'vm', meta: { sub: 'github:1' } });

      await expect(Sandbox.get({ name, runtime, meta: { sub: 'github:1' } })).resolves.toMatchObject({ name });
      await expect(Sandbox.get({ name, runtime, meta: { sub: 'github:2' } })).rejects.toThrow(`Not a sandbox: ${name}`);
      await expect(Sandbox.delete({ name, runtime, meta: { sub: 'github:2' } })).rejects.toThrow(
        `Not a sandbox: ${name}`
      );
      // A value that isn't a string matches no sandbox, and isn't refused as malformed.
      // @ts-expect-error A meta value is a string.
      await expect(Sandbox.get({ name, runtime, meta: { sub: undefined } })).rejects.toThrow(`Not a sandbox: ${name}`);
      expect((await Sandbox.list({ runtime, meta: { sub: 'github:2' } })).sandboxes).toEqual([]);
    });

    it("refuses a lookup's meta that a runtime can't store, before asking it", async () => {
      const lookup = jest.spyOn(MicrovmRuntime.prototype, 'lookup');

      await expect(Sandbox.get({ name: 'box', meta: { 'not a tag!': 'x' } })).rejects.toThrow(RangeError);
      await expect(Sandbox.list({ meta: { 'not a tag!': 'x' } })).rejects.toThrow(RangeError);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('finds, lists and deletes on it, and only on it', async () => {
      const runtime = local();
      const lambda = jest.spyOn(LambdaRuntime.prototype, 'list');
      const made = await Sandbox.create({ runtime, name: 'vm' });

      const found = await Sandbox.get({ name: made.name, runtime });
      const listed = await Sandbox.list({ runtime });
      const deleted = await Sandbox.delete({ name: made.name, runtime });

      expect(found.runtime).toBe('local.firecracker');
      expect(listed.sandboxes.map(({ name }) => name)).toEqual([made.name]);
      expect(deleted).toMatchObject({ name: made.name, runtime: 'local.firecracker', status: 'deleted' });
      expect(lambda).not.toHaveBeenCalled();
    });

    it("refuses a name that isn't one of rowdy's runtimes", async () => {
      expect(() => Sandbox.create({ runtime: 'local.firecracker' } as never)).toThrow("Not one of rowdy's runtimes");
      await expect(Sandbox.get({ name: 'box', runtime: 'local.firecracker' } as never)).rejects.toThrow(
        "Not one of rowdy's runtimes"
      );
    });
  });

  describe('a detached command', () => {
    const running = (): { frames: Subject<ExecFrame>; exec: jest.SpyInstance } => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      const frames = new Subject<ExecFrame>();
      // Followed until it exits or the signal aborts, as a compute's exec is.
      const exec = jest.spyOn(MicrovmCompute.prototype, 'exec').mockImplementation(
        (_, signal) =>
          new Promise((resolve, reject) => {
            const following = execOf(() => 'c', frames).subscribe({ next: resolve, error: reject });
            signal.addEventListener('abort', () => following.unsubscribe(), { once: true });
          })
      );
      return { frames, exec };
    };

    it('resolves once started, and keeps writing output until it exits', async () => {
      const { frames, exec } = running();
      const sandbox = await Sandbox.create();
      const stdout = new PassThrough();
      const written: string[] = [];
      stdout.on('data', (chunk) => written.push(String(chunk)));

      const command = await sandbox.runCommand({ cmd: 'sleep', detached: true, stdout });

      expect(command.exitCode).toBeUndefined();
      expect(exec.mock.calls[0]![0]).toMatchObject({ cmd: 'sleep', detached: true });
      frames.next({ stream: EXEC_STREAM.STDOUT, payload: Buffer.from('later') });
      frames.next({ stream: EXEC_STREAM.EXIT, payload: Buffer.from('{"code":0}') });
      frames.complete();
      await expect(command.wait()).resolves.toMatchObject({ exitCode: 0 });
      expect(written.join('')).toBe('later');
    });

    it("says the command's own result when its output can't be written", async () => {
      const { frames } = running();
      const sandbox = await Sandbox.create();
      const stdout = Object.assign(new PassThrough(), {
        write: () => {
          throw new Error('closed');
        },
      });

      const command = await sandbox.runCommand({ cmd: 'sleep', detached: true, stdout });
      frames.next({ stream: EXEC_STREAM.STDOUT, payload: Buffer.from('later') });
      frames.next({ stream: EXEC_STREAM.EXIT, payload: Buffer.from('{"code":4}') });
      frames.complete();

      await expect(command.wait()).resolves.toMatchObject({ exitCode: 4 });
    });

    it('lets go of the command on abort, without stopping anything', async () => {
      const { frames } = running();
      const stop = jest.spyOn(MicrovmCompute.prototype, 'stop');
      const sandbox = await Sandbox.create();
      const controller = new AbortController();

      await sandbox.runCommand({ cmd: 'sleep', detached: true, signal: controller.signal });
      expect(frames.observed).toBe(true);
      controller.abort();

      expect(frames.observed).toBe(false);
      expect(stop).not.toHaveBeenCalled();
    });

    it('is refused on Lambda, before anything is invoked', async () => {
      const invoke = jest.spyOn(LambdaFunction.prototype, 'exec');
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });

      await expect(sandbox.runCommand({ cmd: 'sleep', detached: true })).rejects.toThrow(
        new SandboxError('detached is not implemented on runtime aws.lambda')
      );
      expect(invoke).not.toHaveBeenCalled();
    });
  });

  describe('stop', () => {
    it('stops its compute', async () => {
      const stop = jest.spyOn(MicrovmCompute.prototype, 'stop').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      const sandbox = await Sandbox.create({ runtime: 'aws.microvm' });

      await expect(sandbox.stop()).resolves.toMatchObject({ name: 'box' });

      expect(stop).toHaveBeenCalledTimes(1);
    });

    it('rejects on lambda for now', async () => {
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });

      await expect(sandbox.stop()).rejects.toThrow('stop is not implemented on runtime aws.lambda');
    });
  });

  describe('disposal', () => {
    it('stops a sandbox that can stop', async () => {
      const stop = jest.spyOn(MicrovmCompute.prototype, 'stop').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });

      {
        await using _sandbox = await Sandbox.create({ runtime: 'aws.microvm' });
      }

      expect(stop).toHaveBeenCalledTimes(1);
    });

    it('leaves a Lambda sandbox, which has nothing running to stop', async () => {
      const stop = jest.spyOn(LambdaCompute.prototype, 'stop');

      {
        await using _sandbox = await Sandbox.create({ runtime: 'aws.lambda' });
      }

      expect(stop).not.toHaveBeenCalled();
    });
  });

  describe('metadata', () => {
    it('is what AWS said when it was made, and again after each call that asks', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      const status = jest
        .spyOn(MicrovmCompute.prototype, 'metadata')
        .mockResolvedValueOnce({ name: 'box', runtime: 'aws.microvm', meta: { sub: 'github:1' }, status: 'pending' })
        .mockResolvedValueOnce({ name: 'box', runtime: 'aws.microvm', meta: { sub: 'github:1' }, status: 'stopped' });
      const sandbox = await Sandbox.create({ runtime: 'aws.microvm', wait: false });

      expect(sandbox).toMatchObject({
        name: 'box',
        runtime: 'aws.microvm',
        meta: { sub: 'github:1' },
        status: 'pending',
      });

      await expect(sandbox.refresh()).resolves.toMatchObject({ status: 'stopped' });
      expect(sandbox.status).toBe('stopped');
      expect(status).toHaveBeenCalledTimes(2);
    });
  });

  describe('what create returns', () => {
    it('still resolves to the sandbox', async () => {
      const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });

      expect(sandbox).toBeInstanceOf(SandboxImpl);
    });

    it('still rejects for options out of range', async () => {
      await expect(Sandbox.create({ runtime: 'aws.lambda', memory: 1 as never })).rejects.toThrow(RangeError);
    });

    it('works as a promise', async () => {
      const settled = jest.fn();

      const reason = await Sandbox.create({ runtime: 'aws.lambda', memory: 1 as never })
        .catch((error) => error)
        .finally(settled);

      expect(reason).toBeInstanceOf(RangeError);
      expect(settled).toHaveBeenCalledTimes(1);
      await expect(Sandbox.create({ runtime: 'aws.lambda' }).then(({ constructor }) => constructor)).resolves.toBe(
        SandboxImpl
      );
    });
  });

  describe("a sandbox's methods, before it's there", () => {
    const IMAGE = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:box-bcdf2';
    const exited = { stream: EXEC_STREAM.EXIT, payload: Buffer.from('{"code":0}') };

    // A microVM sandbox whose commands exit at once, and whose `create` waits for `ready` when given.
    const microvm = (ready?: Promise<void>, failure?: Error) => {
      const imageArn = function (this: MicrovmCompute): Promise<MicrovmCompute> {
        this['image'].withArn(IMAGE);
        return Promise.resolve(this);
      };
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        if (failure) return Promise.reject(failure);
        return ready ? ready.then(() => imageArn.call(this)) : imageArn.call(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'lookup').mockImplementation(imageArn);
      const stop = jest.spyOn(MicrovmCompute.prototype, 'stop').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      const exec = jest
        .spyOn(MicrovmCompute.prototype, 'exec')
        .mockImplementation(() => lastValueFrom(execOf(() => 'c', from([exited]))));
      return { exec, stop };
    };

    it('wait for it', async () => {
      let built!: () => void;
      const { exec } = microvm(new Promise((resolve) => (built = resolve)));
      const creating = Sandbox.create();

      const ran = creating.runCommand('true');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(exec).not.toHaveBeenCalled();
      built();

      await expect(ran).resolves.toMatchObject({ exitCode: 0 });
    });

    it('are its own', async () => {
      const { stop } = microvm();
      const creating = Sandbox.create();

      await creating.stop();

      expect(stop).toHaveBeenCalledTimes(1);
      expect((await creating).name).toBe('box');
    });

    it("make a failed create each call's error, not an unhandled rejection", async () => {
      microvm(undefined, new SandboxError('build failed'));
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const creating = Sandbox.create();
        await new Promise((resolve) => setTimeout(resolve, 10));

        await expect(creating.runCommand('true')).rejects.toThrow('build failed');
        await expect(creating.refresh()).rejects.toThrow('build failed');
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });
  });

  describe("compute's id", () => {
    it("is the function's name, so the account in its ARN stays out of it", async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });
      lambdaOf(sandbox).State.FunctionArn = FUNCTION_ARN;

      expect((sandbox['compute'] as LambdaCompute).sandboxId).toBe(FUNCTION_NAME);
    });

    it('throws before a function exists', async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

      expect(() => (sandbox['compute'] as LambdaCompute).sandboxId).toThrow('Sandbox has no function');
    });
  });

  describe('runCommand', () => {
    const start = async (...events: Event[]): Promise<{ sandbox: SandboxImpl; send: jest.SpyInstance }> => {
      const send = jest.spyOn(LambdaClient.prototype, 'send');
      send.mockImplementation(() =>
        Promise.resolve({ $metadata: { requestId: 'req' }, EventStream: stream(...events) })
      );
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });
      lambdaOf(sandbox).State.FunctionArn = FUNCTION_ARN;
      return { sandbox, send };
    };

    const exited = payload(execFrame(EXEC_STREAM.EXIT, Buffer.from('{"code":0}')));

    it('invokes $LATEST with an Exec event', async () => {
      const { sandbox, send } = await start(exited);

      await sandbox.runCommand({ cmd: 'ls', args: ['-l'], cwd: '/tmp', env: { FOO: 'bar' } });

      const { input } = send.mock.calls[0]![0] as {
        input: { FunctionName: string; Qualifier: string; Payload: Buffer };
      };
      expect(input.FunctionName).toBe(FUNCTION_ARN);
      expect(input.Qualifier).toBe('$LATEST');
      expect(JSON.parse(input.Payload.toString())).toEqual({
        apiVersion: 'rowdy.run/v1alpha1',
        kind: 'Exec',
        spec: { cmd: 'ls', args: ['-l'], cwd: '/tmp', env: { FOO: 'bar' } },
      });
    });

    it('takes a cmd and args', async () => {
      const { sandbox, send } = await start(exited);

      await sandbox.runCommand('echo', ['hi']);

      const { input } = send.mock.calls[0]![0] as { input: { Payload: Buffer } };
      expect(JSON.parse(input.Payload.toString()).spec).toEqual({ cmd: 'echo', args: ['hi'] });
    });

    it('does not retry a command', async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

      await expect(lambdaOf(sandbox)['invoker'].config.maxAttempts()).resolves.toBe(1);
    });

    it('takes its cmdId from where the function says it logs', async () => {
      const location = { logGroupName: '/aws/lambda/sandbox', logStreamName: '2026/11/07/[$LATEST]abc' };
      const { sandbox } = await start(
        payload(execFrame(EXEC_STREAM.LOG, Buffer.from(JSON.stringify(location)))),
        payload(execFrame(EXEC_STREAM.EXIT, Buffer.from('{"code":0}')))
      );

      const { cmdId } = await sandbox.runCommand('sh');

      // The log group's ARN has the account in it, so the id names only where in the sandbox's own log it is.
      expect(CmdId.parse(cmdId, FUNCTION_NAME)).toEqual({
        sandbox: FUNCTION_NAME,
        day: '2026/11/07',
        version: '$LATEST',
        vm: 'abc',
        exec: 'req',
      });
    });

    it("reads a command's output from the stream its cmdId names, in the function's log group", async () => {
      const location = { logGroupName: '/aws/lambda/sandbox-box', logStreamName: '2026/11/07/[$LATEST]abc' };
      const { sandbox } = await start(
        payload(execFrame(EXEC_STREAM.LOG, Buffer.from(JSON.stringify(location)))),
        payload(execFrame(EXEC_STREAM.EXIT, Buffer.from('{"code":0}')))
      );
      const { cmdId } = await sandbox.runCommand('sh');
      lambdaOf(sandbox)['_status'] = { Configuration: { LoggingConfig: { LogGroup: '/aws/lambda/sandbox-box' } } };
      const logs = jest.spyOn(CloudWatchLogsClient.prototype, 'send').mockResolvedValue({ events: [] } as never);

      await sandbox.output(cmdId);

      expect((logs.mock.calls[0]![0] as { input: unknown }).input).toMatchObject({
        logGroupIdentifier: 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/sandbox-box',
        logStreamNamePrefix: '2026/11/07/[$LATEST]abc',
        filterPattern: '"rowdy.exec" "req"',
      });
    });

    it("refuses another sandbox's cmdId, before reaching AWS", async () => {
      const { sandbox } = await start(exited);
      const logs = jest.spyOn(CloudWatchLogsClient.prototype, 'send');
      const other = CmdId.stringify({
        sandbox: 'sandbox-other',
        day: '2026/11/07',
        version: '$LATEST',
        vm: 'a',
        exec: 'b',
      });

      await expect(sandbox.output(other)).rejects.toThrow('Not a command in this sandbox.');
      expect(logs).not.toHaveBeenCalled();
    });

    it('collects stdout, stderr and the exit code', async () => {
      const { sandbox } = await start(
        payload(execFrame(EXEC_STREAM.STDOUT, Buffer.from('out'))),
        payload(execFrame(EXEC_STREAM.STDERR, Buffer.from('err'))),
        payload(execFrame(EXEC_STREAM.EXIT, Buffer.from('{"code":3}')))
      );

      const finished = await sandbox.runCommand('sh');

      expect(finished.cmdId).toBe('req');
      expect(finished.exitCode).toBe(3);
      expect(await finished.stdout()).toBe('out');
      expect(await finished.stderr()).toBe('err');
      expect(await finished.wait()).toBe(finished);
    });

    it('resolves a non-zero exit', async () => {
      const { sandbox } = await start(payload(execFrame(EXEC_STREAM.EXIT, Buffer.from('{"code":127}'))));

      await expect(sandbox.runCommand('nope')).resolves.toMatchObject({ exitCode: 127 });
    });

    it('writes to the given streams as frames arrive', async () => {
      const { sandbox } = await start(
        payload(execFrame(EXEC_STREAM.STDOUT, Buffer.from('out'))),
        payload(execFrame(EXEC_STREAM.STDERR, Buffer.from('err'))),
        exited
      );
      const stdout = new PassThrough();
      const stderr = new PassThrough();

      await sandbox.runCommand({ cmd: 'sh', stdout, stderr });

      expect(stdout.read().toString()).toBe('out');
      expect(stderr.read().toString()).toBe('err');
    });

    it('reassembles a frame split across chunks, and several frames in one', async () => {
      const bytes = Buffer.concat([
        execFrame(EXEC_STREAM.STDOUT, Buffer.from('hello ')),
        execFrame(EXEC_STREAM.STDOUT, Buffer.from('world')),
        execFrame(EXEC_STREAM.EXIT, Buffer.from('{"code":0}')),
      ]);
      const { sandbox } = await start(
        payload(bytes.subarray(0, 3)),
        payload(bytes.subarray(3, 20)),
        payload(bytes.subarray(20))
      );

      const finished = await sandbox.runCommand('sh');

      expect(await finished.stdout()).toBe('hello world');
    });

    it('keeps a multi-byte character split across frames', async () => {
      const euro = Buffer.from('€');
      const { sandbox } = await start(
        payload(execFrame(EXEC_STREAM.STDOUT, euro.subarray(0, 1))),
        payload(execFrame(EXEC_STREAM.STDOUT, euro.subarray(1))),
        exited
      );

      expect(await (await sandbox.runCommand('sh')).stdout()).toBe('€');
    });

    describe('exec', () => {
      const run = (lambda: LambdaFunction) =>
        lambda.exec({ apiVersion: 'rowdy.run/v1alpha1', kind: 'Exec', spec: { cmd: 'sh' }, status: undefined });

      it('emits one handle, running until the exit arrives', async () => {
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => (release = resolve));
        const { sandbox, send } = await start();
        send.mockImplementation(() =>
          Promise.resolve({
            $metadata: { requestId: 'req' },
            EventStream: (async function* (): AsyncGenerator<Event> {
              yield payload(execFrame(EXEC_STREAM.STDOUT, Buffer.from('out')));
              await held;
              yield exited;
            })(),
          })
        );

        const handles: Exec[] = [];
        const subscription = run(lambdaOf(sandbox)).subscribe((handle) => handles.push(handle));
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(handles).toHaveLength(1);
        expect(handles[0]!.cmdId).toBe('req');
        expect(handles[0]!.exitCode).toBeUndefined();
        expect(await handles[0]!.stdout()).toBe('out');

        release();
        const finished = await handles[0]!.wait();

        expect(finished.exitCode).toBe(0);
        expect(handles[0]!.exitCode).toBe(0);
        subscription.unsubscribe();
      });

      it('replays frames to a late subscriber', async () => {
        const { sandbox } = await start(payload(execFrame(EXEC_STREAM.STDOUT, Buffer.from('out'))), exited);

        const exec = await lastValueFrom(run(lambdaOf(sandbox)));
        const frames = await lastValueFrom(from(exec.frames).pipe(toArray()));

        expect(frames.map(({ stream }) => stream)).toEqual([EXEC_STREAM.STDOUT, EXEC_STREAM.EXIT]);
      });

      it('fails the handle when abandoned', async () => {
        const { sandbox, send } = await start();
        send.mockImplementation(() =>
          Promise.resolve({
            $metadata: {},
            EventStream: (async function* (): AsyncGenerator<Event> {
              yield await new Promise<never>(() => undefined);
            })(),
          })
        );
        const handles: Exec[] = [];

        const subscription = run(lambdaOf(sandbox)).subscribe((handle) => handles.push(handle));
        await new Promise((resolve) => setTimeout(resolve, 10));
        const waiting = handles[0]!.wait();
        subscription.unsubscribe();

        await expect(waiting).rejects.toThrow('Exec abandoned');
      });
    });

    it('rejects a failed invocation', async () => {
      const { sandbox } = await start({
        InvokeComplete: { ErrorCode: 'Runtime.Error', ErrorDetails: 'Request deadline reached' },
      });

      await expect(sandbox.runCommand('sh')).rejects.toThrow('Runtime.Error: Request deadline reached');
    });

    it('reports the end of the function log on a failed invocation', async () => {
      const LogResult = Buffer.from('Runtime.ExitError').toString('base64');
      const { sandbox } = await start({ InvokeComplete: { ErrorCode: 'Unhandled', LogResult } });

      await expect(sandbox.runCommand('sh')).rejects.toThrow('Unhandled: Runtime.ExitError');
    });

    it('asks for the function log', async () => {
      const { sandbox, send } = await start(exited);

      await sandbox.runCommand('sh');

      const { input } = send.mock.calls[0]![0] as { input: { LogType: string } };
      expect(input.LogType).toBe('Tail');
    });

    it('rejects a stream that ends without an exit', async () => {
      const { sandbox } = await start(payload(execFrame(EXEC_STREAM.STDOUT, Buffer.from('out'))), {
        InvokeComplete: {},
      });

      await expect(sandbox.runCommand('sh')).rejects.toThrow('Command ended without an exit');
    });

    it('rejects before a function exists', async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });

      await expect(sandbox.runCommand('sh')).rejects.toThrow('Exec needs a deployed sandbox');
    });

    it('stops waiting when its signal aborts', async () => {
      const { sandbox, send } = await start();
      const pending = new Promise<never>(() => undefined);
      send.mockImplementation(() =>
        Promise.resolve({
          $metadata: {},
          EventStream: (async function* (): AsyncGenerator<Event> {
            yield await pending;
          })(),
        })
      );
      const controller = new AbortController();

      const running = sandbox.runCommand({ cmd: 'sh', signal: controller.signal });
      await Promise.resolve();
      controller.abort('stop');

      await expect(running).rejects.toBe('stop');
      const { abortSignal } = send.mock.calls[0]![1] as { abortSignal: AbortSignal };
      expect(abortSignal.aborted).toBe(true);
    });

    it('does not invoke when its signal has already aborted', async () => {
      const { sandbox, send } = await start(exited);

      await expect(sandbox.runCommand({ cmd: 'sh', signal: AbortSignal.abort('stop') })).rejects.toBe('stop');

      expect(send).not.toHaveBeenCalled();
    });
  });

  it('exposes only create, get, list and delete', () => {
    expect(Object.keys(Sandbox).sort()).toEqual(['create', 'delete', 'get', 'list']);
  });

  it('exports its instrumentation as RowdyInstrumentation, the one a sandbox uses', () => {
    expect(RowdyInstrumentation.create()).toBe(CdkInstrumentation.create());
  });

  it("keeps a Lambda sandbox's id after it is deleted, as a microVM's", async () => {
    const FUNCTION = 'arn:aws:lambda:us-east-1:123456789012:function:sandbox-bcdf2';
    observe.mockImplementation(function (this: LambdaFunction) {
      this.State.FunctionArn = FUNCTION;
      return of(this);
    });
    jest.spyOn(LambdaFunction.prototype, 'delete').mockImplementation(function (this: LambdaFunction) {
      this.State.FunctionArn = undefined;
      return of(this);
    });

    const sandbox = await Sandbox.create({ runtime: 'aws.lambda' });
    await expect(sandbox.delete()).resolves.toMatchObject({
      name: 'box',
      runtime: 'aws.lambda',
      meta: {},
      status: 'deleted',
    });

    expect(sandbox.status).toBe('deleted');
    expect(((sandbox as SandboxImpl)['compute'] as LambdaCompute).sandboxId).toBe('sandbox-bcdf2');
  });

  it('deletes by lookup, refusing a sandbox the lookup is refused', async () => {
    const deleted = { name: 'box', runtime: 'aws.microvm', meta: { sub: 'github:1' }, status: 'deleted' };
    const remove = jest.fn(async () => deleted);
    const get = jest.spyOn(SandboxImpl, 'get').mockReturnValue(Promise.resolve({ delete: remove }) as never);
    const lookup = { name: 'box', meta: { sub: 'github:1' } };

    await expect(Sandbox.delete(lookup)).resolves.toEqual(deleted);

    expect(get).toHaveBeenCalledWith(lookup);
    expect(remove).toHaveBeenCalledTimes(1);

    get.mockReturnValue(Promise.reject(new Error('Not a sandbox')) as never);
    await expect(Sandbox.delete(lookup)).rejects.toThrow('Not a sandbox');

    get.mockReturnValue(
      Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' })) as never
    );
    jest.spyOn(IAMClient.prototype, 'send').mockResolvedValue({ Roles: [] } as never);
    await expect(Sandbox.delete(lookup)).resolves.toBeUndefined();
  });

  it("deletes the role of a sandbox whose create failed before it had an image, and only that one's", async () => {
    jest
      .spyOn(SandboxImpl, 'get')
      .mockReturnValue(
        Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' })) as never
      );
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    jest.spyOn(IAMClient.prototype, 'send').mockImplementation(((command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      return Promise.resolve(
        command.constructor.name === 'ListRolesCommand'
          ? {
              Roles: [
                { RoleName: 'library+alpine@box-bcdf2.rowdy.run' },
                { RoleName: 'library+alpine@other-ghjk4.rowdy.run' },
              ],
            }
          : {}
      );
    }) as never);

    await Sandbox.delete({ name: 'box-bcdf2' });

    expect(sent).toEqual([
      { name: 'ListRolesCommand', input: { PathPrefix: '/rowdy/sandbox/' } },
      {
        name: 'DeleteRolePolicyCommand',
        input: { RoleName: 'library+alpine@box-bcdf2.rowdy.run', PolicyName: 'RowdyPolicy' },
      },
      { name: 'DeleteRoleCommand', input: { RoleName: 'library+alpine@box-bcdf2.rowdy.run' } },
    ]);
  });

  it('feeds its signal to its environment', async () => {
    const controller = new AbortController();
    const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda', signal: controller.signal });

    controller.abort('stop');

    expect(sandbox['environment'].signal.reason).toBe('stop');
  });

  describe('span attributes', () => {
    const spans = new InMemorySpanExporter();
    beforeAll(() =>
      CdkInstrumentation.create({
        tracerProvider: new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }),
      })
    );
    afterAll(() => CdkInstrumentation.create({ tracerProvider: new BasicTracerProvider() }));
    beforeEach(() => spans.reset());

    const attributes = async (name: string): Promise<Record<string, unknown> | undefined> => {
      await new Promise(setImmediate);
      return spans.getFinishedSpans().find((span) => span.name === name)?.attributes;
    };

    it('traces onPayload, naming the sandbox, and its read under it, counting what it found', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'metadata').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve({ ...this['snapshot'], name: 'box', runtime: 'aws.microvm' } as never);
      });
      jest.spyOn(MicrovmCompute.prototype, 'sandboxId', 'get').mockReturnValue('box');
      jest
        .spyOn(MicrovmCompute.prototype as unknown as { readPayload: () => unknown }, 'readPayload')
        .mockReturnValue(of({ payload: { env: { A: 'b' }, secrets: { TOKEN: 'hunter2', OTHER: 'x' } } }));
      const sandbox = await SandboxImpl.create({ runtime: 'aws.microvm' });
      spans.reset();
      // A span's children are found by the active context, which needs a context manager to carry it.
      const manager = new AsyncLocalStorageContextManager().enable();
      context.setGlobalContextManager(manager);

      await new Promise<void>((resolve) => {
        const off = sandbox.onPayload({}, async () => {
          off();
          resolve();
        });
      });

      expect(await attributes('SandboxImpl.onPayload')).toMatchObject({
        'rowdy.sandbox.name': 'box',
        'rowdy.sandbox.runtime': 'aws.microvm',
      });
      const finished = spans.getFinishedSpans();
      const on = finished.find(({ name }) => name === 'SandboxImpl.onPayload')!;
      const read = finished.find(({ name }) => name === 'MicrovmCompute.getPayload')!;
      expect(read.attributes).toMatchObject({ 'rowdy.payload.env.count': 1, 'rowdy.payload.secrets.count': 2 });
      expect(read.spanContext().traceId).toBe(on.spanContext().traceId);
      expect(JSON.stringify(finished.map(({ attributes }) => attributes))).not.toContain('hunter2');
      context.disable();
      manager.disable();
    });

    it('names the sandbox create made, from what it resolved to', async () => {
      await SandboxImpl.create({ runtime: 'aws.lambda' });

      expect(await attributes('SandboxImpl.create')).toMatchObject({
        'container.image.name': 'scaffoldly/sandbox',
        'rowdy.sandbox.memory': 512,
        'rowdy.sandbox.timeout': 900000,
        'rowdy.sandbox.name': 'box',
        'rowdy.sandbox.runtime': 'aws.lambda',
        'rowdy.sandbox.status': 'running',
      });
    });

    it('names the sandbox get looked up, and says what it found', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'lookup').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(LambdaFunction.prototype, 'withArn').mockImplementation(missing);

      await Sandbox.get({ name: 'sandbox-box' });

      expect(await attributes('SandboxImpl.get')).toMatchObject({
        'rowdy.sandbox.name': 'sandbox-box',
        'rowdy.sandbox.runtime': 'aws.microvm',
        'rowdy.sandbox.status': 'running',
      });
    });

    it("counts what list found, and says each runtime's list is for its runtime", async () => {
      jest.spyOn(LambdaClient.prototype, 'send').mockImplementation((async (command: object) =>
        command.constructor.name === 'ListFunctionsCommand'
          ? {
              Functions: [
                {
                  FunctionName: 'sandbox-a',
                  FunctionArn: 'arn:a',
                  Environment: { Variables: { ROWDY_SANDBOX: 'true' } },
                  MemorySize: 4096,
                  Timeout: 900,
                },
                {
                  FunctionName: 'sandbox-b',
                  FunctionArn: 'arn:b',
                  Environment: { Variables: { ROWDY_SANDBOX: 'true' } },
                },
              ],
            }
          : { Tags: {} }) as never);

      const { sandboxes } = await Sandbox.list({ runtime: 'aws.lambda' });

      expect(sandboxes.find(({ name }) => name === 'sandbox-a')).toMatchObject({ memory: 4096, timeout: 900_000 });
      expect(await attributes('SandboxImpl.list')).toMatchObject({
        'rowdy.sandbox.runtime': 'aws.lambda',
        'rowdy.sandbox.count': 2,
      });
      expect(await attributes('LambdaRuntime.list')).toMatchObject({ 'rowdy.sandbox.runtime': 'aws.lambda' });
    });

    it("says the command's id on runCommand's span, and nothing it printed", async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });
      const exec = {
        cmdId: 'c-1',
        exitCode: 3,
        truncated: true,
        stdout: 'sekrit-out',
        frames: toAsyncIterable(EMPTY),
        wait: async () => exec,
      };
      jest.spyOn(sandbox['compute'], 'exec').mockResolvedValue(exec as unknown as Exec);

      await sandbox.runCommand('ls', ['--token', 'sekrit-arg']);

      const traced = await attributes('SandboxImpl.runCommand');
      expect(traced).toMatchObject({
        'rowdy.command.id': 'c-1',
        'rowdy.command.exit.code': 3,
        'rowdy.command.truncated': true,
        'rowdy.command.line': 'ls',
        'rowdy.command.args.count': 3,
        'rowdy.command.detached': false,
        'rowdy.sandbox.name': 'box',
      });
      expect(JSON.stringify(traced)).not.toContain('sekrit-out');
      expect(JSON.stringify(traced)).not.toContain('sekrit-arg');
      expect(traced).not.toHaveProperty(['rowdy.command.cmd']);
    });

    it("spans a detached command's wait: how it ended and how much it wrote, never what", async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });
      const finished = { cmdId: 'c-3', exitCode: 2, truncated: false };
      const frames = [
        { stream: EXEC_STREAM.TIMING, payload: Buffer.from('{"spawned":1796182580000,"pid":25}') },
        { stream: EXEC_STREAM.TIMING, payload: Buffer.from('{"output":1796182590100}') },
        { stream: EXEC_STREAM.STDOUT, payload: Buffer.from('sekrit-out\n') },
        { stream: EXEC_STREAM.STDERR, payload: Buffer.from('sekrit') },
      ];
      jest.spyOn(sandbox['compute'], 'exec').mockResolvedValue({
        ...finished,
        exitCode: undefined,
        frames: toAsyncIterable(from(frames)),
        wait: async () => finished,
      } as unknown as Exec);

      const command = await sandbox.runCommand({ cmd: 'tunneld', detached: true });
      await expect(command.wait()).resolves.toMatchObject({ exitCode: 2 });

      const traced = await attributes('SandboxImpl.waitCommand');
      expect(traced).toMatchObject({
        'rowdy.command.id': 'c-3',
        'rowdy.command.exit.code': 2,
        'rowdy.command.truncated': false,
        'rowdy.command.stdout.bytes': 11,
        'rowdy.command.stderr.bytes': 6,
        'rowdy.command.pid': 25,
        'rowdy.command.spawned.at': '2026-12-02T03:36:20.000Z',
        'rowdy.command.first_output.ms': 10_100,
        'rowdy.sandbox.name': 'box',
      });
      expect(JSON.stringify(traced)).not.toContain('sekrit');
    });

    it("says a params command's program and where it runs", async () => {
      const sandbox = await SandboxImpl.create({ runtime: 'aws.lambda' });
      const exec = { cmdId: 'c-2', exitCode: 0, truncated: false, stdout: async () => '', stderr: async () => '' };
      jest
        .spyOn(sandbox['compute'], 'exec')
        .mockResolvedValue({ ...exec, frames: toAsyncIterable(EMPTY), wait: async () => exec } as unknown as Exec);

      await sandbox.runCommand({ cmd: 'node', args: ['-e', 'sekrit-code'], cwd: '/work' });

      const traced = await attributes('SandboxImpl.runCommand');
      expect(traced).toMatchObject({
        'rowdy.command.cmd': 'node',
        'rowdy.command.args.count': 3,
        'rowdy.command.cwd': '/work',
      });
      expect(traced).not.toHaveProperty(['rowdy.command.line']);
      expect(JSON.stringify(traced)).not.toContain('sekrit-code');
    });

    it("says a file's path and size, an endpoint's port, and none of what's in them", async () => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      const sandbox = await SandboxImpl.create({ runtime: 'aws.microvm' });
      jest.spyOn(sandbox['compute'], 'readFile').mockResolvedValue(Buffer.from('sekrit-file'));
      jest.spyOn(sandbox['compute'], 'mkDir').mockResolvedValue(undefined);
      jest.spyOn(sandbox['compute'], 'url').mockResolvedValue({
        url: 'https://vm.example',
        headers: { 'X-aws-proxy-auth': 'sekrit-token' },
        expiresAt: new Date(),
      });

      jest.spyOn(sandbox['compute'], 'writeFile').mockResolvedValue(undefined);
      jest
        .spyOn(sandbox['compute'], 'output')
        .mockResolvedValue({ text: 'sekrit-text', cursor: 'x', exitCode: 0, dropped: true });

      await sandbox.readFileToBuffer({ path: 'a.txt', cwd: '/work', offset: 2, length: 4 });
      await sandbox.mkDir('/work/out');
      await sandbox.url(3000);
      await sandbox.writeFiles([
        { path: '/work/a', content: 'sekrit-a' },
        { path: '/work/b', content: new Uint8Array(3) },
      ]);
      await sandbox.output('c-9');

      const read = await attributes('SandboxImpl.readFileToBuffer');
      expect(read).toMatchObject({
        'file.path': '/work/a.txt',
        'file.size': 11,
        'rowdy.file.offset': 2,
        'rowdy.file.length': 4,
      });
      expect(await attributes('SandboxImpl.mkDir')).toMatchObject({ 'file.path': '/work/out' });
      const url = await attributes('SandboxImpl.url');
      expect(url).toMatchObject({ 'url.port': 3000, 'url.full': 'https://vm.example' });
      const written = await attributes('SandboxImpl.writeFiles');
      expect(written).toMatchObject({
        'rowdy.files.count': 2,
        'rowdy.files.size': 11,
      });
      const output = await attributes('SandboxImpl.output');
      expect(output).toMatchObject({
        'rowdy.command.id': 'c-9',
        'rowdy.command.exit.code': 0,
        'rowdy.command.dropped': true,
      });
      expect(written).not.toHaveProperty(['rowdy.files.paths']);
      expect(JSON.stringify([read, url, written, output])).not.toMatch(/sekrit/);
    });

    it('says the status a call left the sandbox in, not the one it found', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      jest.spyOn(MicrovmCompute.prototype, 'stop').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });
      const sandbox = await SandboxImpl.create({ runtime: 'aws.microvm' });
      jest
        .spyOn(MicrovmCompute.prototype, 'metadata')
        .mockResolvedValue({ name: 'box', runtime: 'aws.microvm', meta: {}, status: 'stopped' });

      await sandbox.stop();

      expect(await attributes('SandboxImpl.stop')).toMatchObject({
        'rowdy.sandbox.name': 'box',
        'rowdy.sandbox.runtime': 'aws.microvm',
        'rowdy.sandbox.status': 'stopped',
      });
    });
  });

  describe('get', () => {
    let withArn: jest.SpyInstance;
    const hydrate = (Variables: Record<string, string>) =>
      function (this: LambdaFunction): Observable<LambdaFunction> {
        this.State.FunctionArn = FUNCTION_ARN;
        this['_status'] = { Configuration: { Environment: { Variables } } };
        return of(this);
      };

    beforeEach(() => {
      withArn = jest.spyOn(LambdaFunction.prototype, 'withArn').mockImplementation(hydrate({ ROWDY_SANDBOX: 'true' }));
    });

    it('connects to a microvm by its name, when no function has it', async () => {
      withArn.mockImplementation(missing);
      const lookup = jest.spyOn(MicrovmCompute.prototype, 'lookup').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });

      const sandbox = (await Sandbox.get({ name: FUNCTION_NAME })) as SandboxImpl;

      expect(sandbox['compute']).toBeInstanceOf(MicrovmCompute);
      expect(sandbox.runtime).toBe('aws.microvm');
      expect(lookup).toHaveBeenCalledWith(FUNCTION_NAME, expect.any(AbortSignal));
    });

    it("says a function's memory, and its timeout in milliseconds", async () => {
      jest.spyOn(LambdaCompute.prototype, 'metadata').mockRestore();
      withArn.mockImplementation(function (this: LambdaFunction): Observable<LambdaFunction> {
        this.State.FunctionArn = FUNCTION_ARN;
        this['_status'] = {
          Configuration: { Environment: { Variables: { ROWDY_SANDBOX: 'true' } }, MemorySize: 2048, Timeout: 60 },
        };
        return of(this);
      });

      await expect(Sandbox.get({ name: FUNCTION_NAME })).resolves.toMatchObject({ memory: 2048, timeout: 60_000 });
    });

    it('connects to the sandbox without deploying', async () => {
      const sandbox = (await Sandbox.get({ name: FUNCTION_NAME })) as SandboxImpl;

      expect(sandbox['compute']).toBeInstanceOf(LambdaCompute);
      expect(sandbox.runtime).toBe('aws.lambda');
      expect(withArn).toHaveBeenCalledWith(FUNCTION_NAME);
      expect(observe).not.toHaveBeenCalled();
      expect((sandbox['compute'] as LambdaCompute).sandboxId).toBe(FUNCTION_NAME);
    });

    it('finds the sandbox when the other runtime completes without one', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'lookup').mockResolvedValue(undefined);

      const sandbox = (await Sandbox.get({ name: FUNCTION_NAME })) as SandboxImpl;

      expect(sandbox['compute']).toBeInstanceOf(LambdaCompute);
    });

    it('is missing when every runtime completes without one', async () => {
      withArn.mockImplementation(missing);
      jest.spyOn(MicrovmCompute.prototype, 'lookup').mockResolvedValue(undefined);

      await expect(Sandbox.get({ name: FUNCTION_NAME })).rejects.toMatchObject({
        name: 'ResourceNotFoundException',
        message: `No sandbox named ${FUNCTION_NAME}`,
      });
    });

    it("says another runtime's failure when one only completes without the sandbox", async () => {
      withArn.mockReturnValue(throwError(() => Object.assign(new Error('slow down'), { name: 'ThrottlingException' })));
      jest.spyOn(MicrovmCompute.prototype, 'lookup').mockResolvedValue(undefined);

      await expect(Sandbox.get({ name: FUNCTION_NAME })).rejects.toThrow('slow down');
    });

    it("logs no warning for the runtime that hasn't got the sandbox", async () => {
      CdkInstrumentation.create({ loggerProvider: 'stderr', logLevel: 'info' });
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      withArn.mockImplementation(missing);
      // Found after the other runtime has missed, so its miss is traced to the end.
      jest.spyOn(MicrovmCompute.prototype, 'lookup').mockImplementation(function (this: MicrovmCompute) {
        return lastValueFrom(timer(20).pipe(map(() => this)));
      });

      await Sandbox.get({ name: FUNCTION_NAME });

      expect(error).not.toHaveBeenCalledWith(expect.stringMatching(/lookup.*Outcome: error/));
    });

    it('is missing when no runtime has it', async () => {
      withArn.mockImplementation(missing);

      await expect(Sandbox.get({ name: FUNCTION_NAME })).rejects.toMatchObject({
        name: 'ResourceNotFoundException',
        message: `No sandbox named ${FUNCTION_NAME}`,
      });
    });

    it("finds one runtime's sandbox when the other refuses the lookup", async () => {
      jest
        .spyOn(MicrovmCompute.prototype, 'lookup')
        .mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));

      const sandbox = (await Sandbox.get({ name: FUNCTION_NAME })) as SandboxImpl;

      expect(sandbox['compute']).toBeInstanceOf(LambdaCompute);
    });

    it('says what refused the lookup, when no runtime has the sandbox', async () => {
      withArn.mockImplementation(missing);
      jest
        .spyOn(MicrovmCompute.prototype, 'lookup')
        .mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));

      await expect(Sandbox.get({ name: FUNCTION_NAME })).rejects.toThrow('denied');
    });

    it("says another runtime's error over a denial", async () => {
      withArn.mockReturnValue(throwError(() => Object.assign(new Error('denied'), { name: 'AccessDeniedException' })));
      jest.spyOn(MicrovmCompute.prototype, 'lookup').mockRejectedValue(new Error(`Not a sandbox: ${FUNCTION_NAME}`));

      await expect(Sandbox.get({ name: FUNCTION_NAME })).rejects.toThrow(`Not a sandbox: ${FUNCTION_NAME}`);
    });

    it('says the denial when the other runtime only misses', async () => {
      withArn.mockReturnValue(throwError(() => Object.assign(new Error('denied'), { name: 'AccessDeniedException' })));
      jest
        .spyOn(MicrovmCompute.prototype, 'lookup')
        .mockRejectedValue(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));

      await expect(Sandbox.get({ name: FUNCTION_NAME })).rejects.toThrow('denied');
    });

    it('looks only on the runtime asked for', async () => {
      const lookup = jest.spyOn(MicrovmCompute.prototype, 'lookup').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });

      const sandbox = (await Sandbox.get({ name: FUNCTION_NAME, runtime: 'aws.microvm' })) as SandboxImpl;

      expect(sandbox.runtime).toBe('aws.microvm');
      expect(lookup).toHaveBeenCalledWith(FUNCTION_NAME, expect.any(AbortSignal));
      expect(withArn).not.toHaveBeenCalled();
    });

    it.each([FUNCTION_ARN, 'sandbox/box', ''])('refuses %p, which is no name, before reaching AWS', async (name) => {
      const lookup = jest.spyOn(MicrovmCompute.prototype, 'lookup');

      await expect(Sandbox.get({ name })).rejects.toThrow(`Not a sandbox: ${name}`);

      expect(lookup).not.toHaveBeenCalled();
      expect(withArn).not.toHaveBeenCalled();
    });

    it('rejects a function that is not a sandbox', async () => {
      withArn.mockImplementation(hydrate({}));

      await expect(Sandbox.get({ name: FUNCTION_NAME })).rejects.toThrow(`Not a sandbox: ${FUNCTION_NAME}`);
    });

    it('rejects a lookup that fails', async () => {
      withArn.mockReturnValue(throwError(() => new Error('ResourceNotFoundException')));

      await expect(Sandbox.get({ name: FUNCTION_NAME })).rejects.toThrow('ResourceNotFoundException');
    });

    it('rejects with the reason when aborted', async () => {
      await expect(Sandbox.get({ name: FUNCTION_NAME, signal: AbortSignal.abort('stop') })).rejects.toBe('stop');

      expect(withArn).not.toHaveBeenCalled();
    });

    it('runs commands', async () => {
      jest.spyOn(LambdaClient.prototype, 'send').mockImplementation(() =>
        Promise.resolve({
          $metadata: {},
          EventStream: stream(payload(execFrame(EXEC_STREAM.EXIT, Buffer.from('{"code":0}')))),
        })
      );

      const sandbox = await Sandbox.get({ name: FUNCTION_NAME });

      await expect(sandbox.runCommand('ls')).resolves.toMatchObject({ exitCode: 0 });
    });
  });

  describe('an instance', () => {
    const sandbox: Sandbox = Object.create(SandboxImpl.prototype);

    it('has no extendTimeout', () => {
      expect('extendTimeout' in sandbox).toBe(false);
    });
  });
});

describe('credentials', () => {
  const IMAGE = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:box-bcdf2';
  const given = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret', sessionToken: 'token' };
  const credentials = jest.fn(async () => given);

  // Where a build is, as AWS would say for one that's done, without asking it.
  beforeEach(() =>
    [MicrovmCompute, LambdaCompute].forEach((compute) =>
      jest
        .spyOn(compute.prototype, 'metadata')
        .mockResolvedValue({ name: 'box', runtime: 'aws.microvm', meta: {}, status: 'running' })
    )
  );

  afterEach(() => {
    jest.restoreAllMocks();
    credentials.mockClear();
  });

  // The compute a create with these credentials makes.
  const created = async (asked: () => Promise<typeof given>): Promise<MicrovmCompute> => {
    const create = jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
      this['image'].withArn(IMAGE);
      return Promise.resolve(this);
    });
    await Sandbox.create({ runtime: 'aws.microvm', credentials: asked });
    return create.mock.contexts[0] as MicrovmCompute;
  };

  it("are what a sandbox's AWS clients act as, asked for once for all of them", async () => {
    const compute = await created(credentials);

    for (const client of ['iam', 'microvms', 's3', 'sts'] as const) {
      await expect(compute['image'][client].config.credentials()).resolves.toMatchObject(given);
    }
    await expect(compute['microvms'].config.credentials()).resolves.toMatchObject(given);
    expect(credentials).toHaveBeenCalledTimes(1);
  });

  it('are asked for again once half their life is gone, once for every client asking then', async () => {
    const soon = jest.fn(async () => ({ ...given, expiration: new Date(Date.now()) }));
    const { credentials: replayed } = (await created(soon))['environment'];

    await replayed!();
    await Promise.all([replayed!(), replayed!(), replayed!()]);

    expect(soon).toHaveBeenCalledTimes(3);
  });

  it("aren't asked for again before half their life is gone", async () => {
    const later = jest.fn(async () => ({ ...given, expiration: new Date(Date.now() + 3_600_000) }));
    const { credentials: replayed } = (await created(later))['environment'];

    await replayed!();
    await replayed!();

    expect(later).toHaveBeenCalledTimes(1);
  });

  it('fail only the clients waiting on a failed ask, and the next ask tries again', async () => {
    const flaky = jest.fn(async () => given).mockRejectedValueOnce(new Error('no token'));
    const replay = new Credentials(flaky);

    await expect(Promise.all([replay.provider(), replay.provider()])).rejects.toThrow('no token');
    await expect(replay.provider()).resolves.toEqual(given);
    expect(flaky).toHaveBeenCalledTimes(2);
  });

  it('are asked for again at half their life, measured from when they came', async () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const hour = jest.fn(async () => ({ ...given, expiration: new Date(start + 3_600_000) }));
    const replay = new Credentials(hour);
    await replay.provider();

    now.mockReturnValue(start + 1_799_000);
    await replay.provider();
    expect(hour).toHaveBeenCalledTimes(1);

    now.mockReturnValue(start + 1_800_000);
    await replay.provider();
    expect(hour).toHaveBeenCalledTimes(2);
  });

  it('emit each set they get', async () => {
    const replay = new Credentials(async () => given);
    const seen: unknown[] = [];
    replay.subscribe((each) => seen.push(each));

    await replay.provider();

    expect(seen).toEqual([given]);
  });

  it('reach the image copy and the deploy on aws.lambda', async () => {
    const environment = new SandboxEnvironment({ credentials });
    const registry = new AwsRegistry(environment, environment.log);
    const deployer = new LambdaFunction(
      'Sandbox',
      new LambdaImageService({
        log: environment.log,
        signal: environment.signal,
        name: environment.name,
        version: environment.version,
        credentials,
        rowdy: environment,
      })
    );

    await expect(registry['ecr'].config.credentials()).resolves.toMatchObject(given);
    await expect(deployer['lambda'].config.credentials()).resolves.toMatchObject(given);
  });

  it('go from create, get and list to the compute', async () => {
    const seen: unknown[] = [];
    jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
      seen.push(this['environment'].credentials);
      this['image'].withArn(IMAGE);
      return Promise.resolve(this);
    });
    jest.spyOn(MicrovmCompute.prototype, 'lookup').mockImplementation(function (this: MicrovmCompute) {
      seen.push(this['environment'].credentials);
      this['image'].withArn(IMAGE);
      return Promise.resolve(this);
    });
    const list = jest.spyOn(MicrovmRuntime.prototype, 'list').mockResolvedValue([]);

    await Sandbox.create({ runtime: 'aws.microvm', credentials });
    jest.spyOn(LambdaFunction.prototype, 'withArn').mockImplementation(missing);
    await Sandbox.get({ name: 'box-bcdf2', credentials });
    await Sandbox.list({ runtime: 'aws.microvm', credentials });

    for (const replayed of seen as (() => Promise<unknown>)[]) {
      await expect(replayed()).resolves.toEqual(given);
    }
    expect(seen).toHaveLength(2);
    // Shared and renewed, as create's and get's are.
    const [listed] = list.mock.calls[0]!;
    expect(listed.log).toBeInstanceOf(Logger);
    await expect((listed as SandboxEnvironment).credentials!()).resolves.toEqual(given);
  });

  it("stay undefined without them, for the AWS SDK's own chain", () => {
    expect(new SandboxEnvironment().credentials).toBeUndefined();
  });
});
