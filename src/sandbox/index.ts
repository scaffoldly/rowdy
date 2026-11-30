import type { Writable } from 'stream';
import type { Exec, ExecFinished, ExecOutput, ExecOutputOptions } from '../api/types';
import type { CdkInstrumentationOptions, CdkOptions } from '../log';
import type { MICROVM_MEMORY, SandboxRuntime } from './internal/compute';
import type { AwsCredentials } from '../aws/credentials';
import { SandboxImpl } from './internal/sandbox';
import { CdkInstrumentation as RowdyInstrumentation } from '../log';

// A host's stdout is its own: traces and logs go to stderr until a call gives a loggerProvider, or null.
RowdyInstrumentation.create({ loggerProvider: 'stderr' });

/** Where every sandbox call sends its traces, metrics and logs, and at what level. */
export type RowdyOptions = CdkOptions;
/** What `RowdyInstrumentation.create` takes: `RowdyOptions`, and the name and version its traces are named for. */
export type RowdyInstrumentationOptions = CdkInstrumentationOptions;

/** What every runtime's options take. */
export interface BaseSandboxOptions extends RowdyOptions {
  /** The container image to run. Defaults to `scaffoldly/sandbox`. */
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
  /**
   * Milliseconds between checks on a build, a starting microVM or a stopping one, each a request to AWS. Defaults to
   * 5000 for a build or a start, and 250 for a stop. Only `aws.microvm` polls.
   */
  pollInterval?: number;
  /** Aborts the sandbox's work in progress, including its creation, and stops it if it can `stop`. */
  signal?: AbortSignal;
  /**
   * Whether `create` resolves only once the sandbox can run a command. Defaults to true. With false, an `aws.microvm`
   * sandbox resolves as soon as AWS is building its image: `refresh()` says when it's ready, and a command before then
   * rejects. `aws.lambda` always waits.
   */
  wait?: boolean;
}

export interface AwsSandboxOptions {
  /**
   * What the sandbox's AWS clients act as, such as `fromWebToken(...)` from `@aws-sdk/credential-providers`. Asked for
   * once, when the sandbox is made, shared by all of them, and again halfway to their `expiration`. Defaults to the
   * AWS SDK's own chain.
   */
  credentials?: () => Promise<AwsCredentials>;
}

export interface LambdaSandboxOptions extends BaseSandboxOptions, AwsSandboxOptions {
  /** Where the sandbox runs. */
  runtime: 'aws.lambda';
  /** Milliseconds until the sandbox stops: whole seconds, 1000 to 900000. */
  timeout?: number;
  /** Memory in megabytes: a whole number, 128 to 10240. */
  memory?: number;
  /**
   * Environment variables for every command; a command's own `env` overrides them. `HOME` defaults to `/tmp`, the
   * only writable path, and the `XDG_*` base directories to their usual places under it.
   */
  env?: Record<string, string>;
}

export interface MicrovmSandboxOptions extends BaseSandboxOptions, AwsSandboxOptions {
  /** Where the sandbox runs. Defaults to `aws.microvm`. */
  runtime?: 'aws.microvm';
  /**
   * Milliseconds without traffic to the VM before it suspends: whole seconds, 1000 to 28800000. A suspended VM resumes
   * on its next request, until 8 hours after it started, when AWS ends it either way.
   */
  timeout?: number;
  /** Baseline memory in megabytes. */
  memory?: (typeof MICROVM_MEMORY)[number];
  /** Environment variables for every command, at most 50; a command's own `env` overrides them. */
  env?: Record<string, string>;
}

export type SandboxOptions = LambdaSandboxOptions | MicrovmSandboxOptions;

/** A runtime of the caller's own: `ISandboxFactory<R>` takes these, and `Sandbox` with the runtime itself. */
export interface CustomSandboxOptions<R extends string> extends BaseSandboxOptions {
  /** Where the sandbox runs: its name to a factory of its own, the runtime itself to `Sandbox`. */
  runtime: R | SandboxRuntime<R>;
  /** Milliseconds, as the runtime takes them. */
  timeout?: number;
  /** Memory in megabytes. */
  memory?: number;
  /** Environment variables for every command; a command's own `env` overrides them. */
  env?: Record<string, string>;
}

export type { AwsCredentials } from '../aws/credentials';
/**
 * This copy of rowdy's one instrumentation: configure it here, never through `@scaffoldly/rowdy-cdk`, which would be
 * another copy. A sandbox call's own `tracerProvider`, `meterProvider`, `loggerProvider` and `logLevel` set it too.
 */
