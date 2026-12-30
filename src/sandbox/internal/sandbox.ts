import type {
  Command,
  CommandFinished,
  DetachedRunCommandParams,
  CommandOutput,
  CommandOutputOptions,
  FileOptions,
  ReadFile,
  WriteFile,
  RunCommandOptions,
  RunCommandParams,
  Runtime,
  Runtimes,
  RowdyOptions,
  Sandbox,
  SandboxBuildOptions,
  SandboxImage,
  SandboxList,
  SandboxListOptions,
  SandboxLookup,
  SandboxMetadata,
  SandboxOptions,
  AwsOptions,
  SecretOptions,
  SandboxUrl,
  UrlOptions,
} from '..';
import { isAxiosError } from 'axios';
import { posix } from 'path';
import {
  catchError,
  concat,
  concatWith,
  connectable,
  EMPTY,
  filter,
  mergeAll,
  finalize,
  defaultIfEmpty,
  defer,
  first,
  firstValueFrom,
  from,
  fromEvent,
  ignoreElements,
  iif,
  lastValueFrom,
  map,
  concatMap,
  merge,
  mergeMap,
  NEVER,
  Observable,
  of,
  race,
  scan,
  reduce,
  ReplaySubject,
  switchMap,
  take,
  takeUntil,
  tap,
  throwError,
  toArray,
} from 'rxjs';
import type { Exec, ExecFrame } from '../../api/types';
import { SandboxEnvironment } from './environment';
import { Attributes, maskUrl, Redact, Trace } from '../../log';
import { ATTR_CONTAINER_IMAGE_NAME, ATTR_FILE_PATH, ATTR_FILE_SIZE, ATTR_URL_FULL, ATTR_URL_PORT } from './semconv';
import { humanize } from '../../aws/errors';
import { SandboxUrlImpl } from './url';
import { LambdaRuntime } from '../../aws/lambda/compute';
import { MicrovmImage } from '../../aws/microvm/index';
import { MicrovmRuntime } from '../../aws/microvm/compute';
import { EXEC_STREAM } from '../../proxy/frames';
import {
  ByName,
  DEFAULTS,
  ISandboxCompute,
  ISandboxRuntime,
  WithRuntime,
  RuntimeContext,
  SandboxError,
} from './compute';
import { SandboxPromiseImpl } from './create';
import { Credentials } from '../../aws/credentials';
import { DeleteRoleCommand, DeleteRolePolicyCommand, IAMClient, paginateListRoles } from '@aws-sdk/client-iam';
import { isMicrovmImageArn, isNotFound, PLATFORMS, ROWDY_PLATFORM, SANDBOX_ROLE_PATH } from '../../aws/shared';

// Kubernetes' alphabet for generated names: no vowels, so a name spells no words.
const ALPHANUMS = 'bcdfghjklmnpqrstvwxz2456789';

/** Kubernetes' ComputeHash: FNV-1a 32 over the template, its decimal digits encoded with SafeEncodeString. */
export const computeHash = (template: string): string => {
  const hash = Buffer.from(template).reduce((sum, byte) => Math.imul(sum ^ byte, 16777619) >>> 0, 2166136261);
  return [...String(hash)].map((digit) => ALPHANUMS[digit.charCodeAt(0) % ALPHANUMS.length]).join('');
};

/** An AxiosError carries its request headers and sockets into a caller's logs: its method, URL and status alone. */
const withoutRequest = (error: unknown): unknown =>
  isAxiosError(error)
    ? new Error(
        // Without a response, what failed is in the message.
        `${error.config?.method?.toUpperCase()} ${maskUrl(error.config?.url ?? '')}: ${error.response?.status ?? (error.message || error.code)}`
      )
    : error;

const RUNTIMES: Record<Runtime, ISandboxRuntime<string, object>> = {
  'aws.lambda': new LambdaRuntime(),
  'aws.microvm': new MicrovmRuntime(),
};

/** What a sandbox's runtime is handed: its environment, and what its runtime gets of it. */
type Prepared = { environment: SandboxEnvironment; context: RuntimeContext<object> };
/**
 * What a command wrote, in bytes, to each of stdout and stderr, and, from a host that says, when it was spawned, with its
 * pid, and first wrote, in milliseconds since the epoch by the host's clock.
 */
type OutputBytes = { stdout: number; stderr: number; spawned?: number; pid?: number; output?: number };

@Trace
export class SandboxImpl<R extends string = string> implements Sandbox<R> {
  readonly runtime: R;
  private environment: SandboxEnvironment;
  private compute: ISandboxCompute<R>;
  // Its fields, as its runtime said when last asked, or as its listing said: its only own enumerable properties, so a
  // spread, Object.assign or structuredClone copies them and nothing of its environment or clients.
  name!: string;
  meta!: Record<string, string>;
  status!: SandboxMetadata['status'];
  reason?: string;
  startedAt?: Date;
  expiresAt?: Date;
  memory?: number;
  timeout?: number;

