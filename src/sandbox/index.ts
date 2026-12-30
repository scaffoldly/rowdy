import type { Writable } from 'stream';
import type { Exec, ExecFinished, ExecOutput, ExecOutputOptions } from '../api/types';
import type { CdkInstrumentationOptions, CdkOptions } from '../log';
import type { ByName, SANDBOX_MEMORY, WithRuntime } from './internal/compute';
import type { AwsCredentials } from '../aws/credentials';
import { SandboxImpl } from './internal/sandbox';
import type { SandboxUrl } from './core';
import { CdkInstrumentation as RowdyInstrumentation } from '../log';
import { createNoopLogger, type LoggerProvider } from '@opentelemetry/api-logs';

// A host's stdout and stderr are its own: nothing is logged until a call gives a logLevel or a loggerProvider.
const SILENT: LoggerProvider = { getLogger: () => createNoopLogger() };
RowdyInstrumentation.create({ loggerProvider: SILENT });

/** Where every sandbox call sends its traces, metrics and logs, and at what level. */
export type RowdyOptions = CdkOptions;
/** What `RowdyInstrumentation.create` takes: `RowdyOptions`, and the name and version its traces are named for. */
export type RowdyInstrumentationOptions = CdkInstrumentationOptions;

/** What `create` takes on every runtime. What one runtime adds is its entry in `Runtimes`, or its own `X`. */
export interface SandboxOptions<R extends string = Runtime> extends RowdyOptions {
  /**
   * Where the sandbox runs: `aws.microvm`, the default, or `aws.lambda`. A runtime of the caller's own is passed itself,
   * as `WithRuntime` types it.
   */
  runtime?: R;
  /**
   * The container image to run. Defaults to `scaffoldly/sandbox`. On `aws.microvm`, also a microVM image's ARN, as
   * `Sandbox.build` gives: its newest active version is started as it is, with nothing built. Its memory, layers and
   * entrypoint are its own, so `memory` and `layersFrom` are refused with it, and `ROWDY_ENTRYPOINT` does nothing.
   */
  image?: string;
  /**
   * Part of the sandbox's name, `sandbox-{name}-{suffix}`: other characters than letters, digits and `-` become `-`, a
   * leading `sandbox-` isn't doubled, and it's cut to 45. Without one, it's `sandbox-{suffix}`.
   */
  name?: string;
  /**
   * Kept on the sandbox as tags, `run.rowdy.meta.{key}`, for `list` and `get` to match. Different meta is a different
   * sandbox. Keys and values are what AWS takes in a tag.
   */
  meta?: Record<string, string>;
  /**
   * Public images whose layers go into the sandbox's image, after rowdy's, for the platforms each is published for.
   * Only their layers go in, not their config. Different layers are a different sandbox.
   */
  layersFrom?: string[];
  /** Milliseconds between the runtime's checks on a build, a start or a stop. */
  pollInterval?: number;
  /** Aborts the sandbox's work in progress, including its creation, and stops it if it can `stop`. */
  signal?: AbortSignal;
  /**
   * Whether `create` resolves only once the sandbox can run a command. Defaults to true. With false, it can resolve once
   * its build has started: `refresh()` says when it's ready, and a command before then rejects.
   */
  wait?: boolean;
  /**
   * Milliseconds, in whole seconds. On `aws.microvm`, without traffic to the VM before it suspends, 1000 to 28800000:
   * a suspended VM resumes on its next request, until 8 hours after it started, when AWS ends it either way. On
   * `aws.lambda`, until the sandbox stops, 1000 to 900000.
   */
  timeout?: number;
  /** Memory in megabytes. `aws.lambda` takes up to 8192. */
  memory?: (typeof SANDBOX_MEMORY)[number];
  /**
   * Environment variables for every command; a command's own `env` overrides them. At most 50 on `aws.microvm`. On
   * `aws.lambda`, `HOME` defaults to `/tmp`, the only writable path, and the `XDG_*` base directories to their usual
   * places under it. On `aws.microvm`, `ROWDY_ENTRYPOINT` is its image's ENTRYPOINT, not a command's variable: its
   * words, or the image's own when empty, as the process's `ROWDY_ENTRYPOINT` is for a prebuilt image's.
   */
  env?: Record<string, string>;
}