export { RowdyInstrumentation };
export * from './core';
export type { ComputeSpec, RuntimeContext, RuntimeLog, SandboxCompute, SandboxRuntime } from './internal/compute';
export type { ExecSpec } from '../routes';
export type { ExecFinished, ExecFrame, ExecOutput, ExecOutputOptions } from '../api/types';
/** A command's handle: `Exec.create` builds one from its frames, for a runtime's `exec`. */
export { Exec } from '../api/types';

/** Where a sandbox runs: rowdy's own runtimes. Each type below takes another as `R`, defaulting to these. */
export type Runtime = 'aws.lambda' | 'aws.microvm';

/**
 * A sandbox as AWS said it was last: each of `Sandbox.list`'s results, what `refresh()`, `stop()`, `suspend()` and
 * `resume()` resolve to, and what a sandbox's own fields say until the next of them.
 */
export interface SandboxMetadata<R extends string = Runtime> {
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
  /** When the microVM that's up started. */
  startedAt?: Date;
  /** When AWS ends the microVM that's up, 8 hours after it started, suspended or not. */
  expiresAt?: Date;
}

export interface SandboxListOptions<R extends string = Runtime>
  extends Pick<SandboxOptions, 'credentials' | keyof RowdyOptions> {
  /** Only sandboxes on this runtime. Defaults to every one of rowdy's. */
  runtime?: R | SandboxRuntime<R>;
  /** Only sandboxes whose `meta` has every one of these. */
  meta?: Record<string, string>;
  /** Aborts the listing. */
  signal?: AbortSignal;
}

/** One page of `Sandbox.list`'s results. */
export interface SandboxPage<R extends string = Runtime> {
  sandboxes: SandboxMetadata<R>[];
  /** `next` is null on the last page. */
  pagination: { count: number; next: string | null };
}

/** What `Sandbox.list` resolves to: its first page, and each sandbox on every page, once. */
export type SandboxList<R extends string = Runtime> = SandboxPage<R> &
  AsyncIterable<SandboxMetadata<R>> & {
    pages(): AsyncIterable<SandboxPage<R>>;
    toArray(): Promise<SandboxMetadata<R>[]>;
  };

export interface SandboxLookup<R extends string = Runtime>
  extends Pick<SandboxOptions, keyof RowdyOptions | 'pollInterval' | 'credentials' | 'signal'> {
  /** The sandbox's `name`. */
  name: string;
  /** Refuses a sandbox whose `meta` doesn't have every one of these. */
  meta?: Record<string, string>;
  /** Looks only on this runtime. Defaults to every one of rowdy's. */
  runtime?: R | SandboxRuntime<R>;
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
  /** Kills the command and rejects. On `runtime: 'aws.lambda'` only the waiting stops: it runs on until it exits or times out. */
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
  /** Kills the command and rejects. On `runtime: 'aws.lambda'` only the waiting stops: it runs on until it exits or times out. */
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
  /** Minutes until the token stops working, 1 to 60. Defaults to 60. */
  expiresIn?: number;
  signal?: AbortSignal;
}

/** Where to reach a port in the sandbox, and what to send with each request. */
export interface SandboxUrl {
  /** The VM's endpoint, `https://…`. */
  url: string;
  /** Send both with every request: `X-aws-proxy-auth`, a token for this port only, and `X-aws-proxy-port`. */
  headers: Record<string, string>;
  /** When the token stops working. AWS takes it for about a minute longer, so a clock a little behind is fine. */
  expiresAt: Date;
}

export type Command = Omit<Exec, 'frames'>;
export type CommandFinished = Omit<ExecFinished, 'frames'>;
export type CommandOutput = ExecOutput;
export type CommandOutputOptions = ExecOutputOptions;

/**
 * A running sandbox. Its metadata is as AWS said when it was made or found, or since by `refresh()`, `stop()`,
 * `suspend()` or `resume()`. Disposing of it stops it, as `stop()` does, where it can stop.
 */
