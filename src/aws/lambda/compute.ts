import { LambdaClient, ListTagsCommand, paginateListFunctions } from '@aws-sdk/client-lambda';
import {
  catchError,
  concatMap,
  connectable,
  defer,
  EMPTY,
  filter,
  finalize,
  firstValueFrom,
  from,
  fromEvent,
  iif,
  last,
  lastValueFrom,
  map,
  mergeMap,
  Observable,
  of,
  race,
  ReplaySubject,
  shareReplay,
  switchMap,
  takeUntil,
  tap,
  throwError,
  toArray,
} from 'rxjs';
import { ROWDY_LAYERS } from '../../api/internal/layers';
import { Exec, ExecOutput, ExecOutputOptions } from '../../api/types';
import type { AwsSandboxOptions, SandboxMetadata, SandboxUrl } from '../../sandbox';
import type { ExecSpec } from '../../routes';
import { ComputeSpec, SandboxCompute, SandboxError } from '../../sandbox/internal/compute';
import { META_TAG, TAG_KEY_REGEX, TAG_VALUE_REGEX } from '../tags';
import { concurrency } from '../../concurrency';
import type { SandboxEnvironment } from '../../sandbox/internal/environment';
import { CmdId, execOutput } from '../exec';
import type { LambdaFunction } from './index';
import { Attributes, Redact, Trace } from '../../log';
import { isNotFound } from '../shared';

@Trace
export class LambdaCompute implements SandboxCompute {
  static readonly runtime = 'aws.lambda';

  // Only /tmp is writable on Lambda. The XDG directories are the spec's defaults under that HOME.
  static readonly env = {
    HOME: '/tmp',
    XDG_CACHE_HOME: '/tmp/.cache',
    XDG_CONFIG_HOME: '/tmp/.config',
    XDG_DATA_HOME: '/tmp/.local/share',
    XDG_STATE_HOME: '/tmp/.local/state',
  };

  // Lambda takes Timeout in whole seconds, 1 to 900, and MemorySize in whole MB, 128 to 10240.
  static assert({ timeout, memory, meta }: Pick<ComputeSpec, 'timeout' | 'memory' | 'meta'>): void {
    if (!Number.isInteger(timeout / 1000) || timeout < 1000 || timeout > 900_000) {
      throw new RangeError(`timeout must be whole seconds from 1000 to 900000 ms, got ${timeout}`);
    }
    if (!Number.isInteger(memory) || memory < 128 || memory > 10240) {
      throw new RangeError(`memory must be whole MB from 128 to 10240, got ${memory}`);
    }
    Object.entries(meta).forEach(([key, value]) => {
      if (typeof value !== 'string' || !TAG_KEY_REGEX.test(`${META_TAG}${key}`) || !TAG_VALUE_REGEX.test(value)) {
        throw new RangeError(`meta must be what AWS takes in a tag, got ${key}=${value}`);
      }
    });
  }

  static compute(environment: SandboxEnvironment): LambdaCompute {
    return new LambdaCompute(environment);
  }

