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

/** One sandbox on a runtime: what a runtime's `compute` makes. */
export interface SandboxCompute<R extends string = Runtime> {
  /** Set once `create` or `attach` has resolved. */
  readonly sandboxId: string;
  /** Whether `stop` works here, so an interrupt can use it. */
  readonly stoppable: boolean;
  /** Resolves when the sandbox is ready for a command. `signal` aborts the creation, and rejects with its reason. */
  create(spec: ComputeSpec, signal: AbortSignal): Promise<this>;
  /**
   * Resolves when a sandbox `create` made is connected, or to undefined when this runtime has none by that name: a miss
   * isn't an error, so its trace isn't one. Refuses one whose meta doesn't have every entry given.
   */
  attach(sandboxId: string, meta: Record<string, string> | undefined, signal: AbortSignal): Promise<this | undefined>;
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
  /** Resolves when the sandbox and what rowdy made for it are gone. Safe to call more than once. */
  delete(): Promise<this>;
  /** Resolves with its metadata as AWS says now. */
  status(): Promise<SandboxMetadata<R>>;
  /** Resolves when the file is written. */
  writeFile(path: string, content: Uint8Array, mode: number | undefined, signal: AbortSignal): Promise<void>;
  /** Resolves with the file's bytes, or null when it isn't there. */
  readFile(path: string, range: FileRange, signal: AbortSignal): Promise<Buffer | null>;
  /** Resolves when the directory is there. */
  mkDir(path: string, signal: AbortSignal): Promise<void>;
  /** Resolves with the endpoint for `port`, or the runtime's own, and a token for that port only, good for `minutes`. */
  url(port: number | undefined, minutes: number, signal: AbortSignal): Promise<SandboxUrl>;
}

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
  /** A compute for one sandbox, made before its `create` or `attach`. */
  compute(context: RuntimeContext<X>): SandboxCompute<R>;
  /** Every sandbox on this runtime. `context.signal` aborts the listing, and rejects with its reason. */
  list(context: RuntimeContext<X>): Promise<SandboxMetadata<R>[]>;
}