export interface Sandbox<R extends string = Runtime> extends Readonly<SandboxMetadata<R>>, AsyncDisposable {
  /** Resolves when the command exits, whatever its exit code; rejects only if it could not run. */
  runCommand(cmd: string, args?: string[], options?: RunCommandOptions): Promise<CommandFinished>;
  /** Resolves once the command has started, with its handle. `runtime: 'aws.lambda'` rejects. */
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
  /** Writes each file, in order, replacing what was there. `runtime: 'aws.lambda'` rejects for now. */
  writeFiles(files: WriteFile[], options?: FileOptions): Promise<void>;
  /**
   * Resolves to null when the file does not exist, and to no bytes from past its end. `runtime: 'aws.lambda'` rejects
   * for now.
   */
  readFileToBuffer(file: ReadFile, options?: FileOptions): Promise<Buffer | null>;
  /** Makes a directory and its parents, and is fine if it's there. `runtime: 'aws.lambda'` rejects for now. */
  mkDir(path: string, options?: FileOptions): Promise<void>;
  /**
   * The sandbox's endpoint for `port`, with a token that reaches that port and no other. A server in the sandbox must
   * listen on it. Starts the VM if it isn't running, and resumes it if it's suspended. `runtime: 'aws.lambda'` rejects.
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
   * compute while suspended. A command in progress rejects. Safe to call more than once. `runtime: 'aws.lambda'`
   * rejects.
   */
  suspend(): Promise<SandboxMetadata<R>>;
  /**
   * Resumes its VM, and resolves once it's running. A request to a suspended VM resumes it too, so this is for being
   * ready ahead of one. A sandbox from an image with no VM starts one, as a command would. `runtime: 'aws.lambda'`
   * rejects.
   */
  resume(): Promise<SandboxMetadata<R>>;
  /**
   * Ends everything running in this sandbox, including a command in progress, and everything a `Sandbox.get` of it
   * started. Safe to call more than once. The next command starts it again. `runtime: 'aws.lambda'` rejects for now.
   */
  stop(): Promise<SandboxMetadata<R>>;
  /**
   * Stops it, then removes it and what rowdy made for it: on `aws.microvm` its image, role, zip and log group, and on
   * `aws.lambda` its function, role and log group. Its command output goes with its log group. The images it was
   * copied from stay, for other sandboxes. Safe to call more than once. Resolves to its metadata, `deleted`.
   */
  delete(): Promise<SandboxMetadata<R>>;
  /** Its metadata as AWS says now, which its own fields then say too. */
  refresh(): Promise<SandboxMetadata<R>>;
}

/**
 * A sandbox on its way. Await it for the sandbox, or call its methods now: each waits for the sandbox, and a failed
 * create is each call's error.
 */
export interface SandboxPromise<R extends string = Runtime>
  extends Promise<Sandbox<R>>,
    Omit<Sandbox<R>, keyof SandboxMetadata | typeof Symbol.asyncDispose> {}

/** One runtime's sandboxes. `O` is what `create` takes: `SandboxOptions` for rowdy's, `CustomSandboxOptions<R>` for another. */
export interface ISandboxFactory<
  R extends string = Runtime,
  O = [R] extends [Runtime] ? SandboxOptions : CustomSandboxOptions<R>,
> {
  /** Starts a new sandbox. */
  create(options?: O): SandboxPromise<R>;
  /** Connects to a sandbox that is already running. */
  get(lookup: SandboxLookup<R>): Promise<Sandbox<R>>;
  /** The sandboxes in this account and region. */
  list(options?: SandboxListOptions<R>): Promise<SandboxList<R>>;
  /**
   * Deletes a sandbox, as its own `delete` does, and resolves to its metadata, or to undefined when there was none.
   * Refuses one whose `meta` doesn't have every entry given.
   */
  delete(lookup: SandboxLookup<R>): Promise<SandboxMetadata<R> | undefined>;
}

/** rowdy's runtimes by name, and a runtime of the caller's own by passing it as `runtime`: its `R` is inferred. */
export interface ISandbox extends ISandboxFactory {
  create(options?: SandboxOptions): SandboxPromise;
  create<R extends string>(options: CustomSandboxOptions<R> & { runtime: SandboxRuntime<R> }): SandboxPromise<R>;
  get(lookup: SandboxLookup): Promise<Sandbox>;
  get<R extends string>(lookup: SandboxLookup<R> & { runtime: SandboxRuntime<R> }): Promise<Sandbox<R>>;
  list(options?: SandboxListOptions): Promise<SandboxList>;
  list<R extends string>(options: SandboxListOptions<R> & { runtime: SandboxRuntime<R> }): Promise<SandboxList<R>>;
  delete(lookup: SandboxLookup): Promise<SandboxMetadata | undefined>;
  delete<R extends string>(
    lookup: SandboxLookup<R> & { runtime: SandboxRuntime<R> }
  ): Promise<SandboxMetadata<R> | undefined>;
}

export const Sandbox: ISandbox = {
  create: (options?: SandboxOptions | CustomSandboxOptions<string>) => SandboxImpl.create(options) as never,
  get: (lookup: SandboxLookup<string>) => SandboxImpl.get(lookup) as never,
  list: (options?: SandboxListOptions<string>) => SandboxImpl.list(options) as never,
  delete: (lookup: SandboxLookup<string>) => SandboxImpl.delete(lookup) as never,
};
