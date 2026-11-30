import { AxiosInstance } from 'axios';
import { Logger } from '../log';
import { from, MonoTypeOperatorFunction, Observable } from 'rxjs';
import { execOf } from '../aws/exec';
import type { Environment } from '../environment';

export type ApiVersion = 'rowdy.run/v1alpha1';
export type ApiKind = 'Routes' | 'Cron' | 'Exec';
export type ApiSchema<Spec, Status> = {
  apiVersion: ApiVersion;
  kind: ApiKind;
  spec?: Spec;
  status: Status;
};

export type ExecFrame = { stream: number; payload: Buffer };

/** A command in a sandbox, running or exited. */
export interface Exec {
  readonly cmdId: string;
  /** Undefined while the command runs. */
  readonly exitCode: number | undefined;
  /** Whether `stdout` or `stderr` lost their start to the limit on what's kept. */
  readonly truncated: boolean;
  /** The stdout written so far, up to the last 1 MiB. */
  stdout(): Promise<string>;
  /** The stderr written so far, up to the last 1 MiB. */
  stderr(): Promise<string>;
  /** Resolves when the command exits, whatever its exit code. */
  wait(): Promise<ExecFinished>;
  /** Every frame so far, then each as it arrives, ending with the command. Each iteration reads them anew. */
  readonly frames: AsyncIterable<ExecFrame>;
  // TODO: kill
  // kill(signal?: NodeJS.Signals): Promise<void>;
}

export const Exec = {
  /**
   * A command's handle over its frames, which it reads from now until they end: what a runtime's `exec` resolves to.
   * Each frame's `stream` is one of `EXEC_STREAM`'s, and the last is an `EXIT`, whose payload is `{"code": number}`.
   */
  create: (cmdId: string, frames: AsyncIterable<ExecFrame>): Exec => {
    let handle: Exec | undefined;
    // The handle's frames and wait() carry an error; this subscription only follows them.
    execOf(() => cmdId, from(frames)).subscribe({ next: (exec) => (handle = exec), error: () => undefined });
    return handle!;
  },
};

export interface ExecFinished extends Exec {
  readonly exitCode: number;
}

export interface ExecOutputOptions {
  /** Where an earlier read stopped. Leave it out to start at the beginning. */
  cursor?: string;
  /** Keep only this stream. Defaults to both, merged. */
  stream?: 'stdout' | 'stderr';
  /** Milliseconds to wait for more once what's written has been read. Defaults to not waiting. */
  timeout?: number;
  signal?: AbortSignal;
}

/** Part of a command's output, read back from its log. */
export interface ExecOutput {
  /** The output read, in the order it was written. */
  text: string;
  /** Where this read stopped, for the next one. */
  cursor: string;
  /** Undefined until the read reaches the command's exit. */
  exitCode: number | undefined;
  /** Whether the command printed more than its log keeps, so the rest is gone. */
  dropped: boolean;
}

export interface IApi {
  http: AxiosInstance;
  log: Logger;
  environment: Pick<Environment, 'log' | 'registry'> | undefined;
}

export type PullImageOptions = {
  authorization?: string;
  registry?: string;
  // TODO: Support for plaform annotation
  platform?: 'linux/amd64' | 'linux/arm64';
  layersFrom?: string[];
  /** False to name the image as it would be in ECR without copying it there: only manifests are read. */
  upload?: boolean;
};

export interface IImageApi {
  log: Logger;
  http: AxiosInstance;
  registry: Observable<TRegistry>;
  pullImage(image: string, opts?: PullImageOptions): Observable<TPulledImage>;
}

export interface IRegistryApi {
  login(): Observable<TRegistry>;
  withSlug(slug: string): MonoTypeOperatorFunction<TRegistry>;
}

export type TPulledImage = {
  Image: string;
  ImageUri: string;
  /**
   * Where the image came from, as normalized, and the digest of the platform's image there. `base` is the image it was
   * built FROM, as its build annotated it, if it did.
   */
  Source?: {
    registry: string;
    namespace: string;
    name: string;
    tag: string;
    digest: string;
    base?: { name: string; digest?: string };
  };
  /** Each layers-from image, in order, with the digest of the platform's image it gave. */
  Layers?: { from: string; digest: string }[];
  Command?: string[];
  Entrypoint?: string[];
  Environment?: Record<string, string>;
  WorkDir?: string;
};

export type TRegistry = {
  registry: string;
  authorization?: string;
  withSlug: (slug: string) => Observable<TRegistry>;
};