/** What rowdy's AWS runtimes add. */
export interface AwsOptions {
  /**
   * What the sandbox's AWS clients act as, such as `fromWebToken(...)` from `@aws-sdk/credential-providers`. Asked for
   * once, when the sandbox is made, shared by all of them, and again halfway to their `expiration`. Defaults to the
   * AWS SDK's own chain.
   */
  credentials?: () => Promise<AwsCredentials>;
}

/** rowdy's runtimes, and what each adds to `SandboxOptions`. */
export type Runtimes = {
  'aws.microvm': AwsOptions;
  'aws.lambda': AwsOptions;
};

export type { AwsCredentials } from '../aws/credentials';
/**
 * This copy of rowdy's one instrumentation: configure it here, never through `@scaffoldly/rowdy-cdk`, which would be
 * another copy. A sandbox call's own `tracerProvider`, `meterProvider`, `loggerProvider` and `logLevel` set it too.
 */
export { RowdyInstrumentation };
export * from './core';
export type {
  ComputeSpec,
  ISandboxCompute,
  ISandboxRuntime,
  RuntimeContext,
  RuntimeLog,
  WithRuntime,
} from './internal/compute';
/** What a runtime of the caller's own extends, or implements as ISandboxCompute and ISandboxRuntime. */
export { SandboxCompute, SandboxRuntime } from './internal/compute';
export type { ExecSpec } from '../routes';
export type { ExecFinished, ExecFrame, ExecOutput, ExecOutputOptions } from '../api/types';
/** A command's handle: `Exec.create` builds one from its frames, for a runtime's `exec`. */
export { Exec } from '../api/types';

/** Where a sandbox runs: rowdy's own runtimes. Each type below takes another as `R`, defaulting to these. */
export type Runtime = keyof Runtimes;

/**
 * A sandbox as its runtime said it was last: what a sandbox's own fields say, until `refresh()` or a call that changes it.
 * `T` is its times: `Date`s, or ISO strings as JSON says them, which `Sandbox.get` by its `name` turns back into a sandbox.
 */
export interface SandboxMetadata<R extends string = Runtime, T extends Date | string = Date> {
  /**
   * What `Sandbox.get` and `Sandbox.delete` take: `sandbox-{name}-{suffix}`, from `create`'s `name`, the same as its function's
   * or its image's. A sandbox started from a prebuilt image is its VM, and has the VM's id, `microvm-…`.
   */
  name: string;
  /** Where it runs. */
  runtime: R;
  /** What `create` was given as `meta`. */
  meta: Record<string, string>;
  /**
   * `pending` until it can run a command, or `failed` if its build failed. Then on `aws.microvm`, `running` while a VM
   * is up, `suspended` while that VM is suspended, and `stopped` with none. An `aws.lambda` sandbox is billed only
   * while a command runs, and is `running` from when it can run one. `deleted` once `delete` is done, which `list`
   * never says.
   */
  status: 'pending' | 'running' | 'suspended' | 'stopped' | 'failed' | 'deleted';
  /** Why the build failed, as AWS says. */
  reason?: string;
  /** Memory in megabytes, as it was made with, where its runtime says. */
  memory?: number;
  /** Milliseconds, as it was made with, where its runtime says: what `timeout` means is the runtime's. */
  timeout?: number;
  /** When the microVM that's up started. */
  startedAt?: T;
  /** When AWS ends the microVM that's up, 8 hours after it started, suspended or not. */
  expiresAt?: T;
}