  // A sandbox is made once its runtime has it, from its compute and what its runtime first said of it.
  private constructor(
    runtime: ISandboxRuntime<R, object>,
    { environment }: Prepared,
    compute: ISandboxCompute<R>,
    metadata: SandboxMetadata<string>
  ) {
    this.runtime = runtime.runtime;
    this.environment = environment;
    this.compute = compute;
    Object.defineProperties(this, { environment: { enumerable: false }, compute: { enumerable: false } });
    this.update(metadata);
    // Its signal stops it, where it can stop.
    if (compute.stoppable) {
      environment.signal.addEventListener(
        'abort',
        () => void compute.stop().catch((error) => environment.log.warn('Sandbox Stop Failed', { error })),
        { once: true }
      );
    }
  }

  /**
   * What a sandbox's runtime is handed, made before there's a sandbox: `given` is what the caller passed, with what the
   * runtime adds.
   */
  private static prepare(
    runtime: ISandboxRuntime<string, object>,
    given: object & Pick<SandboxOptions<string>, 'logLevel' | 'loggerProvider' | 'pollInterval' | 'signal'>
  ): Prepared {
    const { logLevel, loggerProvider, pollInterval, signal } = given;
    const aws = Object.values<ISandboxRuntime<string, object>>(RUNTIMES).includes(runtime);
    // rowdy's runtimes are AWS's: their credentials are shared and renewed halfway to expiration.
    const { credentials } = given as AwsOptions;
    const shared = aws && credentials ? new Credentials(credentials) : undefined;
    const environment = new SandboxEnvironment({
      signal,
      pollInterval,
      credentials: shared?.provider,
      loggerProvider,
      logLevel,
    });
    const { log } = environment;
    // One of rowdy's runs in its environment; another runtime gets what it adds as the caller gave it.
    return { environment, context: aws ? environment : { ...given, signal: environment.signal, pollInterval, log } };
  }

  // A logLevel alone asks for rowdy's lines, on stderr, from this call's own span on.
  @Trace((options?: RowdyOptions) => ({
    ...options,
    loggerProvider: options?.loggerProvider ?? (options?.logLevel ? 'stderr' : undefined),
  }))
  @Attributes({
    args: (options?: SandboxOptions<string>) => ({
      [ATTR_CONTAINER_IMAGE_NAME]: options?.image ?? DEFAULTS.image,
      // In MB and milliseconds, as create takes them.
      'rowdy.sandbox.memory': options?.memory ?? DEFAULTS.memory,
      'rowdy.sandbox.timeout': options?.timeout ?? DEFAULTS.timeout,
    }),
    result: (sandbox: SandboxImpl) => ({
      'rowdy.sandbox.name': sandbox.name,
      'rowdy.sandbox.runtime': sandbox.runtime,
      'rowdy.sandbox.status': sandbox.status,
    }),
  })
  static create<N extends string = Runtime, X extends object = AwsOptions>(
    options?: ByName<Runtimes, SandboxOptions<N>> | WithRuntime<SandboxOptions<N>, N, X>
  ): SandboxPromiseImpl<N> {
    // A name is one of rowdy's runtimes; a runtime of the caller's own is passed itself.
    const runtime: ISandboxRuntime<N, object> | undefined =
      typeof options?.runtime === 'object'
        ? options.runtime
        : // A name is one of rowdy's, whose R is that name.
          (RUNTIMES[(options?.runtime ?? 'aws.microvm') as Runtime] as ISandboxRuntime<N, object> | undefined);
    if (!runtime) throw new SandboxError(`Not one of rowdy's runtimes: ${options?.runtime}`);
    const prepared = SandboxImpl.prepare(runtime, options ?? {});
    const { signal } = prepared.environment;

    const created = lastValueFrom(
      defer(() => {
        const image = options?.image ?? DEFAULTS.image;
        const timeout = options?.timeout ?? DEFAULTS.timeout;
        const memory = options?.memory ?? DEFAULTS.memory;
        const env = { ...runtime.env, ...options?.env };

        const meta = options?.meta ?? {};
        const layersFrom = options?.layersFrom ?? [];

        runtime.assert({ timeout, memory, env, meta });

        if (isMicrovmImageArn(image)) {
          if (runtime.runtime === 'aws.lambda')
            throw new SandboxError(`aws.lambda can't run a microVM image: ${image}`);
          const fixed = (['memory', 'layersFrom'] as const).filter((option) => options?.[option] !== undefined);
          if (fixed.length) {
            throw new SandboxError(
              `A microVM image has its own ${fixed.join(' and ')}: leave out ${fixed.join(' and ')}`
            );
          }
        }

        // The same options reuse a function, and different ones share no env or config. No meta, layers or platform hash
        // as before.
        const isOtherPlatform = runtime.runtime === 'aws.microvm' && ROWDY_PLATFORM !== 'linux/amd64';
        const suffix = computeHash(
          JSON.stringify({
            runtime: runtime.runtime,
            image,
            timeout,
            memory,
            env: Object.entries(env).sort(),
            ...(Object.keys(meta).length ? { meta: Object.entries(meta).sort() } : {}),
            ...(layersFrom.length ? { layersFrom } : {}),
            ...(isOtherPlatform ? { platform: ROWDY_PLATFORM } : {}),
          })
        );

        // TODO: a generated suffix, once a sandbox can be deleted: a new name is a new function and role on every create.
        // Kubernetes' generateName suffix: 5 random characters.
        // const suffix = Array.from({ length: 5 }, () => ALPHANUMS[randomInt(ALPHANUMS.length)]).join('');

        // A host's role scopes sandboxes to sandbox-*, so every name starts with it, once. What follows is what each AWS
        // name made from it takes, and short enough that a function's, at most 64, is never cut.
        const given = (options?.name ?? '')
          .replace(/[^a-zA-Z0-9-]+/g, '-')
          .replace(/^-*(sandbox(-+|$))?/, '')
          .slice(0, 45)
          .replace(/-+$/, '');
        const name = ['sandbox', given, suffix].filter(Boolean).join('-');

        return race(
          iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
            switchMap(() => throwError(() => signal.reason))
          ),
          defer(() =>
            runtime.create(
              { image, name, timeout, memory, env, meta, layersFrom, wait: options?.wait ?? true },
              prepared.context,
              signal
            )
          ).pipe(switchMap(async (compute) => new SandboxImpl(runtime, prepared, compute, await compute.metadata())))
        );
      }).pipe(
        catchError((error) => throwError(() => withoutRequest(error))),
        // A failed step leaves the others in flight until the environment aborts.
        tap({ error: (error) => prepared.environment.abort.abort(error) })
      )
    );

