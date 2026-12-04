import type { Exec, ExecOutput, ExecOutputOptions } from '../../api/types';
import type { AwsOptions, FileRange, ISecretAccessor, Runtime, SandboxMetadata, SandboxUrl, SecretOptions } from '..';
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
  /** Kept with the sandbox, for `get`, `list` and `delete` to match. */
  meta: Record<string, string>;
  /** Images whose layer goes into the sandbox's, after rowdy's. */
  layersFrom: string[];
  /** Whether `create` waits until a command can run, or only until the build has started. */
  wait: boolean;
};

/**
 * One sandbox on a runtime: what its runtime's `create`, `lookup` and `list` resolve to. Its fields say what it was when
 * last asked, and `metadata()` asks again.
 */
export interface ISandboxCompute<R extends string = Runtime> extends Readonly<SandboxMetadata<R>>, ISecretAccessor {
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
  /**
   * Resolves with the endpoint for `port`, or the runtime's own, and a token for that port only, which stops working
   * `expiresIn` minutes from now.
   */
  url(port: number | undefined, expiresIn: number, signal: AbortSignal): Promise<Omit<SandboxUrl, 'proxy' | 'toJSON'>>;
}

/** One of `M`'s runtimes by name, with what that runtime adds. */
export type ByName<M, T extends { runtime?: unknown }> = {
  [N in keyof M & string]: Omit<T, 'runtime'> & { runtime?: N } & M[N];
}[keyof M & string];
/**
 * Options for a runtime of the caller's own, passed itself: what `T` takes, with the runtime as its `runtime`, and what
 * the runtime adds, `X`.
 */
export type WithRuntime<T, N extends string, X> = Omit<T, 'runtime'> & { runtime: ISandboxRuntime<N, X> } & X;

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
export interface ISandboxRuntime<R extends string, X = AwsOptions> {
  /** Its name, which each of its sandboxes' `runtime` says. */
  readonly runtime: R;
  /** Environment variables a sandbox has unless its options set them. */
  readonly env?: Record<string, string>;
  /**
   * Throws a `RangeError` for any of these it can't take, before anything starts: each one given. A create gives all of
   * them; a lookup gives its `meta`.
   */
  assert(spec: Partial<Pick<ComputeSpec, 'timeout' | 'memory' | 'env' | 'meta'>>): void;
  /** Resolves when a new sandbox is ready for a command. `signal` aborts the creation, and rejects with its reason. */
  create(spec: ComputeSpec, context: RuntimeContext<X>, signal: AbortSignal): Promise<ISandboxCompute<R>>;
  /**
   * Resolves with the sandbox by that name, or undefined when this runtime has none: a miss isn't an error, so its trace
   * isn't one. It may be one this runtime already holds. Whether it's the caller's, by its `meta`, is rowdy's to say.
   */
  lookup(name: string, context: RuntimeContext<X>, signal: AbortSignal): Promise<ISandboxCompute<R> | undefined>;
  /** Every sandbox on this runtime, each as its fields say. `context.signal` aborts the listing. */
  list(context: RuntimeContext<X>): Promise<ISandboxCompute<R>[]>;
}

/**
 * A sandbox on a runtime, to extend: its fields are its `snapshot`, which it's made with, and which its `metadata()`
 * keeps up to date.
 */
export abstract class SandboxCompute<
  R extends string = Runtime,
  O extends ISandboxRuntime<R, object> = ISandboxRuntime<R, AwsOptions>,