/** What `Sandbox.build` takes. */
export interface SandboxBuildOptions extends RowdyOptions, AwsOptions {
  /** The container image to copy. An image with no registry comes from `mirror.gcr.io`. */
  image: string;
  /**
   * The first part of the microVM image's name, `{name}-{arch}-{memory}-privileged`. Defaults to the container image's
   * repository's last part and its tag.
   */
  name?: string;
  /** Memory in megabytes. Fixed when the image is built, so each size is an image of its own. Defaults to 512. */
  memory?: (typeof SANDBOX_MEMORY)[number];
  /** The platform to copy, from a multi-platform image. Defaults to `ROWDY_PLATFORM`, or else `linux/amd64`. */
  platform?: 'linux/amd64' | 'linux/arm64';
  /** Milliseconds between checks on the build. */
  pollInterval?: number;
  /** Stops waiting for the build. One AWS has started goes on. */
  signal?: AbortSignal;
}

/** A microVM image, as `Sandbox.build` leaves it. */
export interface SandboxImage {
  /** `{name}-{arch}-{memory}-privileged`, the same across its versions. */
  name: string;
  /** What `create` takes as its `image`. */
  arn: string;
  /** The version built from the container image, by this call or an earlier one. */
  version: string;
}

export interface SandboxListOptions<R extends string = Runtime> extends RowdyOptions {
  /** Only sandboxes on this runtime. Defaults to every one of rowdy's. */
  runtime?: R;
  /** Only sandboxes whose `meta` has every one of these. */
  meta?: Record<string, string>;
  /** Aborts the listing. */
  signal?: AbortSignal;
}

/** One page of `Sandbox.list`'s results: each a sandbox, as `get` gives, its fields as the listing said. */
export interface SandboxPage<R extends string = Runtime> {
  sandboxes: Sandbox<R>[];
  /** `next` is null on the last page. */
  pagination: { count: number; next: string | null };
}

/** What `Sandbox.list` resolves to: its first page, and each sandbox on every page, once. */
export type SandboxList<R extends string = Runtime> = SandboxPage<R> &
  AsyncIterable<Sandbox<R>> & {
    pages(): AsyncIterable<SandboxPage<R>>;
    toArray(): Promise<Sandbox<R>[]>;
  };

export interface SandboxLookup<R extends string = Runtime>
  extends Pick<SandboxOptions<R>, keyof RowdyOptions | 'pollInterval' | 'signal'> {
  /** The sandbox's `name`. */
  name: string;
  /** Refuses a sandbox whose `meta` doesn't have every one of these. */
  meta?: Record<string, string>;
  /** Looks only on this runtime. Defaults to every one of rowdy's. */
  runtime?: R;
}

export interface RunCommandParams {
  /** The binary to run. There is no shell: pipes and redirects need `sh -c`. */
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Receives the command's stdout as it is written. */
  stdout?: Writable;
  /** Receives the command's stderr as it is written. */
  stderr?: Writable;
  detached?: false;
  /** Kills the command and rejects. */
  signal?: AbortSignal;
}

export interface DetachedRunCommandParams extends Omit<RunCommandParams, 'detached' | 'signal'> {
  /**
   * Resolves once the command has started instead of when it exits, and the command outlives this process. Output
   * keeps reaching `stdout` and `stderr` until it exits. `runtime: 'aws.microvm'` only.
   */
  detached: true;
  /** Stops following the command, without killing it. */
  signal?: AbortSignal;
}

export interface RunCommandOptions {
  /** Kills the command and rejects. */
  signal?: AbortSignal;
}

export interface WriteFile {
  /** Relative to where a command starts without a `cwd`, unless absolute. Missing directories are made. */
  path: string;
  /** A string is written as UTF-8. */
  content: string | Uint8Array;
  mode?: number;
}

export interface FileRange {
  /** The byte to start at. Defaults to 0. */
  offset?: number;
  /** The most bytes to read. Defaults to the rest of the file. */
  length?: number;
}

export interface ReadFile extends FileRange {
  /** Relative to `cwd`, or else to where a command starts without one, unless absolute. */
  path: string;
  cwd?: string;
}

export interface FileOptions {
  signal?: AbortSignal;
}

export interface UrlOptions {
  /**
   * Minutes until the token stops working, 1 to 60, rounded up to a whole minute. Less is held to 1, more to 60, and a
   * value that isn't a number, or none, is 60. The `expiresAt` it resolves with is when the token granted stops working.
   */
  expiresIn?: number;
  signal?: AbortSignal;
}