  @Attributes({ self: () => ({ 'rowdy.sandbox.runtime': 'aws.lambda' }) })
  static async list({ credentials, signal }: SandboxEnvironment): Promise<SandboxMetadata[]> {
    const lambda = new LambdaClient({ credentials });
    const listed$ = from(paginateListFunctions({ client: lambda }, {})).pipe(
      concatMap(({ Functions = [] }) => Functions),
      // Only a function deployed as a sandbox runs commands.
      filter(({ Environment: env }) => env?.Variables?.ROWDY_SANDBOX === 'true'),
      mergeMap(
        ({ FunctionArn, FunctionName, State }) =>
          from(lambda.send(new ListTagsCommand({ Resource: FunctionArn }))).pipe(
            map(
              ({ Tags }): SandboxMetadata => ({
                name: FunctionName!,
                runtime: 'aws.lambda',
                status: State === 'Failed' ? 'failed' : State === 'Pending' ? 'pending' : 'running',
                meta: Object.fromEntries(
                  Object.entries(Tags ?? {})
                    .filter(([key]) => key.startsWith(META_TAG))
                    .map(([key, value]) => [key.slice(META_TAG.length), value])
                ),
              })
            )
          ),
        concurrency()
      ),
      toArray(),
      finalize(() => lambda.destroy())
    );
    return lastValueFrom(
      race(
        iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
          switchMap(() => throwError(() => signal.reason))
        ),
        listed$
      )
    );
  }

  readonly stoppable = false;

  // The deployer is most of rowdy, CLI included, so it loads only once a sandbox runs on Lambda.
  private lambda$: Observable<LambdaFunction>;
  private lambda?: LambdaFunction;

  private credentials: AwsSandboxOptions['credentials'];
  private functionArn?: string;

  constructor(environment: SandboxEnvironment) {
    const { log, signal, name, version, credentials } = environment;
    this.credentials = credentials;
    this.lambda$ = defer(() => Promise.all([import('./index'), import('./image')])).pipe(
      map(
        ([{ LambdaFunction }, { LambdaImageService }]) =>
          new LambdaFunction(
            'Sandbox',
            new LambdaImageService({ log, signal, name, version, credentials, rowdy: environment }).withLayersFrom([
              ROWDY_LAYERS,
            ])
          )
      ),
      tap((lambda) => (this.lambda = lambda)),
      shareReplay(1)
    );
  }

  // The function's ARN has the account in it, so only its name leaves rowdy.
  get sandboxId(): string {
    return this.arn.split(':').pop()!;
  }

  private get arn(): string {
    // A deleted sandbox keeps its id, as one on aws.microvm does.
    const FunctionArn = this.lambda?.State.FunctionArn ?? this.functionArn;
    if (!FunctionArn) {
      throw new Error('Sandbox has no function');
    }
    return FunctionArn;
  }

  @Redact({ args: (spec: ComputeSpec) => [{ ...spec, env: '[env]' }] })
  async create(
    { image, name, timeout, memory, env, meta, layersFrom }: ComputeSpec,
    signal: AbortSignal
  ): Promise<this> {
    const created$ = this.lambda$.pipe(
      switchMap((lambda) => {
        lambda.imageService = lambda.imageService.withLayersFrom([ROWDY_LAYERS, ...layersFrom]);
        lambda
          .withImage(image)
          .withCommand([])
          .withTimeout(timeout / 1000)
          .withMemory(memory)
          // The suffix keeps a sandbox off a function deployed any other way, whose exec must stay off.
          .withName(name);
        Object.entries(env).forEach(([key, value]) => lambda.withEnvironment(key, value));
        Object.entries(meta).forEach(([key, value]) => lambda.withTag(`${META_TAG}${key}`, value));
        return defer(() => lambda.observe());
      }),
      last(),
      map(() => {
        this.functionArn = this.lambda?.State.FunctionArn;
        return this;
      })
    );
    return lastValueFrom(
      race(
        iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
          switchMap(() => throwError(() => signal.reason))
        ),
        created$
      )
    );
  }

  async attach(sandboxId: string, meta: Record<string, string> = {}, signal: AbortSignal): Promise<this | undefined> {
    const attached$ = this.lambda$.pipe(
      switchMap((lambda) => lambda.withArn(sandboxId)),
      catchError((error) => (isNotFound(error) ? EMPTY : throwError(() => error))),
      map((lambda) => {
        const { Configuration, Tags } = lambda.Status;
        // A value that isn't a string, like an undefined one, matches no sandbox.
        const matches = Object.entries(meta).every(
          ([key, value]) => typeof value === 'string' && Tags?.[`${META_TAG}${key}`] === value
        );
        // Exec is refused on any other function, so a handle to one could never run a command.
        if (Configuration?.Environment?.Variables?.ROWDY_SANDBOX !== 'true' || !matches) {
          throw new SandboxError(`Not a sandbox: ${sandboxId}`);
        }
        this.functionArn = lambda.State.FunctionArn;
        return this;
      })
    );
    return lastValueFrom(
      race(
        iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
          switchMap(() => throwError(() => signal.reason))
        ),
        attached$
      ),
      { defaultValue: undefined }
    );
  }

  @Redact({
    args: (spec: ExecSpec) => [{ ...spec, env: spec.env && '[env]' }],
  })
  async exec(spec: ExecSpec, signal: AbortSignal): Promise<Exec> {
    // An abort that came first sends no event, so nothing below would see it.
    signal.throwIfAborted();
    if (spec.detached) {
      throw new SandboxError('detached is not implemented on runtime aws.lambda');
    }
    // Followed until the command exits or the signal aborts, whether or not its frames are read.
    const exec$ = connectable(
      this.lambda$.pipe(
        switchMap((lambda) => lambda.exec({ apiVersion: 'rowdy.run/v1alpha1', kind: 'Exec', spec, status: undefined })),
        takeUntil(fromEvent(signal, 'abort'))
      ),
      { connector: () => new ReplaySubject<Exec>(1), resetOnDisconnect: false }
    );
    // Subscribed before connecting, so an abort rejects with its reason, not with the handle's end.
    const handle = firstValueFrom(
      race(
        iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
          switchMap(() => throwError(() => signal.reason))
        ),
        exec$
      )
    );
    exec$.connect();
    return handle;
  }

  // A command's output is the sandbox's, and can be anything.
  @Redact(() => '[output]')
  async output(cmdId: string, options?: ExecOutputOptions): Promise<ExecOutput> {
    const output$ = this.lambda$.pipe(
      switchMap((lambda) => {
        const { day, version, vm, exec } = CmdId.parse(cmdId, this.sandboxId);
        const [, , , region, account] = this.arn.split(':');
        const logGroup = lambda.Status.Configuration?.LoggingConfig?.LogGroup;
        return execOutput(
          `arn:aws:logs:${region}:${account}:log-group:${logGroup}`,
          { logStreamNamePrefix: `${day}/[${version}]${vm}`, exec },
          options,
          this.credentials
        );
      })
    );
    return lastValueFrom(output$);
  }

  async stop(): Promise<this> {
    throw new SandboxError('stop is not implemented on runtime aws.lambda');
  }

  async suspend(): Promise<this> {
    throw new SandboxError('suspend is not implemented on runtime aws.lambda');
  }

  async resume(): Promise<this> {
    throw new SandboxError('resume is not implemented on runtime aws.lambda');
  }

  async status(): Promise<SandboxMetadata> {
    const status$ = this.lambda$.pipe(
      map((lambda): SandboxMetadata => {
        const { Configuration, Tags } = lambda.Status;
        const { State, StateReason } = Configuration ?? {};
        return {
          name: this.sandboxId,
          runtime: 'aws.lambda',
          meta: Object.fromEntries(
            Object.entries(Tags ?? {})
              .filter(([key]) => key.startsWith(META_TAG))
              .map(([key, value]) => [key.slice(META_TAG.length), value])
          ),
          status: State === 'Failed' ? 'failed' : State === 'Pending' ? 'pending' : 'running',
          ...(State === 'Failed' ? { reason: StateReason } : {}),
        };
      })
    );
    return lastValueFrom(status$);
  }

  async delete(): Promise<this> {
    return lastValueFrom(
      this.lambda$.pipe(
        // Deleted already, by this handle.
        switchMap((lambda) => (lambda.State.FunctionArn ? lambda.delete() : of(lambda))),
        last(),
        map(() => this)
      )
    );
  }

  async writeFile(): Promise<void> {
    throw new SandboxError('files are not implemented on runtime aws.lambda');
  }

  async readFile(): Promise<Buffer | null> {
    throw new SandboxError('files are not implemented on runtime aws.lambda');
  }

  async mkDir(): Promise<void> {
    throw new SandboxError('files are not implemented on runtime aws.lambda');
  }

  async url(): Promise<SandboxUrl> {
    throw new SandboxError('url is not implemented on runtime aws.lambda');
  }
}