> implements ISandboxCompute<R>
{
  /** Whether `stop` works here, so an interrupt can use it. */
  abstract readonly stoppable: boolean;
  /**
   * What's known of it, such as a listing's word on it: its fields until `metadata()` asks again. A subclass sets it,
   * and its `metadata()` keeps it up to date.
   */
  protected snapshot: Partial<SandboxMetadata<R>>;

  /**
   * `owner` is the runtime that made it, or found it, as its own class: `O`. `opts` is what's known of it then: what its
   * spec says, when it's made, or what a listing says.
   */
  protected constructor(
    protected readonly owner: O,
    opts: Partial<SandboxMetadata<R>> = {}
  ) {
    this.snapshot = opts;
  }

  /** Its runtime's name. */
  get runtime(): R {
    return this.owner.runtime;
  }

  get name(): string {
    return this.snapshot.name ?? '';
  }

  get meta(): Record<string, string> {
    return this.snapshot.meta ?? {};
  }

  get status(): SandboxMetadata['status'] {
    return this.snapshot.status ?? 'pending';
  }

  get reason(): string | undefined {
    return this.snapshot.reason;
  }

  get startedAt(): Date | undefined {
    return this.snapshot.startedAt;
  }

  get expiresAt(): Date | undefined {
    return this.snapshot.expiresAt;
  }

  get memory(): number | undefined {
    return this.snapshot.memory;
  }

  get timeout(): number | undefined {
    return this.snapshot.timeout;
  }

  /**
   * Starts the command and resolves with its handle, which `Exec.create` builds from the command's frames. The command
   * is followed until it exits, or until `signal` aborts, which fails the handle's `frames` and `wait()`. Rejects at
   * once for a `signal` that has already aborted, starting nothing.
   */
  abstract exec(spec: ExecSpec, signal: AbortSignal): Promise<Exec>;
  /** Resolves with part of a command's output, by its `cmdId`, read back from wherever its runtime keeps it. */
  abstract output(cmdId: string, options?: ExecOutputOptions): Promise<ExecOutput>;
  /**
   * Ends everything running in the sandbox, and resolves when nothing is left running. Safe to call more than once.
   * Takes no signal: it's what an abort runs. A runtime that can't stop rejects with a `SandboxError`.
   */
  abstract stop(): Promise<this>;
  /**
   * Suspends the sandbox, keeping its memory, files and processes, and resolves once it's suspended, or has nothing to
   * suspend. Safe to call more than once. A runtime that can't suspend rejects with a `SandboxError`.
   */
  abstract suspend(): Promise<this>;
  /**
   * Resumes a suspended sandbox, or starts a stopped one, and resolves once it's running. A runtime that can't rejects
   * with a `SandboxError`.
   */
  abstract resume(): Promise<this>;
  /**
   * Removes the sandbox and whatever its runtime made for it, and resolves when it's gone. Safe to call more than once,
   * and for one already gone.
   */
  abstract delete(): Promise<this>;
  /** Asks its runtime what the sandbox is now, keeps the answer as its `snapshot`, and resolves with it. */
  abstract metadata(): Promise<SandboxMetadata<R>>;
  /**
   * Sets the secret `name` to `value`, replacing what was there; a null `value` removes it. A runtime without secrets
   * rejects with a `SandboxError`.
   */
  abstract putSecret(name: string, value: string | null, options?: SecretOptions): Promise<void>;
  /** Resolves with the names of its secrets. A runtime without secrets rejects with a `SandboxError`. */
  abstract listSecrets(options?: SecretOptions): Promise<string[]>;
  /** Resolves with the secret `name`'s value, or undefined. A runtime without secrets rejects with a `SandboxError`. */
  abstract getSecret(name: string, options?: SecretOptions): Promise<string | undefined>;
  /** Resolves with every secret, by name. A runtime without secrets rejects with a `SandboxError`. */
  abstract getSecrets(options?: SecretOptions): Promise<Record<string, string>>;
  /**
   * Writes `content` to `path`, replacing what was there, with `mode` if given, and resolves when it's written. A
   * runtime without files rejects with a `SandboxError`.
   */
  abstract writeFile(path: string, content: Uint8Array, mode: number | undefined, signal: AbortSignal): Promise<void>;
  /**
   * Resolves with the bytes of `path` in `range`, no bytes from past its end, or null when it isn't there. A runtime
   * without files rejects with a `SandboxError`.
   */
  abstract readFile(path: string, range: FileRange, signal: AbortSignal): Promise<Buffer | null>;
  /**
   * Makes the directory and its parents, and resolves when it's there, whether or not it was before. A runtime without
   * files rejects with a `SandboxError`.
   */
  abstract mkDir(path: string, signal: AbortSignal): Promise<void>;
  /**
   * Resolves with the endpoint for `port`, or the runtime's own without one, and a token that reaches that port and no
   * other, which stops working `expiresIn` minutes from now, or as near to that as the runtime grants: the `expiresAt` it
   * resolves with says. Rejects with a `SandboxError` for a port it can't serve, and a runtime that serves no ports
   * always does.
   */
  abstract url(
    port: number | undefined,
    expiresIn: number,
    signal: AbortSignal
  ): Promise<Omit<SandboxUrl, 'proxy' | 'toJSON'>>;
}

/** Where sandboxes run, to extend. */
export abstract class SandboxRuntime<R extends string, X = AwsOptions> implements ISandboxRuntime<R, X> {
  /** Its name, which each of its sandboxes' `runtime` says, and which `Sandbox` refuses for a runtime not its own. */
  abstract readonly runtime: R;
  /** Environment variables a sandbox has unless its options set them. */
  readonly env?: Record<string, string>;
  /**
   * Throws a `RangeError` for any of these it can't take, before anything starts: each one given, such as a `meta` key or
   * value its backend can't store. A create gives all of them; a lookup gives the string values of its `meta`.
   */
  abstract assert(spec: Partial<Pick<ComputeSpec, 'timeout' | 'memory' | 'env' | 'meta'>>): void;
  /**
   * Makes a new sandbox from `spec`, and resolves with its compute once a command can run there, or, without
   * `spec.wait`, once it's being built. `context` is the caller's signal, `pollInterval` and log, with what this runtime
   * adds. `signal` aborts the creation, which rejects with its reason.
   */
  abstract create(spec: ComputeSpec, context: RuntimeContext<X>, signal: AbortSignal): Promise<ISandboxCompute<R>>;
  /**
   * Resolves with the compute of the sandbox named `name`, or undefined when this runtime has none: a miss isn't an
   * error. It may be a compute this runtime already holds. Whether it's the caller's, by its `meta`, is rowdy's to say:
   * a runtime doesn't check.
   */
  abstract lookup(
    name: string,
    context: RuntimeContext<X>,
    signal: AbortSignal
  ): Promise<ISandboxCompute<R> | undefined>;
  /**
   * Resolves with the compute of every sandbox on this runtime, each with what the listing said of it as its fields.
   * `context.signal` aborts the listing.
   */
  abstract list(context: RuntimeContext<X>): Promise<ISandboxCompute<R>[]>;
}