export type Command = Omit<Exec, 'frames'>;
export type CommandFinished = Omit<ExecFinished, 'frames'>;
export type CommandOutput = ExecOutput;
export type CommandOutputOptions = ExecOutputOptions;

/**
 * A running sandbox. Its metadata is as AWS said when it was made or found, or since by `refresh()`, `stop()`,
 * `suspend()` or `resume()`. Disposing of it stops it, as `stop()` does, where it can stop.
 */
/** What a secret's call takes besides its name and value. */
export interface SecretOptions {
  signal?: AbortSignal;
  /** Tags on what's written. Nothing reads them back yet. */
  meta?: Record<string, string>;
}

/** What a sandbox's VM starts with, its run hook's request body: its env and its secrets, apart. */
export interface SandboxPayload {
  env: Record<string, string>;
  secrets: Record<string, string>;
}

/** A sandbox's secrets, by name. */
export interface ISecretProvider {
  /** Sets the secret `name` to `value`, replacing what was there; a null `value` removes it. */
  putSecret(name: string, value: string | null, options?: SecretOptions): Promise<void>;
  /** Resolves with the names of its secrets, never their values. */
  listSecrets(options?: SecretOptions): Promise<string[]>;
}

export interface Sandbox<R extends string = Runtime>
  extends Readonly<SandboxMetadata<R>>,
    AsyncDisposable,
    ISecretProvider {
  /** Resolves when the command exits, whatever its exit code; rejects only if it could not run. */
  runCommand(cmd: string, args?: string[], options?: RunCommandOptions): Promise<CommandFinished>;
  /** Resolves once the command has started, with its handle. */
  runCommand(params: DetachedRunCommandParams): Promise<Command>;
  /**
   * Resolves when the command exits, whatever its exit code; rejects only if it could not run. On a sandbox that can
   * `stop`, Ctrl+C during a command stops it, then exits as usual, so nothing is left running. A second Ctrl+C quits.
   */
  runCommand(params: RunCommandParams): Promise<CommandFinished>;
  /**
   * Reads part of a command's output back from its log, by its `cmdId`, any time after it started. A log is behind a
   * running command: about 10 seconds on `runtime: 'aws.microvm'` and 30 on `aws.lambda`.
   */
  output(cmdId: string, options?: CommandOutputOptions): Promise<CommandOutput>;
  /** Writes each file, in order, replacing what was there. */
  writeFiles(files: WriteFile[], options?: FileOptions): Promise<void>;
  /** Resolves to null when the file does not exist, and to no bytes from past its end. */
  readFileToBuffer(file: ReadFile, options?: FileOptions): Promise<Buffer | null>;
  /** Makes a directory and its parents, and is fine if it's there. */
  mkDir(path: string, options?: FileOptions): Promise<void>;
  /**
   * The sandbox's endpoint for `port`, with a token that reaches that port and no other. A server in the sandbox must
   * listen on it. Starts the VM if it isn't running, and resumes it if it's suspended.
   *
   * Without `port`, it's rowdy's own port, and its token can run any command and read or write any file in the
   * sandbox until it expires. Keep that one in the process that asked for it.
   *
   * AWS answers a request it refuses with a 403 and a plain-text body, never a 401:
   * - `Request missing authentication`: no `X-aws-proxy-auth`, or one that isn't a token.
   * - `Token authentication failed`: the token has expired. Call `url()` again for a new one.
   * - `Access to port denied`: the token is for another port than `X-aws-proxy-port` names.
   *
   * A request the token lets through gets the server's own answer, which is a 502 while the sandbox can't resume.
   */
  url(port?: number, options?: UrlOptions): Promise<SandboxUrl>;
  /**
   * Suspends its VM, keeping memory, files and running processes, and resolves once it's suspended. It isn't billed for
   * compute while suspended. A command in progress rejects. Safe to call more than once. Resolves to this sandbox, its
   * fields as its runtime says now.
   */
  suspend(): Promise<Sandbox<R>>;
  /**
   * Resumes its VM, and resolves once it's running. A request to a suspended VM resumes it too, so this is for being
   * ready ahead of one. A sandbox from an image with no VM starts one, as a command would. Resolves to this sandbox,
   * its fields as its runtime says now.
   */
  resume(): Promise<Sandbox<R>>;
  /**
   * Ends everything running in this sandbox, including a command in progress, and everything a `Sandbox.get` of it
   * started. Safe to call more than once. The next command starts it again. Resolves to this sandbox, its fields as its
   * runtime says now.
   */
  stop(): Promise<Sandbox<R>>;
  /**
   * Stops it, then removes it and what rowdy made for it: on `aws.microvm` its image, role, zip and log group, and on
   * `aws.lambda` its function, role and log group. Its command output goes with its log group. The images it was
   * copied from stay, for other sandboxes. Safe to call more than once. Resolves to this sandbox, its `status`
   * `deleted`.
   */
  delete(): Promise<Sandbox<R>>;
  /** Resolves to this sandbox, its fields as its runtime says now. */
  refresh(): Promise<Sandbox<R>>;
  /** What JSON says of it, and `JSON.parse` gives back: its fields, as last asked, with its times as ISO strings. */
  toJSON(): SandboxMetadata<R, string>;
}

