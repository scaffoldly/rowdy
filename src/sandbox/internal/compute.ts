import type { Exec, ExecOutput, ExecOutputOptions } from '../../api/types';
import type { AwsOptions, FileRange, Runtime, SandboxMetadata, SandboxUrl } from '..';
import type { ExecSpec } from '../../routes';
import type { Logger } from '../../log';

/** A sandbox can't do this, and trying again won't change that. */
export class SandboxError extends Error {}

/** What a sandbox has unless its options set it: its `image`, `timeout` in milliseconds, `memory` in MB. */
export const DEFAULTS = { image: 'scaffoldly/sandbox', timeout: 15 * 60 * 1000, memory: 512 };

/** The sizes a sandbox's `memory` takes, in MB. */
export const SANDBOX_MEMORY = [512, 1024, 2048, 4096, 8192, 16384] as const;

/** What a sandbox is, whatever it runs on. `timeout` is in milliseconds, `memory` in MB. */
export type ComputeSpec = {
  image: string;
  name: string;
  timeout: number;
  memory: number;
  env: Record<string, string>;
  /** Kept with the sandbox, for `list` and `attach` to match. */
  meta: Record<string, string>;
  /** Images whose layer goes into the sandbox's, after rowdy's. */
  layersFrom: string[];
  /** Whether `create` waits until a command can run, or only until the build has started. */
  wait: boolean;
};

/**
 * One sandbox on a runtime: what its runtime's `create`, `attach` and `list` resolve to. Its fields say what it was when
 * last asked, and `metadata()` asks again.
 */
export interface SandboxCompute<R extends string = Runtime> extends Readonly<SandboxMetadata<R>> {
  /** Whether `stop` works here, so an interrupt can use it. */
  readonly stoppable: boolean;
  /**
   * Resolves with the command's handle once it has started. The command is followed until it exits, or until `signal`
   * aborts, which fails the handle's `frames` and `wait()`.
   */
  exec(spec: ExecSpec, signal: AbortSignal): Promise<Exec>;
  /** Resolves with part of a command's output read back from its log. */
  output(cmdId: string, options?: ExecOutputOptions): Promise<ExecOutput>;
  /** Resolves when nothing is left running. Safe to call more than once. Never aborted: it's what an abort runs. */
  stop(): Promise<this>;
  /** Resolves when its VM is suspended, or it has none. Safe to call more than once. */
  suspend(): Promise<this>;
  /** Resolves when its VM is running. */
  resume(): Promise<this>;
  /** Resolves when the sandbox and what rowdy made for it are gone, its `status` then `deleted`. Safe to call more than once. */
  delete(): Promise<this>;
  /** Resolves with its metadata as its runtime says now, which its own fields then say too. */
  metadata(): Promise<SandboxMetadata<R>>;
  /** Resolves when the file is written. */
  writeFile(path: string, content: Uint8Array, mode: number | undefined, signal: AbortSignal): Promise<void>;
  /** Resolves with the file's bytes, or null when it isn't there. */
  readFile(path: string, range: FileRange, signal: AbortSignal): Promise<Buffer | null>;
  /** Resolves when the directory is there. */
  mkDir(path: string, signal: AbortSignal): Promise<void>;
  /** Resolves with the endpoint for `port`, or the runtime's own, and a token for that port only, good for `minutes`. */
  url(port: number | undefined, minutes: number, signal: AbortSignal): Promise<SandboxUrl>;
}

/** One of `M`'s runtimes by name, with what that runtime adds. */
export type ByName<M, T extends { runtime?: unknown }> = {
  [N in keyof M & string]: Omit<T, 'runtime'> & { runtime?: N } & M[N];
}[keyof M & string];
/** A runtime of the caller's own, passed itself, with what it adds. */
export type Passed<T, N extends string, X> = Omit<T, 'runtime'> & { runtime: SandboxRuntime<N, X> } & X;

/** rowdy's log for a sandbox, at its `logLevel`, to its `loggerProvider`: a message, and attributes to go with it. */
export type RuntimeLog = Pick<Logger, 'debug' | 'info' | 'warn' | 'error'>;

/** What rowdy hands a runtime for a sandbox, or for a listing, with what the runtime adds, `X`, as the caller gave it. */
export type RuntimeContext<X = AwsOptions> = Readonly<X> & {
  /** Aborts when the sandbox is disposed, or when the call's own `signal` aborts. */
  readonly signal: AbortSignal;
  /** Milliseconds between polls, as the caller's `pollInterval` said. */
  readonly pollInterval: number | undefined;
  readonly log: RuntimeLog;
};

/**
 * Where sandboxes run: rowdy's own, or one passed as `runtime` to `Sandbox.create`, `get`, `list` and `delete`, which
 * then trace and log it as they do rowdy's.
 */
export interface SandboxRuntime<R extends string, X = AwsOptions> {
  /** Its name, which each of its sandboxes' `runtime` says. */
  readonly runtime: R;
  /** Environment variables a sandbox has unless its options set them. */
  readonly env?: Record<string, string>;
  /** Throws for a spec it can't run, before anything starts. */
  assert?(spec: Pick<ComputeSpec, 'timeout' | 'memory' | 'env' | 'meta'>): void;
  /** Resolves when a new sandbox is ready for a command. `signal` aborts the creation, and rejects with its reason. */
  create(spec: ComputeSpec, context: RuntimeContext<X>, signal: AbortSignal): Promise<SandboxCompute<R>>;
  /**
   * Resolves with the sandbox by that name, or undefined when this runtime has none: a miss isn't an error, so its trace
   * isn't one. Refuses one whose meta doesn't have every entry given. It may be one this runtime already holds.
   */
  attach(
    name: string,
    meta: Record<string, string> | undefined,
    context: RuntimeContext<X>,
    signal: AbortSignal
  ): Promise<SandboxCompute<R> | undefined>;
  /** Every sandbox on this runtime, each as its fields say. `context.signal` aborts the listing. */
  list(context: RuntimeContext<X>): Promise<SandboxCompute<R>[]>;
}