    // What a person reads says what to do next. Tools tell a model their own way.
    return new SandboxPromiseImpl(
      created.catch((error) => {
        throw humanize(error);
      })
    );
  }

  // A logLevel alone asks for rowdy's lines, on stderr, from this call's own span on.
  @Trace((options: SandboxBuildOptions) => ({
    ...options,
    loggerProvider: options.loggerProvider ?? (options.logLevel ? 'stderr' : undefined),
  }))
  @Attributes({
    args: (options: SandboxBuildOptions) => ({
      [ATTR_CONTAINER_IMAGE_NAME]: options.image,
      'rowdy.sandbox.memory': options.memory ?? DEFAULTS.memory,
    }),
  })
  static async build(options: SandboxBuildOptions): Promise<SandboxImage> {
    const { image, name, memory = DEFAULTS.memory, platform = ROWDY_PLATFORM } = options;
    const runtime = RUNTIMES['aws.microvm'];
    runtime.assert({ memory });
    if (!PLATFORMS.includes(platform)) {
      throw new RangeError(`platform must be ${PLATFORMS.join(' or ')}, got ${platform}`);
    }
    const { environment } = SandboxImpl.prepare(runtime, options);
    const { signal } = environment;
    const microvmImage = new MicrovmImage(environment)
      .withImage(image, [], [])
      .withoutRowdyLayer()
      .withPlatform(platform)
      .withMemory(memory)
      .withPrebuild(name);

    await lastValueFrom(
      microvmImage
        .observe()
        .pipe(
          takeUntil(
            iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
              switchMap(() => throwError(() => signal.reason))
            )
          )
        )
    ).catch((error) => {
      // A failed step leaves the others in flight until the environment aborts.
      environment.abort.abort(error);
      throw humanize(withoutRequest(error));
    });

    const { ImageArn: arn, ImageVersion: version } = microvmImage.State;
    return { name: arn!.split(':').pop()!, arn: arn!, version: version! };
  }

  // A logLevel alone asks for rowdy's lines, on stderr, from this call's own span on.
  @Trace((lookup: RowdyOptions & { name: string }) => ({
    ...lookup,
    loggerProvider: lookup.loggerProvider ?? (lookup.logLevel ? 'stderr' : undefined),
  }))
  @Attributes({
    args: (lookup: SandboxLookup<string>) => ({ 'rowdy.sandbox.name': lookup.name }),
    result: (sandbox: SandboxImpl) => ({
      'rowdy.sandbox.runtime': sandbox.runtime,
      'rowdy.sandbox.status': sandbox.status,
    }),
  })
  static async get<N extends string = Runtime, X extends object = AwsOptions>(
    lookup: ByName<Runtimes, SandboxLookup<N>> | WithRuntime<SandboxLookup<N>, N, X>
  ): Promise<SandboxImpl<N>> {
    const { name, meta, runtime: only } = lookup;
    // A sandbox's name doesn't say its runtime, so the sandbox is whichever of rowdy's runtimes has it.
    // A name is one of rowdy's, whose R is that name.
    const runtimes = (
      only === undefined ? Object.values(RUNTIMES) : [typeof only === 'object' ? only : RUNTIMES[only as Runtime]]
    ) as (ISandboxRuntime<N, object> | undefined)[];
    if (runtimes.some((runtime) => !runtime)) throw new SandboxError(`Not one of rowdy's runtimes: ${only}`);
    // Its meta as each runtime takes it. A value that isn't a string matches no sandbox, so isn't a runtime's to refuse.
    const strings = Object.fromEntries(Object.entries(meta ?? {}).filter(([, value]) => typeof value === 'string'));
    runtimes.forEach((runtime) => runtime!.assert({ meta: strings }));
    const tries = runtimes.map((runtime) => ({ runtime: runtime!, prepared: SandboxImpl.prepare(runtime!, lookup) }));
    type Tried = { found?: SandboxImpl<N>; error?: unknown };

    return lastValueFrom(
      iif(
        // A name, never an ARN or a path to something else in the account.
        () => !name || /[:/]/.test(name),
        throwError(() => new SandboxError(`Not a sandbox: ${name}`)),
        from(tries).pipe(
          mergeMap(({ runtime, prepared }) => {
            const { signal } = prepared.environment;
            return race(
              iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
                switchMap(() => throwError(() => signal.reason))
              ),
              defer(() => runtime.lookup(name, prepared.context, signal)).pipe(
                // This runtime has none by that name.
                filter((compute) => compute !== undefined),
                switchMap(async (compute) => {
                  const metadata = await compute.metadata();
                  // The caller's only if its meta has every entry given, whatever the runtime: a value that isn't a
                  // string matches no sandbox.
                  const owned = Object.entries(meta ?? {}).every(
                    ([key, value]) => typeof value === 'string' && metadata.meta[key] === value
                  );
                  if (!owned) throw new SandboxError(`Not a sandbox: ${name}`);
                  return new SandboxImpl(runtime, prepared, compute, metadata);
                })
              )
            ).pipe(
              map((found): Tried => ({ found })),
              // This runtime has no sandbox by that name.
              defaultIfEmpty({} as Tried),
              catchError((error) => {
                prepared.environment.log.debug('Sandbox Not Found', { runtime: runtime.runtime, name, error });
                return of<Tried>({ error });
              })
            );
          }),
          scan((tried, each) => [...tried, each], [] as Tried[]),
          first((tried) => tried.some(({ found }) => found) || tried.length === tries.length),
          map((tried) => {
            const found = tried.find(({ found }) => found)?.found;
            if (found) return found;
            // A runtime without it has no error: only another runtime's failure is worth saying.
            const errors = tried.flatMap(({ error }) => (error === undefined ? [] : [error]));
            // Anything but missing is what to say. A runtime the caller may not use denies every id, so another
            // runtime's error says more.
            const refused =
              errors.find(
                (error) =>
                  !isNotFound(error) &&
                  !['AccessDenied', 'AccessDeniedException'].includes(`${(error as { name?: string })?.name}`)
              ) ?? errors.find((error) => !isNotFound(error));
            if (refused) throw refused;
            // AWS's own message names the ARN, and so the account.
            throw Object.assign(new SandboxError(`No sandbox named ${name}`), {
              name: 'ResourceNotFoundException',
            });
          })
        )
      )
    ).catch((error) => {
      throw humanize(error);
    });
  }

  // A logLevel alone asks for rowdy's lines, on stderr, from this call's own span on.
  @Trace((options?: RowdyOptions) => ({
    ...options,
    loggerProvider: options?.loggerProvider ?? (options?.logLevel ? 'stderr' : undefined),
  }))
  @Attributes({
    // Without one, every runtime.
    args: (options?: SandboxListOptions<string> | WithRuntime<SandboxListOptions<string>, string, object>) => ({
      'rowdy.sandbox.runtime': typeof options?.runtime === 'object' ? options.runtime.runtime : options?.runtime,
    }),
    result: ({ sandboxes }: SandboxList<string>) => ({ 'rowdy.sandbox.count': sandboxes.length }),
  })
  static async list<N extends string = Runtime, X extends object = AwsOptions>(
    options: ByName<Runtimes, SandboxListOptions<N>> | WithRuntime<SandboxListOptions<N>, N, X> = {}
  ): Promise<SandboxList<N>> {
    const { runtime, meta = {}, signal } = options;
    // A listed sandbox outlives the listing: its signal aborts the listing, never the sandboxes.
    const given = { ...options, signal: undefined };
    // A name is one of rowdy's, whose R is that name.
    const runtimes = (
      runtime === undefined
        ? Object.values(RUNTIMES)
        : [typeof runtime === 'object' ? runtime : RUNTIMES[runtime as Runtime]]
    ) as (ISandboxRuntime<N, object> | undefined)[];
    if (runtimes.some((each) => !each)) throw new SandboxError(`Not one of rowdy's runtimes: ${runtime}`);
    // Its meta as each runtime takes it. A value that isn't a string matches no sandbox, so isn't a runtime's to refuse.
    const strings = Object.fromEntries(Object.entries(meta).filter(([, value]) => typeof value === 'string'));
    runtimes.forEach((each) => each!.assert({ meta: strings }));

    return lastValueFrom(
      race(
        signal
          ? iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
              switchMap(() => throwError(() => signal.reason))
            )
          : NEVER,
        merge(
          ...runtimes.map((each) => {
            const prepared = SandboxImpl.prepare(each!, given);
            return defer(() => each!.list(prepared.context)).pipe(
              mergeAll(),
              // A listed compute is its own first answer.
              map((compute) => new SandboxImpl(each!, prepared, compute, compute))
            );
          })
        ).pipe(
          // A value that isn't a string, like an undefined one, matches no sandbox.
          filter((found) =>
            Object.entries(meta).every(([key, value]) => typeof value === 'string' && found.meta[key] === value)
          ),
          toArray()
        )
      )
    ).then(
      // Every sandbox is on one page for now, so there's never a next.
      (sandboxes): SandboxList<N> => {
        const page = { sandboxes, pagination: { count: sandboxes.length, next: null } };
        return {
          ...page,
          async *[Symbol.asyncIterator]() {
            yield* sandboxes;
          },
          async *pages() {
            yield page;
          },
          toArray: async () => sandboxes,
        };
      },
      (error) => {
        throw humanize(error);
      }
    );
  }

  // Its fields, not its environment and clients.
  toJSON(): SandboxMetadata<R, string> {
    const { name, runtime, meta, status, reason, startedAt, expiresAt, memory, timeout } = this;
    return {
      name,
      runtime,
      meta,
      status,
      reason,
      startedAt: startedAt?.toISOString(),
      expiresAt: expiresAt?.toISOString(),
      memory,
      timeout,
    };
  }

  // What console.log and util.inspect show: its fields, as toJSON's, without node:util, which a Worker may lack.
  [Symbol.for('nodejs.util.inspect.custom')](): SandboxMetadata<R> {
    const { name, runtime, meta, status, reason, startedAt, expiresAt, memory, timeout } = this;
    return { name, runtime, meta, status, reason, startedAt, expiresAt, memory, timeout };
  }

  runCommand(cmd: string, args?: string[], options?: RunCommandOptions): Promise<CommandFinished>;
  runCommand(params: DetachedRunCommandParams): Promise<Command>;
  runCommand(params: RunCommandParams): Promise<CommandFinished>;
  // Never what it printed, its args or its env: they're the sandbox's, and can carry secrets.
  @Attributes({
    self: (self: SandboxImpl) => ({
      'rowdy.sandbox.name': self.name,
      'rowdy.sandbox.runtime': self.runtime,
      'rowdy.sandbox.status': self.status,
    }),
    args: (command: string | RunCommandParams | DetachedRunCommandParams, args?: string[]) => ({
      // The string form's command, or the params form's cmd, as given: no args.
      ...(typeof command === 'string' ? { 'rowdy.command.line': command } : { 'rowdy.command.cmd': command.cmd }),
      // The command included.
      'rowdy.command.args.count': 1 + ((typeof command === 'string' ? args : command.args)?.length ?? 0),
      'rowdy.command.cwd': typeof command === 'string' ? undefined : command.cwd,
      'rowdy.command.detached': typeof command !== 'string' && !!command.detached,
    }),
    // A detached command has no exit code yet.
    result: ({ cmdId, exitCode, truncated }: CommandFinished | Command) => ({
      'rowdy.command.id': cmdId,
      'rowdy.command.exit.code': exitCode,
      'rowdy.command.truncated': truncated,
    }),
  })
  @Redact({
    args: (
      command: string | RunCommandParams | DetachedRunCommandParams,
      args?: string[],
      options?: RunCommandOptions
    ) => [typeof command === 'string' ? command : { ...command, env: command.env && '[env]' }, args, options],
  })
  async runCommand(
    command: string | RunCommandParams | DetachedRunCommandParams,
    args?: string[],
    options?: RunCommandOptions
  ): Promise<CommandFinished | Command> {
    const params = typeof command === 'string' ? { cmd: command, args, ...options } : command;
    // The sandbox's signal covers its commands too.
    const signal = params.signal ? AbortSignal.any([params.signal, this.environment.signal]) : this.environment.signal;
    const exec$ = defer(() =>
      this.compute.exec(
        { cmd: params.cmd, args: params.args, cwd: params.cwd, env: params.env, detached: params.detached },
        signal
      )
    );
    const written = tap<ExecFrame>(({ stream, payload }) => {
      if (stream === EXEC_STREAM.STDOUT) params.stdout?.write(payload);
      if (stream === EXEC_STREAM.STDERR) params.stderr?.write(payload);
    });
    const aborted$ = iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
      switchMap(() => throwError(() => signal.reason))
    );

    if (params.detached) {
      // Followed until the command exits or the signal lets go, whoever awaits the handle.
      // The handle, then how much it wrote once its output ends.
      const following$ = connectable(
        exec$.pipe(
          switchMap((exec) =>
            merge(
              of(exec),
              from(exec.frames).pipe(
                written,
                reduce(
                  (bytes: OutputBytes, { stream, payload }) => ({
                    ...bytes,
                    ...(stream === EXEC_STREAM.TIMING && JSON.parse(payload.toString())),
                    stdout: bytes.stdout + (stream === EXEC_STREAM.STDOUT ? payload.length : 0),
                    stderr: bytes.stderr + (stream === EXEC_STREAM.STDERR ? payload.length : 0),
                  }),
                  { stdout: 0, stderr: 0 }
                )
              )
            )
          ),
          takeUntil(fromEvent(signal, 'abort'))
        ),
        { connector: () => new ReplaySubject<Exec | OutputBytes>(2), resetOnDisconnect: false }
      );
      following$.connect();
      return firstValueFrom(race(aborted$, following$.pipe(filter((each): each is Exec => 'cmdId' in each)))).then(
        // Its wait() resolves once the output it wrote has reached stdout and stderr too, and says the command's own
        // result whether or not they took it.
        (exec): Command => {
          const { wait } = exec;
          return Object.assign(exec, {
            wait: () =>
              this.waitCommand(
                exec.cmdId,
                following$.pipe(
                  filter((each): each is OutputBytes => !('cmdId' in each)),
                  catchError(() => EMPTY),
                  defaultIfEmpty(undefined)
                ),
                () => wait.call(exec)
              )
                .then(([finished]) => finished)
                .catch((error) => {
                  throw humanize(error);
                }),
          });
        },
        (error) => {
          throw humanize(error);
        }
      );
    }

    return lastValueFrom(
      race(
        aborted$,
        // Only while a command runs, and only where it can stop: a listener cancels Node's default exit. It's gone
        // after the first, so a second Ctrl+C force-quits.
        this.compute.stoppable
          ? fromEvent(process, 'SIGINT').pipe(
              take(1),
              tap(() => this.interrupted()),
              ignoreElements(),
              // Completing would end the race: the command's own rejection is what the caller gets.
              concatWith(NEVER)
            )
          : NEVER,
        exec$.pipe(switchMap((exec) => merge(from(exec.frames).pipe(written, ignoreElements()), from(exec.wait()))))
      )
    ).catch((error) => {
      throw humanize(error);
    });
  }

  // A detached command's wait, which outlives runCommand's span: how it ended and how much it wrote, never what.
  @Attributes({
    self: (self: SandboxImpl) => ({
      'rowdy.sandbox.name': self.name,
      'rowdy.sandbox.runtime': self.runtime,
    }),
    args: (cmdId: string) => ({ 'rowdy.command.id': cmdId }),
    result: ([{ exitCode, truncated }, bytes]: [CommandFinished, OutputBytes | undefined]) => ({
      'rowdy.command.exit.code': exitCode,
      'rowdy.command.truncated': truncated,
      'rowdy.command.stdout.bytes': bytes?.stdout,
      'rowdy.command.stderr.bytes': bytes?.stderr,
      'rowdy.command.pid': bytes?.pid,
      // By the host's clock, beside the command's own log.
      'rowdy.command.spawned.at': bytes?.spawned === undefined ? undefined : new Date(bytes.spawned).toISOString(),
      'rowdy.command.first_output.ms':
        bytes?.spawned === undefined || bytes.output === undefined ? undefined : bytes.output - bytes.spawned,
    }),
  })
  private async waitCommand(
    _cmdId: string,
    bytes$: Observable<OutputBytes | undefined>,
    wait: () => Promise<CommandFinished>
  ): Promise<[CommandFinished, OutputBytes | undefined]> {
    return lastValueFrom(
      bytes$.pipe(
        switchMap((bytes) =>
          from(wait()).pipe(map((finished): [CommandFinished, OutputBytes | undefined] => [finished, bytes]))
        )
      )
    );
  }

  @Attributes({
    self: (self: SandboxImpl) => ({
      'rowdy.sandbox.name': self.name,
      'rowdy.sandbox.runtime': self.runtime,
      'rowdy.sandbox.status': self.status,
    }),
    // How many and how much, never where or what.
    args: (files: WriteFile[]) => ({
      'rowdy.files.count': files.length,
      'rowdy.files.size': files.reduce(
        (sum, { content }) => sum + (typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength),
        0
      ),
    }),
  })
  @Redact({
    args: (files: WriteFile[], options?: FileOptions) => [files.map(({ path, mode }) => ({ path, mode })), options],
  })
  async writeFiles(files: WriteFile[], options?: FileOptions): Promise<void> {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.environment.signal])
      : this.environment.signal;
    // In order, so a file can follow the one it needs.
    await lastValueFrom(
      from(files).pipe(
        concatMap(({ path, content, mode }) =>
          this.compute.writeFile(path, typeof content === 'string' ? Buffer.from(content) : content, mode, signal)
        ),
        defaultIfEmpty(undefined)
      )
    ).catch((error) => {
      throw humanize(error);
    });
  }

  @Attributes({
    self: (self: SandboxImpl) => ({
      'rowdy.sandbox.name': self.name,
      'rowdy.sandbox.runtime': self.runtime,
      'rowdy.sandbox.status': self.status,
    }),
    args: ({ path, cwd, offset, length }: ReadFile) => ({
      [ATTR_FILE_PATH]: cwd ? posix.resolve(cwd, path) : path,
      'rowdy.file.offset': offset,
      'rowdy.file.length': length,
    }),
    // Its size only, never what's in it.
    result: (bytes: Buffer | null) => ({ [ATTR_FILE_SIZE]: bytes?.length }),
  })
  async readFileToBuffer({ path, cwd, offset, length }: ReadFile, options?: FileOptions): Promise<Buffer | null> {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.environment.signal])
      : this.environment.signal;
    return this.compute.readFile(cwd ? posix.resolve(cwd, path) : path, { offset, length }, signal).catch((error) => {
      throw humanize(error);
    });
  }

  @Attributes({
    self: (self: SandboxImpl) => ({
      'rowdy.sandbox.name': self.name,
      'rowdy.sandbox.runtime': self.runtime,
      'rowdy.sandbox.status': self.status,
    }),
    args: (path: string) => ({ [ATTR_FILE_PATH]: path }),
  })
  async mkDir(path: string, options?: FileOptions): Promise<void> {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.environment.signal])
      : this.environment.signal;
    await this.compute.mkDir(path, signal).catch((error) => {
      throw humanize(error);
    });
  }

  @Attributes({
    self: (self: SandboxImpl) => ({
      'rowdy.sandbox.name': self.name,
      'rowdy.sandbox.runtime': self.runtime,
      'rowdy.sandbox.status': self.status,
    }),
    // Without one, rowdy's own port.
    args: (port?: number) => ({ [ATTR_URL_PORT]: port }),
    // The endpoint only: its token is in the headers.
    result: ({ url }: SandboxUrl) => ({ [ATTR_URL_FULL]: url }),
  })
  // A token for the port, the hooks port's runs any command as root.
  @Redact((url: SandboxUrl) => ({ ...url, headers: '[redacted]' }))
  async url(port?: number, options?: UrlOptions): Promise<SandboxUrl> {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.environment.signal])
      : this.environment.signal;
    return this.compute.url(port, options?.expiresIn ?? 60, signal).then(
      // Its sandbox, to renew it past its half-life.
      (url) => new SandboxUrlImpl(url, this),
      (error) => {
        throw humanize(error);
      }
    );
  }

  @Attributes({
    self: (self: SandboxImpl) => ({
      'rowdy.sandbox.name': self.name,
      'rowdy.sandbox.runtime': self.runtime,
      'rowdy.sandbox.status': self.status,
    }),
    args: (cmdId: string) => ({ 'rowdy.command.id': cmdId }),
    // Never the text it read: that's the sandbox's.
    result: ({ exitCode, dropped }: CommandOutput) => ({
      'rowdy.command.exit.code': exitCode,
      'rowdy.command.dropped': dropped,
    }),
  })
  // A command's output is the sandbox's, and can be anything.
  @Redact(() => '[output]')
  async output(cmdId: string, options?: CommandOutputOptions): Promise<CommandOutput> {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.environment.signal])
      : this.environment.signal;
    return this.compute.output(cmdId, { ...options, signal }).catch((error) => {
      throw humanize(error);
    });
  }

  @Attributes({
    self: (self: SandboxImpl) => ({ 'rowdy.sandbox.name': self.name, 'rowdy.sandbox.runtime': self.runtime }),
    result: ({ status }: SandboxMetadata<string>) => ({ 'rowdy.sandbox.status': status }),
  })
  async stop(): Promise<this> {
    return lastValueFrom(
      defer(() => this.compute.stop()).pipe(
        switchMap(() => this.compute.metadata()),
        map((metadata) => this.update(metadata))
      )
    ).catch((error) => {
      throw humanize(error);
    });
  }

  @Attributes({
    self: (self: SandboxImpl) => ({ 'rowdy.sandbox.name': self.name, 'rowdy.sandbox.runtime': self.runtime }),
    result: ({ status }: SandboxMetadata<string>) => ({ 'rowdy.sandbox.status': status }),
  })
  async suspend(): Promise<this> {
    return lastValueFrom(
      defer(() => this.compute.suspend()).pipe(
        switchMap(() => this.compute.metadata()),
        map((metadata) => this.update(metadata))
      )
    ).catch((error) => {
      throw humanize(error);
    });
  }

  @Attributes({
    self: (self: SandboxImpl) => ({ 'rowdy.sandbox.name': self.name, 'rowdy.sandbox.runtime': self.runtime }),
    result: ({ status }: SandboxMetadata<string>) => ({ 'rowdy.sandbox.status': status }),
  })
  async resume(): Promise<this> {
    return lastValueFrom(
      defer(() => this.compute.resume()).pipe(
        switchMap(() => this.compute.metadata()),
        map((metadata) => this.update(metadata))
      )
    ).catch((error) => {
      throw humanize(error);
    });
  }

  // A secret's value never reaches a log.
  @Redact({
    args: (name: string, value: string | null) => [name, value === null ? '[deleted]' : `(${value.length} chars)`],
  })
  async putSecret(name: string, value: string | null, options?: SecretOptions): Promise<void> {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.environment.signal])
      : this.environment.signal;
    return this.compute.putSecret(name, value, { ...options, signal }).catch((error) => {
      throw humanize(error);
    });
  }

  async listSecrets(options?: SecretOptions): Promise<string[]> {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.environment.signal])
      : this.environment.signal;
    return this.compute.listSecrets({ ...options, signal }).catch((error) => {
      throw humanize(error);
    });
  }

  @Attributes({
    self: (self: SandboxImpl) => ({ 'rowdy.sandbox.name': self.name, 'rowdy.sandbox.runtime': self.runtime }),
    result: ({ status }: SandboxMetadata<string>) => ({ 'rowdy.sandbox.status': status }),
  })
  async refresh(): Promise<this> {
    return lastValueFrom(defer(() => this.compute.metadata()).pipe(map((metadata) => this.update(metadata)))).catch(
      (error) => {
        throw humanize(error);
      }
    );
  }

  // Nothing is left running where it can't stop.
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.compute.stoppable) await this.stop();
  }

  // A logLevel alone asks for rowdy's lines, on stderr, from this call's own span on.
  @Trace((lookup: RowdyOptions & { name: string }) => ({
    ...lookup,
    loggerProvider: lookup.loggerProvider ?? (lookup.logLevel ? 'stderr' : undefined),
  }))
  @Attributes({
    args: (lookup: SandboxLookup<string>) => ({ 'rowdy.sandbox.name': lookup.name }),
    // Undefined when there was no sandbox to delete.
    result: (deleted?: SandboxMetadata<string>) => ({ 'rowdy.sandbox.status': deleted?.status }),
  })
  static async delete<N extends string = Runtime, X extends object = AwsOptions>(
    lookup: ByName<Runtimes, SandboxLookup<N>> | WithRuntime<SandboxLookup<N>, N, X>
  ): Promise<SandboxImpl<N> | undefined> {
    const sandbox = await SandboxImpl.get(lookup).catch((error) => {
      // Deleted already, or never made. A sandbox the lookup refuses still rejects.
      if (isNotFound(error)) return undefined;
      throw error;
    });
    if (sandbox) return sandbox.delete();
    // Only rowdy's AWS runtimes make a role.
    if (
      typeof lookup.runtime === 'object' &&
      !Object.values<ISandboxRuntime<string, object>>(RUNTIMES).includes(lookup.runtime)
    ) {
      return undefined;
    }

    // A create that failed before its image or function existed leaves its role, which names it at the end.
    const { name } = lookup;
    const iam = new IAMClient({ credentials: (lookup as AwsOptions).credentials });
    const gone = (error: unknown): Observable<never> => (isNotFound(error) ? EMPTY : throwError(() => error));
    await lastValueFrom(
      from(paginateListRoles({ client: iam }, { PathPrefix: SANDBOX_ROLE_PATH })).pipe(
        concatMap(({ Roles = [] }) => Roles),
        filter(({ RoleName }) => !!name && !!RoleName?.endsWith(`@${name}.rowdy.run`)),
        concatMap(({ RoleName }) =>
          concat(
            defer(() => iam.send(new DeleteRolePolicyCommand({ RoleName, PolicyName: 'RowdyPolicy' }))).pipe(
              catchError(gone)
            ),
            defer(() => iam.send(new DeleteRoleCommand({ RoleName }))).pipe(catchError(gone))
          )
        ),
        toArray(),
        finalize(() => iam.destroy())
      )
    ).catch((error) => {
      throw humanize(error);
    });
    // A role left by a failed create is no sandbox.
    return undefined;
  }

  @Attributes({
    self: (self: SandboxImpl) => ({ 'rowdy.sandbox.name': self.name, 'rowdy.sandbox.runtime': self.runtime }),
    result: ({ status }: SandboxMetadata<string>) => ({ 'rowdy.sandbox.status': status }),
  })
  async delete(): Promise<this> {
    return lastValueFrom(
      defer(() => this.compute.delete()).pipe(
        map(() =>
          this.update({
            name: this.name,
            runtime: this.runtime,
            meta: this.meta,
            memory: this.memory,
            timeout: this.timeout,
            status: 'deleted',
          })
        )
      )
    ).catch((error) => {
      throw humanize(error);
    });
  }

  /** Takes what its runtime answered as its fields. */
  private update({ name, meta, status, reason, startedAt, expiresAt, memory, timeout }: SandboxMetadata<string>): this {
    return Object.assign(this, { name, meta, status, reason, startedAt, expiresAt, memory, timeout });
  }

  // Ctrl+C would otherwise end this process and leave the VM running, and billing, until its timeout.
  private interrupted(): void {
    this.compute
      .stop()
      .catch((error) => this.environment.log.warn('Sandbox Stop Failed', { error }))
      .finally(() => {
        // A host with its own handler decides how it exits.
        if (!process.listenerCount('SIGINT')) {
          process.kill(process.pid, 'SIGINT');
        }
      });
  }
}