/**
 * A sandbox on its way. Await it for the sandbox, or call its methods now: each waits for the sandbox, and a failed
 * create is each call's error.
 */
export interface SandboxPromise<R extends string = Runtime>
  extends Promise<Sandbox<R>>,
    Omit<Sandbox<R>, keyof SandboxMetadata | 'toJSON' | typeof Symbol.asyncDispose> {}

/**
 * Sandboxes on the runtimes in `M`, by name, each with what it adds, and on a runtime of the caller's own, passed itself
 * as `runtime`: its name `N` and what it adds, `X`, are inferred from it.
 */
export interface SandboxFactory<M extends Record<string, object> = Runtimes> {
  /** Starts a new sandbox. */
  create<N extends string = keyof M & string, X extends object = M[keyof M]>(
    options?: ByName<M, SandboxOptions<N>> | WithRuntime<SandboxOptions<N>, N, X>
  ): SandboxPromise<N>;
  /** Connects to a sandbox that is already running. */
  get<N extends string = keyof M & string, X extends object = M[keyof M]>(
    lookup: ByName<M, SandboxLookup<N>> | WithRuntime<SandboxLookup<N>, N, X>
  ): Promise<Sandbox<N>>;
  /** The sandboxes in this account and region. */
  list<N extends string = keyof M & string, X extends object = M[keyof M]>(
    options?: ByName<M, SandboxListOptions<N>> | WithRuntime<SandboxListOptions<N>, N, X>
  ): Promise<SandboxList<N>>;
  /**
   * Deletes a sandbox, as its own `delete` does, and resolves to it, or to undefined when there was none.
   * Refuses one whose `meta` doesn't have every entry given.
   */
  delete<N extends string = keyof M & string, X extends object = M[keyof M]>(
    lookup: ByName<M, SandboxLookup<N>> | WithRuntime<SandboxLookup<N>, N, X>
  ): Promise<Sandbox<N> | undefined>;
}

/** What rowdy's `Sandbox` has besides a `SandboxFactory`'s. */
export interface SandboxImageBuilder {
  /**
   * Copies a container image into ECR as it is, and builds a microVM image from the copy: nothing is added to it, and
   * its own ENTRYPOINT answers the microVM's lifecycle hooks. Resolves once the image is built, with no sandbox started.
   * `create` starts a sandbox from it when given its `arn` as `image`.
   */
  build(options: SandboxBuildOptions): Promise<SandboxImage>;
}

export const Sandbox: SandboxFactory<Runtimes> & SandboxImageBuilder = {
  create: (options) => SandboxImpl.create(options),
  build: (options) => SandboxImpl.build(options),
  get: (lookup) => SandboxImpl.get(lookup),
  list: (options) => SandboxImpl.list(options),
  delete: (lookup) => SandboxImpl.delete(lookup),
};
