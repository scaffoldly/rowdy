import { isAxiosError } from 'axios';
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  GetMicrovmImageCommand,
  GetMicrovmImageVersionCommand,
  LambdaMicrovmsClient,
  ListMicrovmsCommand,
  ListTagsCommand,
  paginateListMicrovmImages,
  paginateListMicrovmImageVersions,
  paginateListMicrovms,
  ResumeMicrovmCommand,
  RunMicrovmCommand,
  RunMicrovmCommandOutput,
  SuspendMicrovmCommand,
  TerminateMicrovmCommand,
} from '@aws-sdk/client-lambda-microvms';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { paginateGetResources, ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  catchError,
  concat,
  concatMap,
  defaultIfEmpty,
  defer,
  filter,
  first,
  forkJoin,
  from,
  last,
  map,
  merge,
  mergeMap,
  finalize,
  Observable,
  of,
  repeat,
  share,
  shareReplay,
  switchMap,
  fromEvent,
  take,
  takeUntil,
  tap,
  throwError,
  timer,
  toArray,
  EMPTY,
  ReplaySubject,
  ignoreElements,
  connectable,
  firstValueFrom,
  iif,
  lastValueFrom,
  race,
  retry,
  BehaviorSubject,
} from 'rxjs';
import type { AwsOptions, FileRange, SandboxMetadata, SandboxPayload, SandboxUrl, SecretOptions } from '../../sandbox';
import { Exec, ExecOutput, ExecOutputOptions } from '../../api/types';
import type { SandboxEnvironment } from '../../sandbox/internal/environment';
import { Attributes, Logger, Redact, Trace } from '../../log';
import { ExecSpec } from '../../routes';
import {
  ComputeSpec,
  SANDBOX_MEMORY,
  SandboxCompute,
  SandboxError,
  SandboxRuntime,
} from '../../sandbox/internal/compute';
import { META_TAG, TAG_KEY_REGEX, TAG_VALUE_REGEX } from '../tags';
import { isMicrovmImageArn, isNotFound, PLATFORMS, ROWDY_PLATFORM } from '../shared';
import { ownedBucket } from '../s3';
import { AwsClientLog } from '../logger';
import { CmdId, execOf, execOutput, execRead, framesOf } from '../exec';
import { EXEC_FILES, EXEC_ID_HEADER, EXEC_PATH, FILES_PATH, HOOKS_PORT } from './hooks';
import { concurrency } from '../../concurrency';
import { BUCKET_OWNER, BUCKET_PREFIX, COMPUTE_TAG, MEMORY_TAG, MicrovmImage, POLL, TIMEOUT_TAG } from './index';

const DEAD: ReadonlyArray<string> = ['TERMINATING', 'TERMINATED'];

/** A VM in these states is billed for its snapshot, not compute. */
const ASLEEP: ReadonlyArray<string> = ['SUSPENDING', 'SUSPENDED'];

/** Seconds a VM exists, running or suspended. AWS's most, and not adjustable. */
const LIFETIME = 28_800;

/** The most bytes `RunMicrovm` takes as a VM's run hook payload: here, the base64 of its JSON. */
const RUN_HOOK_PAYLOAD = 16_384;

export { POLL };

/** How often a command's file in the VM is read again while `output` waits for more, in milliseconds. */
export const EXEC_FILE_POLL = { delay: 1000 };

/** How often a terminating VM is polled, in milliseconds. */
export const TERMINATE_POLL = { delay: 250 };

type Vm = { microvmId: string; endpoint: string; imageVersion: string; startedAt: Date };

/**
 * A sandbox started from a prebuilt image, kept in the sandbox bucket under `RECORDS`: its one VM, whose id is the
 * sandbox's. The VM runs with no role, so it writes no log, and its command output is read from the VM.
 */
export type PrebuiltRecord = {
  microvmId: string;
  name: string;
  meta: Record<string, string>;
  /** In milliseconds. */
  timeout: number;
  /** In MB; a record from before it was kept hasn't it. */
  memory?: number;
  imageArn: string;
  imageVersion: string;
  bucket: string;
  startedAt: string;
};

/** Where a sandbox started from a prebuilt image is kept, by its VM's id. */
export const RECORDS = 'sandboxes/';

/** Where a sandbox's payload is kept, by its id. */
const payloadKey = (sandboxId: string): string => `${sandboxId}/payload.json`;

/** A payload as RunMicrovm takes it, the base64 of its JSON. Throws for one past what a run hook takes. */
const toRunHookPayload = (payload: SandboxPayload): string => {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
  if (encoded.length > RUN_HOOK_PAYLOAD) {
    throw new SandboxError(
      `A sandbox's env and secrets are at most ${RUN_HOOK_PAYLOAD} bytes as base64 JSON, not ${encoded.length}`
    );
  }
  return encoded;
};

/** A sandbox started from a prebuilt image is named for its VM. */
const MICROVM_ID = /^microvm-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Each image's VM while it's being found or started, shared by every handle in the process. */
const STARTING = new Map<string, Observable<Vm>>();

/** Sandboxes on Lambda microVMs: each an image, built from the sandbox's, and the VMs started from it. */
@Trace
export class MicrovmRuntime extends SandboxRuntime<'aws.microvm', AwsOptions> {
  readonly runtime = 'aws.microvm' as const;

  override readonly env = {};

  async create(spec: ComputeSpec, environment: SandboxEnvironment, signal: AbortSignal): Promise<MicrovmCompute> {
    const { name, meta, memory, timeout } = spec;
    return new MicrovmCompute(this, environment, undefined, { name, meta, memory, timeout }).create(spec, signal);
  }

  async lookup(
    name: string,
    environment: SandboxEnvironment,
    signal: AbortSignal
  ): Promise<MicrovmCompute | undefined> {
    return new MicrovmCompute(this, environment).lookup(name, signal);
  }

  @Attributes({ self: () => ({ 'rowdy.sandbox.runtime': 'aws.microvm' }) })
  async list(environment: SandboxEnvironment): Promise<MicrovmCompute[]> {
    const { credentials, log, signal } = environment;
    const microvms = new LambdaMicrovmsClient({ credentials });
    const tagging = new ResourceGroupsTaggingAPIClient({ credentials });
    const s3 = new S3Client({ credentials });
    const listed$ = forkJoin([
      from(paginateListMicrovms({ client: microvms }, {})).pipe(
        concatMap(({ items = [] }) => items),
        toArray()
      ),
      from(paginateListMicrovmImages({ client: microvms }, {})).pipe(
        concatMap(({ items = [] }) => items),
        toArray()
      ),
      // Every sandbox image's tags, in pages: ListTags is one image a call, and the account throttles it, as a 400.
      from(paginateGetResources({ client: tagging }, { TagFilters: [{ Key: COMPUTE_TAG, Values: ['microvm'] }] })).pipe(
        concatMap(({ ResourceTagMappingList = [] }) => ResourceTagMappingList),
        map(({ ResourceARN, Tags = [] }): [string, Record<string, string>] => [
          ResourceARN!,
          Object.fromEntries(Tags.map(({ Key, Value }) => [Key!, Value ?? ''])),
        ]),
        toArray(),
        map((tagged) => new Map(tagged))
      ),
    ]).pipe(
      switchMap(([vms, images, tagged]) =>
        merge(
          // A sandbox started from a prebuilt image is its one live VM, its record kept by the VM's id: so only a live VM
          // not on a sandbox's own image is looked for, and none without a sandbox bucket.
          ownedBucket(s3, log, BUCKET_PREFIX, BUCKET_OWNER, false).pipe(
            switchMap((Bucket) =>
              from(vms).pipe(
                filter(({ state, imageArn }) => !!state && !DEAD.includes(state) && !tagged.has(imageArn!)),
                mergeMap(
                  ({ microvmId, state }) =>
                    defer(() => s3.send(new GetObjectCommand({ Bucket, Key: `${RECORDS}${microvmId}.json` }))).pipe(
                      switchMap(({ Body }) => Body!.transformToString()),
                      map((text) => ({ record: JSON.parse(text) as PrebuiltRecord, state: state! })),
                      // A VM with no record isn't a sandbox.
                      catchError((error) => (error?.name === 'NoSuchKey' ? EMPTY : throwError(() => error)))
                    ),
                  concurrency()
                )
              )
            ),
            map(({ record, state }) => {
              const startedAt = new Date(record.startedAt);
              // As listed: its VM, by its record.
              return new MicrovmCompute(
                this,
                environment,
                { record },
                {
                  name: record.microvmId,
                  runtime: 'aws.microvm',
                  meta: record.meta,
                  memory: record.memory,
                  timeout: record.timeout,
                  status: ASLEEP.includes(state) ? 'suspended' : 'running',
                  startedAt,
                  expiresAt: new Date(startedAt.getTime() + LIFETIME * 1000),
                }
              );
            })
          ),
          from(images).pipe(
            // A deleted sandbox's image lingers for a while. An image of the account's own, not a sandbox, has no compute
            // tag, so it isn't tagged.
            filter(({ state, imageArn }) => state !== 'DELETING' && state !== 'DELETED' && tagged.has(imageArn!)),
            map(({ imageArn, name, state, latestActiveImageVersion }) => {
              const Tags = tagged.get(imageArn!)!;
              const [live] = vms.filter(
                ({ imageArn: arn, state }) => arn === imageArn && state && !DEAD.includes(state)
              );
              // As listed: its image, by its ARN.
              return new MicrovmCompute(
                this,
                environment,
                { imageArn: imageArn! },
                {
                  name: name!,
                  runtime: 'aws.microvm',
                  meta: Object.fromEntries(
                    Object.entries(Tags)
                      .filter(([key]) => key.startsWith(META_TAG))
                      .map(([key, value]) => [key.slice(META_TAG.length), value])
                  ),
                  memory: Tags[MEMORY_TAG] ? Number(Tags[MEMORY_TAG]) : undefined,
                  timeout: Tags[TIMEOUT_TAG] ? Number(Tags[TIMEOUT_TAG]) * 1000 : undefined,
                  status: state?.endsWith('FAILED')
                    ? 'failed'
                    : !latestActiveImageVersion || state?.endsWith('ING')
                      ? 'pending'
                      : !live
                        ? 'stopped'
                        : ASLEEP.includes(live.state!)
                          ? 'suspended'
                          : 'running',
                  startedAt: live?.startedAt,
                  expiresAt: live?.startedAt ? new Date(live.startedAt.getTime() + LIFETIME * 1000) : undefined,
                }
              );
            })
          )
        )
      ),
      toArray(),
      finalize(() => {
        microvms.destroy();
        tagging.destroy();
        s3.destroy();
      })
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

  assert({ timeout, memory, env, meta }: Partial<Pick<ComputeSpec, 'timeout' | 'memory' | 'env' | 'meta'>>): void {
    if (!PLATFORMS.includes(ROWDY_PLATFORM)) {
      throw new RangeError(`ROWDY_PLATFORM must be ${PLATFORMS.join(' or ')}, got ${ROWDY_PLATFORM}`);
    }
    if (timeout !== undefined && (!Number.isInteger(timeout / 1000) || timeout < 1000 || timeout > 28_800_000)) {
      throw new RangeError(`timeout must be whole seconds from 1000 to 28800000 ms, got ${timeout}`);
    }
    if (memory !== undefined && !(SANDBOX_MEMORY as readonly number[]).includes(memory)) {
      throw new RangeError(`memory must be one of ${SANDBOX_MEMORY.join(', ')}, got ${memory}`);
    }
    // ROWDY_ENTRYPOINT is its image's, not one of its VM's variables.
    const variables = Object.keys(env ?? {}).filter((key) => key !== 'ROWDY_ENTRYPOINT').length;
    if (variables > 50) {
      throw new RangeError(`env must have at most 50 variables, got ${variables}`);
    }
    Object.entries(meta ?? {}).forEach(([key, value]) => {
      if (typeof value !== 'string' || !TAG_KEY_REGEX.test(`${META_TAG}${key}`) || !TAG_VALUE_REGEX.test(value)) {
        throw new RangeError(`meta must be what AWS takes in a tag, got ${key}=${value}`);
      }
    });
  }
}

@Trace
export class MicrovmCompute extends SandboxCompute<'aws.microvm', MicrovmRuntime> {
  readonly stoppable = true;
  // Logs what its AWS clients do, to its own log.
  private clients = new AwsClientLog(() => this.log);

  private microvms = new LambdaMicrovmsClient({ logger: this.clients, credentials: this.environment.credentials });
  private sts = new STSClient({ logger: this.clients, credentials: this.environment.credentials });
  private s3 = new S3Client({ logger: this.clients, credentials: this.environment.credentials });
  private tagging = new ResourceGroupsTaggingAPIClient({
    logger: this.clients,
    credentials: this.environment.credentials,
  });

  // Set for a sandbox started from a prebuilt image, which is its VM rather than an image of its own.
  private record?: PrebuiltRecord;

  // What rowdy makes for the sandbox, apart from its running VMs.
  private image = new MicrovmImage(this.environment);
  private commands = new Set<AbortController>();
  // Its payload as last read or written here, or undefined until then.
  private readonly payload$ = new BehaviorSubject<SandboxPayload | undefined>(undefined);
  // Each VM's token for the hooks port, asked for on first use and replayed until half its life is gone.
  private hooksTokens = new Map<string, Observable<Record<string, string>>>();

  // A listed sandbox comes with its record or its image's ARN, and what the listing said of it.
  constructor(
    owner: MicrovmRuntime,
    private environment: SandboxEnvironment,
    listed?: { record?: PrebuiltRecord; imageArn?: string },
    snapshot?: Partial<SandboxMetadata<'aws.microvm'>>
  ) {
    super(owner, snapshot);
    this.record = listed?.record;
    if (listed?.imageArn) this.image.withArn(listed.imageArn);
  }

  get log(): Logger {
    return this.environment.log.child(this);
  }

  // The image's ARN has the account in it, so only its name leaves rowdy.
  get sandboxId(): string {
    return this.record?.microvmId ?? this.imageArn.split(':').pop()!;
  }

  private get imageArn(): string {
    if (this.record) return this.record.imageArn;
    const { ImageArn } = this.image.State;
    if (!ImageArn) {
      throw new Error('Sandbox has no image');
    }
    return ImageArn;
  }

  @Redact({ args: (spec: ComputeSpec) => [{ ...spec, env: '[env]' }] })
  async create(
    { image, name, timeout, memory, env, meta, layersFrom, wait }: ComputeSpec,
    signal: AbortSignal
  ): Promise<this> {
    // ROWDY_ENTRYPOINT in its env is its image's, as the process's is a Prebuild's, and not its VM's.
    const { ROWDY_ENTRYPOINT: entrypoint, ...vmEnv } = env ?? {};
    const initialPayload: SandboxPayload = { env: vmEnv, secrets: {} };
    // Refused before anything is made.
    toRunHookPayload(initialPayload);
    this.image
      .withName(name)
      .withImage(image, layersFrom, entrypoint?.split(' ').filter(Boolean))
      .withTimeout(timeout)
      .withMemory(memory)
      .withMeta(meta)
      .withWait(wait);

    // An image prebuilt from exactly what this sandbox would build, with nothing copied: the images of its repository,
    // architecture, memory and capabilities, by their tags, then the version whose description says its spec.
    const prebuilt$ = this.image.prebuilt(false).pipe(
      switchMap(({ tags, description }) =>
        from(
          paginateGetResources(
            { client: this.tagging },
            {
              TagFilters: [
                'registry',
                'namespace',
                'name',
                'architecture',
                'minimumMemoryInMiB',
                'additionalOsCapabilities',
              ].map((Key) => ({ Key, Values: [tags[Key]!] })),
            }
          )
        ).pipe(
          concatMap(({ ResourceTagMappingList = [] }) => ResourceTagMappingList),
          map(({ ResourceARN }) => ResourceARN!),
          filter((imageArn) => imageArn.includes(':microvm-image:')),
          concatMap((imageArn) =>
            from(paginateListMicrovmImageVersions({ client: this.microvms }, { imageIdentifier: imageArn })).pipe(
              concatMap(({ items = [] }) => items),
              filter((version) => version.description === description && version.state === 'SUCCESSFUL'),
              map(({ imageVersion }) => ({ imageArn, imageVersion: imageVersion!, imageMemory: memory }))
            )
          ),
          take(1),
          defaultIfEmpty(undefined)
        )
      ),
      // None, or a lookup that fails, builds as it would without one: except an image its registry hasn't, which a build
      // would only ask for again, retries and all.
      catchError((error) => {
        if (isAxiosError(error) && error.response?.status === 404) return throwError(() => error);
        if (!isNotFound(error)) this.log.debug('Prebuilt Image Lookup Failed', { error });
        return of(undefined);
      })
    );

    // A microVM image by its ARN is the one that runs, or an error: nothing is looked for or built in its place.
    const created$ = (isMicrovmImageArn(image) ? this.activeVersion(image) : prebuilt$).pipe(
      switchMap((found) => {
        if (!found) {
          // Built and waited for, it runs as one from a prebuilt image does; not waited for, its first command starts it.
          // Either way its VM gets its env from its payload, never its image.
          let payloadStored = false;
          return this.image.observe().pipe(
            // First once its image is pulled, before AWS makes it: stored any sooner, a failed pull would leave it behind.
            concatMap((image) => {
              if (payloadStored) return of(image);
              payloadStored = true;
              return this.writePayload(name, (payload) => ({ ...payload, env: vmEnv }), { signal });
            }),
            last(),
            // With no image there's no sandbox, so nothing would ever delete its payload.
            catchError((error) =>
              concat(
                payloadStored ? this.deletePayloadWithoutImage(name) : EMPTY,
                throwError(() => error)
              )
            ),
            switchMap(() => (wait ? this.vm() : of(undefined))),
            map(() => this)
          );
        }

        const { imageArn, imageVersion, imageMemory } = found;
        let started: string | undefined;
        this.log.info('Starting From A Prebuilt Image');

        return forkJoin({
          bucket: ownedBucket(this.s3, this.log, BUCKET_PREFIX, BUCKET_OWNER),
          // No execution role: code in the VM could read a role's credentials, and with none it has nothing to use.
          // Its one VM never starts again, so its env is stored nowhere.
          run: this.runVM({
            imageIdentifier: imageArn,
            imageVersion,
            idle: timeout / 1000,
            payload: initialPayload,
          }).pipe(tap(({ microvmId }) => (started = microvmId))),
        }).pipe(
          switchMap(({ bucket, run: { microvmId: microvmIdentifier } }) =>
            (wait
              ? defer(() => this.microvms.send(new GetMicrovmCommand({ microvmIdentifier }))).pipe(
                  repeat({ delay: this.environment.pollInterval ?? POLL.delay }),
                  first(({ state }) => state !== 'PENDING'),
                  map(({ state, stateReason, startedAt }) => {
                    if (state === undefined || DEAD.includes(state)) {
                      throw new Error(`Sandbox ${microvmIdentifier} stopped: ${stateReason ?? state}`);
                    }
                    return startedAt;
                  })
                )
              : of(undefined)
            ).pipe(
              map(
                (startedAt): PrebuiltRecord => ({
                  microvmId: microvmIdentifier!,
                  name,
                  meta,
                  timeout,
                  memory: imageMemory,
                  imageArn,
                  imageVersion,
                  bucket,
                  startedAt: (startedAt ?? new Date()).toISOString(),
                })
              )
            )
          ),
          switchMap((record) =>
            from(
              this.s3.send(
                new PutObjectCommand({
                  Bucket: record.bucket,
                  Key: `${RECORDS}${record.microvmId}.json`,
                  Body: JSON.stringify(record),
                  ContentType: 'application/json',
                })
              )
            ).pipe(map(() => record))
          ),
          tap((record) => (this.record = record)),
          map(() => this),
          // A VM started for a sandbox that has no record would run on unseen until its timeout.
          catchError((error) =>
            concat(
              (started ? this.terminate(started) : EMPTY).pipe(
                ignoreElements(),
                catchError((cleanup) => {
                  this.log.warn('Sandbox Cleanup Failed', { error: cleanup });
                  return EMPTY;
                })
              ),
              throwError(() => error)
            )
          )
        );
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

  /** A microVM image's newest active version, and its memory, in MB. */
  private activeVersion(
    imageArn: string
  ): Observable<{ imageArn: string; imageVersion: string; imageMemory?: number } | undefined> {
    return defer(() => this.microvms.send(new GetMicrovmImageCommand({ imageIdentifier: imageArn }))).pipe(
      catchError((error) =>
        throwError(() => (isNotFound(error) ? new SandboxError(`There is no microVM image ${imageArn}`) : error))
      ),
      switchMap(({ latestActiveImageVersion: imageVersion, state }) => {
        if (!imageVersion) throw new SandboxError(`${imageArn} has no active version to start: ${state}`);
        return defer(() =>
          this.microvms.send(new GetMicrovmImageVersionCommand({ imageIdentifier: imageArn, imageVersion }))
        ).pipe(
          map(({ resources }) => ({
            imageArn,
            imageVersion,
            imageMemory: resources?.[0]?.minimumMemoryInMiB,
          }))
        );
      })
    );
  }

  async lookup(sandboxId: string, signal: AbortSignal): Promise<this | undefined> {
    if (MICROVM_ID.test(sandboxId)) {
      return lastValueFrom(
        race(
          iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
            switchMap(() => throwError(() => signal.reason))
          ),
          ownedBucket(this.s3, this.log, BUCKET_PREFIX, BUCKET_OWNER, false).pipe(
            switchMap((Bucket) => this.s3.send(new GetObjectCommand({ Bucket, Key: `${RECORDS}${sandboxId}.json` }))),
            switchMap(({ Body }) => Body!.transformToString()),
            map((text) => JSON.parse(text) as PrebuiltRecord),
            // No record, or no sandbox bucket at all, is no sandbox here.
            catchError((error) => (error?.name === 'NoSuchKey' ? EMPTY : throwError(() => error))),
            map((record) => {
              this.record = record;
              return this;
            })
          )
        ),
        { defaultValue: undefined }
      );
    }
    // AWS finds an image only by its ARN, which is the caller's own account and region.
    return lastValueFrom(
      race(
        iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
          switchMap(() => throwError(() => signal.reason))
        ),
        forkJoin({
          Region: defer(() => this.microvms.config.region()),
          Identity: defer(() => this.sts.send(new GetCallerIdentityCommand({}))),
        }).pipe(
          map(({ Region, Identity: { Account } }) => `arn:aws:lambda:${Region}:${Account}:microvm-image:${sandboxId}`),
          switchMap((imageArn) =>
            from(this.microvms.send(new ListTagsCommand({ Resource: imageArn }))).pipe(
              map(({ Tags }) => ({ imageArn, Tags })),
              catchError((error) => (isNotFound(error) ? EMPTY : throwError(() => error)))
            )
          ),
          map(({ imageArn, Tags }) => {
            // An image of the account's own, not a sandbox, has no compute tag.
            if (Tags?.[COMPUTE_TAG] !== 'microvm') {
              throw new SandboxError(`Not a sandbox: ${sandboxId}`);
            }
            this.image.withArn(imageArn);
            return this;
          })
        )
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
    const controller = new AbortController();
    this.commands.add(controller);

    const exec$ = defer(() => this.vm()).pipe(
      switchMap(({ microvmId, endpoint, imageVersion, startedAt }) =>
        this.fetchHooks(microvmId, endpoint, EXEC_PATH, {
          method: 'POST',
          body: JSON.stringify({ apiVersion: 'rowdy.run/v1alpha1', kind: 'Exec', spec, status: undefined }),
          signal: controller.signal,
        }).pipe(
          map((response) => {
            if (!response.ok || !response.body) {
              throw new Error(`Command refused: ${response.status}`);
            }
            return response;
          }),
          switchMap((response) => {
            const execId = response.headers.get(EXEC_ID_HEADER) ?? '';
            // A stream is named after the VM's start, so one that crosses midnight keeps its day.
            const day = startedAt.toISOString().slice(0, 10).replace(/-/g, '/');
            const cmdId = CmdId.stringify({
              sandbox: this.sandboxId,
              day,
              version: `${imageVersion}`,
              vm: microvmId,
              exec: execId,
            });
            return execOf(() => cmdId, from(response.body!).pipe(framesOf()));
          })
        )
      ),
      finalize(() => {
        this.commands.delete(controller);
        controller.abort();
      })
    );
    // Followed until the command exits or the signal aborts, whether or not its frames are read.
    const following$ = connectable(exec$.pipe(takeUntil(fromEvent(signal, 'abort'))), {
      connector: () => new ReplaySubject<Exec>(1),
      resetOnDisconnect: false,
    });
    // Subscribed before connecting, so an abort rejects with its reason, not with the handle's end.
    const handle = firstValueFrom(
      race(
        iif(() => signal.aborted, of(signal), fromEvent(signal, 'abort')).pipe(
          switchMap(() => throwError(() => signal.reason))
        ),
        following$
      )
    );
    following$.connect();
    return handle;
  }

  // A command's output is the sandbox's, and can be anything.
  @Redact(() => '[output]')
  async output(cmdId: string, options?: ExecOutputOptions): Promise<ExecOutput> {
    return lastValueFrom(
      defer(() => {
        const { day, version, vm, exec } = CmdId.parse(cmdId, this.sandboxId);
        // Read from the VM, which keeps each command's lines in a file: with no role, it writes no log.
        if (this.record) {
          if (!/^[0-9a-f-]{36}$/.test(exec)) throw new SandboxError('Not a command in this sandbox.');
          const { cursor, stream, timeout, signal = new AbortController().signal } = options ?? {};
          const [offset = 0, start = 0] = cursor?.split('.').map(Number) ?? [];
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(start) || offset < 0) {
            throw new SandboxError('Not a cursor from this command.');
          }
          const path = `${EXEC_FILES.dir}/${exec}.jsonl`;
          let at = offset;
          // Each whole line, with where the next read starts as its `timestamp`.
          const read$ = defer(() => this.readFile(path, { offset: at }, signal)).pipe(
            concatMap((bytes) => {
              const end = bytes ? bytes.lastIndexOf('\n') + 1 : 0;
              const from = at;
              at += end;
              let next = from;
              return (bytes?.subarray(0, end).toString() ?? '')
                .split('\n')
                .filter(Boolean)
                .map((message) => ({ message, timestamp: (next += Buffer.byteLength(message) + 1) }));
            })
          );
          const event$ =
            timeout === undefined
              ? read$
              : read$.pipe(
                  repeat({ delay: EXEC_FILE_POLL.delay }),
                  takeUntil(timer(timeout)),
                  takeUntil(fromEvent(signal, 'abort'))
                );
          return execRead(event$, { cursor, stream }, start).pipe(
            catchError((error) => {
              if (error instanceof SandboxError && /stopped/.test(error.message)) {
                throw new SandboxError('This sandbox has stopped, and its command output went with it.');
              }
              throw error;
            })
          );
        }

        return from(this.microvms.send(new GetMicrovmImageCommand({ imageIdentifier: this.imageArn }))).pipe(
          switchMap(({ latestActiveImageVersion: imageVersion }) =>
            this.microvms.send(new GetMicrovmImageVersionCommand({ imageIdentifier: this.imageArn, imageVersion }))
          ),
          switchMap(({ logging }) => {
            const [, , , region, account] = this.imageArn.split(':');
            const logGroup = logging?.cloudWatch?.logGroup;
            return execOutput(
              `arn:aws:logs:${region}:${account}:log-group:${logGroup}`,
              { logStreamNamePrefix: `${day}[${version}]${vm}`, exec },
              options,
              this.environment.credentials
            );
          })
        );
      })
    );
  }

  @Redact({
    args: (path: string, _content: Uint8Array, mode: number | undefined, signal: AbortSignal) => [
      path,
      '[content]',
      mode,
      signal,
    ],
  })
  async writeFile(path: string, content: Uint8Array, mode: number | undefined, signal: AbortSignal): Promise<void> {
    const query = new URLSearchParams({ path, ...(mode === undefined ? {} : { mode: mode.toString(8) }) });
    return lastValueFrom(
      defer(() => this.vm()).pipe(
        switchMap(({ microvmId, endpoint }) =>
          this.fetchHooks(microvmId, endpoint, `${FILES_PATH}?${query}`, { method: 'PUT', body: content, signal })
        ),
        switchMap(async (response) => {
          if (response.status !== 204) throw new Error(`Writing ${path} failed: ${await response.text()}`);
        })
      )
    );
  }

  async readFile(path: string, { offset, length }: FileRange, signal: AbortSignal): Promise<Buffer | null> {
    const ranged = offset !== undefined || length !== undefined;
    const start = offset ?? 0;
    const end = length === undefined ? undefined : start + length;
    return lastValueFrom(
      defer(() => this.vm()).pipe(
        switchMap(({ microvmId, endpoint }) =>
          this.fetchHooks(microvmId, endpoint, `${FILES_PATH}?${new URLSearchParams({ path })}`, {
            signal,
            headers: ranged ? { range: `bytes=${start}-${end === undefined ? '' : end - 1}` } : undefined,
          })
        ),
        switchMap(async (response) => {
          if (response.status === 404) return null;
          // From past the end.
          if (response.status === 416) return Buffer.alloc(0);
          if (response.status !== 200 && response.status !== 206) {
            throw new Error(`Reading ${path} failed: ${await response.text()}`);
          }
          const body = Buffer.from(await response.arrayBuffer());
          // A runtime without ranges, or one that ignored this range, sends the whole file.
          return ranged && response.status === 200 ? body.subarray(start, end) : body;
        })
      )
    );
  }

  async mkDir(path: string, signal: AbortSignal): Promise<void> {
    return lastValueFrom(
      defer(() => this.vm()).pipe(
        switchMap(({ microvmId, endpoint }) =>
          this.fetchHooks(microvmId, endpoint, `${FILES_PATH}?${new URLSearchParams({ path })}`, {
            method: 'POST',
            signal,
          })
        ),
        switchMap(async (response) => {
          if (response.status !== 204) throw new Error(`Making ${path} failed: ${await response.text()}`);
        })
      )
    );
  }

  // A token for the port, the hooks port's runs any command as root.
  @Redact((url: Omit<SandboxUrl, 'proxy' | 'toJSON'>) => ({ ...url, headers: '[redacted]' }))
  async url(
    port: number = HOOKS_PORT,
    expiresIn: number,
    signal: AbortSignal
  ): Promise<Omit<SandboxUrl, 'proxy' | 'toJSON'>> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return lastValueFrom(throwError(() => new SandboxError(`Not a port this sandbox can serve: ${port}`)));
    }
    // AWS grants a token for whole minutes, 1 to 60: a number outside that is held to it, and one that isn't a number is 60.
    const minutes =
      typeof expiresIn === 'number' && !Number.isNaN(expiresIn) ? Math.min(Math.max(Math.ceil(expiresIn), 1), 60) : 60;
    return lastValueFrom(
      defer(() => this.vm()).pipe(
        switchMap(({ microvmId, endpoint }) =>
          defer(() =>
            this.microvms.send(
              new CreateMicrovmAuthTokenCommand({
                microvmIdentifier: microvmId,
                expirationInMinutes: minutes,
                allowedPorts: [{ port }],
              }),
              { abortSignal: signal }
            )
          ).pipe(
            map(({ authToken }) => ({
              url: `https://${endpoint}`,
              headers: { ...authToken, 'X-aws-proxy-port': `${port}` },
              expiresAt: new Date(Date.now() + minutes * 60_000),
            }))
          )
        )
      )
    );
  }

  // A secret's value never reaches a log.
  @Redact({
    args: (name: string, value: string | null) => [name, value === null ? '[deleted]' : `(${value.length} chars)`],
  })
  async putSecret(name: string, value: string | null, options?: SecretOptions): Promise<void> {
    // As an environment variable's name, which `__proto__` never is.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name === '__proto__') {
      throw new SandboxError(`A secret's name is letters, digits and _, and doesn't start with a digit: ${name}`);
    }
    return lastValueFrom(
      this.writePayload(
        this.sandboxId,
        (payload) => ({
          ...payload,
          // A null one is removed.
          secrets: Object.fromEntries(
            Object.entries({ ...payload.secrets, [name]: value }).filter(
              (entry): entry is [string, string] => entry[1] !== null
            )
          ),
        }),
        options
      ).pipe(map(() => undefined))
    );
  }

  async listSecrets(options?: SecretOptions): Promise<string[]> {
    return this.getPayload(options).then(({ secrets }) => Object.keys(secrets));
  }

  /** Its env and secrets: read once, then as last read or written here. */
  // How many of each, never their names or values.
  @Attributes({
    result: ({ env, secrets }: SandboxPayload) => ({
      'rowdy.payload.env.count': Object.keys(env).length,
      'rowdy.payload.secrets.count': Object.keys(secrets).length,
    }),
  })
  // Their names, never their values.
  @Redact(({ env, secrets }: SandboxPayload) => ({
    env: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, `(${value.length} chars)`])),
    secrets: Object.fromEntries(Object.entries(secrets).map(([name, secret]) => [name, `(${secret.length} chars)`])),
  }))
  private async getPayload(options?: SecretOptions): Promise<SandboxPayload> {
    return lastValueFrom(
      this.payload$.pipe(
        take(1),
        // Read once, then as last read or written here.
        switchMap((cached) =>
          cached
            ? of(cached)
            : this.readPayload(this.sandboxId, options).pipe(
                map(({ payload }) => payload),
                tap((payload) => this.payload$.next(payload))
              )
        ),
        // A copy: a caller's changes never reach what's kept.
        map(({ env, secrets }) => ({ env: { ...env }, secrets: { ...secrets } }))
      )
    );
  }

  /**
   * The sandbox `name`'s payload, `{name}/payload.json` beside what rowdy keeps for it, and its ETag; empty with none,
   * and with no sandbox bucket unless `create` makes one. One started from a prebuilt image has only its secrets there.
   */
  // A payload's values never reach a log.
  @Redact(() => '[payload]')
  private readPayload(
    name: string,
    options?: SecretOptions & { create?: boolean }
  ): Observable<{ Bucket?: string; ETag?: string; payload: SandboxPayload }> {
    const abortSignal = options?.signal;
    const Key = payloadKey(name);
    return ownedBucket(this.s3, this.log, BUCKET_PREFIX, BUCKET_OWNER, options?.create ?? false).pipe(
      switchMap((Bucket) =>
        defer(() => this.s3.send(new GetObjectCommand({ Bucket, Key }), { abortSignal })).pipe(
          switchMap(async ({ Body, ETag }) => {
            const { env = {}, secrets = {} } = JSON.parse(
              (await Body?.transformToString()) || '{}'
            ) as Partial<SandboxPayload>;
            return { Bucket, ETag, payload: { env, secrets } };
          }),
          catchError((error) =>
            error?.name === 'NoSuchKey'
              ? of({ Bucket, ETag: undefined, payload: { env: {}, secrets: {} } })
              : throwError(() => error)
          )
        )
      ),
      defaultIfEmpty({ Bucket: undefined, ETag: undefined, payload: { env: {}, secrets: {} } })
    );
  }

  /** Deletes the sandbox `name`'s payload, if it has one, then completes. */
  private deletePayload(name: string): Observable<never> {
    return ownedBucket(this.s3, this.log, BUCKET_PREFIX, BUCKET_OWNER, false).pipe(
      switchMap((Bucket) => this.s3.send(new DeleteObjectCommand({ Bucket, Key: payloadKey(name) }))),
      ignoreElements()
    );
  }

  /** Deletes the payload of the sandbox `name` when AWS has no image of it. One it can't delete is only logged. */
  private deletePayloadWithoutImage(name: string): Observable<never> {
    return defer(() => this.microvms.send(new GetMicrovmImageCommand({ imageIdentifier: this.imageArn }))).pipe(
      ignoreElements(),
      catchError((error) => (isNotFound(error) ? this.deletePayload(name) : throwError(() => error))),
      catchError((error) => {
        this.log.warn('Sandbox Cleanup Failed', { error });
        return EMPTY;
      })
    );
  }

  /**
   * Writes `change` of the sandbox `name`'s payload, only over the version it read, or where there was none, reading
   * again when another write came first. Its meta tags what's written. Rejects one past what a run hook takes.
   */
  // A payload's values never reach a log.
  @Redact({ args: (name: string) => [name, '[change]'], result: () => '[payload]' })
  // How many of each it wrote, never their names or values.
  @Attributes({
    result: ({ env, secrets }: SandboxPayload) => ({
      'rowdy.payload.env.count': Object.keys(env).length,
      'rowdy.payload.secrets.count': Object.keys(secrets).length,
    }),
  })
  private writePayload(
    name: string,
    change: (payload: SandboxPayload) => SandboxPayload,
    options?: SecretOptions
  ): Observable<SandboxPayload> {
    const abortSignal = options?.signal;
    const Key = payloadKey(name);
    return this.readPayload(name, { ...options, create: true }).pipe(
      switchMap(({ Bucket, ETag, payload }) => {
        const changed = change(payload);
        // Refused past what RunMicrovm takes, so a VM always starts with it.
        toRunHookPayload(changed);
        return from(
          this.s3.send(
            new PutObjectCommand({
              Bucket,
              Key,
              Body: JSON.stringify(changed),
              ContentType: 'application/json',
              // Its meta as tags, under the prefix a sandbox image's meta has.
              ...(options?.meta &&
                Object.keys(options.meta).length && {
                  Tagging: new URLSearchParams(
                    Object.fromEntries(Object.entries(options.meta).map(([key, tag]) => [`${META_TAG}${key}`, tag]))
                  ).toString(),
                }),
              // Only over the version it read, or where there was none: another write in between is read again.
              ...(ETag ? { IfMatch: ETag } : { IfNoneMatch: '*' }),
            }),
            { abortSignal }
          )
        ).pipe(map(() => changed));
      }),
      retry({
        count: 10,
        delay: (error, count) =>
          error?.$metadata?.httpStatusCode === 412 || error?.$metadata?.httpStatusCode === 409
            ? timer(count * 100)
            : throwError(() => error),
      }),
      // What it wrote is what it has now.
      tap((payload) => this.payload$.next(payload))
    );
  }

  async stop(): Promise<this> {
    if (this.record) {
      const { microvmId } = this.record;
      return lastValueFrom(
        defer(() => {
          this.commands.forEach((controller) => controller.abort(new Error('Sandbox stopped')));
          return this.terminate(microvmId);
        }).pipe(map(() => this))
      );
    }
    return lastValueFrom(
      defer(() => this.microvms.send(new ListMicrovmsCommand({ imageIdentifier: this.imageArn }))).pipe(
        switchMap(({ items = [] }) => {
          const live = items.flatMap(({ microvmId, state }) =>
            microvmId && state && !DEAD.includes(state) ? microvmId : []
          );
          // A VM's end doesn't reach an open response until the connection times out, a minute later.
          this.commands.forEach((controller) => controller.abort(new Error('Sandbox stopped')));
          return live.length ? forkJoin(live.map((microvmIdentifier) => this.terminate(microvmIdentifier))) : of([]);
        }),
        map(() => this)
      )
    );
  }

  async suspend(): Promise<this> {
    return lastValueFrom(
      defer(() =>
        this.record
          ? of([this.record.microvmId])
          : from(this.microvms.send(new ListMicrovmsCommand({ imageIdentifier: this.imageArn }))).pipe(
              map(({ items = [] }) =>
                items.flatMap(({ microvmId, state }) => (microvmId && state && !DEAD.includes(state) ? microvmId : []))
              )
            )
      ).pipe(
        switchMap((live) => {
          // A suspended VM's open response doesn't end until the connection times out, a minute later.
          this.commands.forEach((controller) => controller.abort(new Error('Sandbox suspended')));
          return live.length
            ? forkJoin(
                live.map((microvmIdentifier) =>
                  from(this.microvms.send(new SuspendMicrovmCommand({ microvmIdentifier }))).pipe(
                    // One suspended or ended already is what suspend wanted.
                    catchError((error) =>
                      isNotFound(error) || error?.name === 'ConflictException' ? of(undefined) : throwError(() => error)
                    ),
                    switchMap(() =>
                      defer(() => this.microvms.send(new GetMicrovmCommand({ microvmIdentifier }))).pipe(
                        map(({ state }) => state),
                        catchError((error) => (isNotFound(error) ? of(undefined) : throwError(() => error))),
                        repeat({ delay: this.environment.pollInterval ?? POLL.delay }),
                        first((state) => state === undefined || state === 'SUSPENDED' || DEAD.includes(state))
                      )
                    )
                  )
                )
              )
            : of([]);
        }),
        map(() => this)
      )
    );
  }

  async resume(): Promise<this> {
    return lastValueFrom(
      defer(() =>
        this.record
          ? of([this.record.microvmId])
          : from(this.microvms.send(new ListMicrovmsCommand({ imageIdentifier: this.imageArn }))).pipe(
              map(({ items = [] }) =>
                items.flatMap(({ microvmId, state }) => (microvmId && state && !DEAD.includes(state) ? microvmId : []))
              )
            )
      ).pipe(
        switchMap((live) =>
          live.length
            ? forkJoin(
                live.map((microvmIdentifier) =>
                  from(this.microvms.send(new ResumeMicrovmCommand({ microvmIdentifier }))).pipe(
                    // One running already is what resume wanted, and one that ended is for `vm()` to say.
                    catchError((error) =>
                      isNotFound(error) || error?.name === 'ConflictException' ? of(undefined) : throwError(() => error)
                    ),
                    switchMap(() =>
                      defer(() => this.microvms.send(new GetMicrovmCommand({ microvmIdentifier }))).pipe(
                        map(({ state }) => state),
                        catchError((error) => (isNotFound(error) ? of(undefined) : throwError(() => error))),
                        repeat({ delay: this.environment.pollInterval ?? POLL.delay }),
                        first((state) => state === undefined || state === 'RUNNING' || DEAD.includes(state))
                      )
                    )
                  )
                )
              )
            : of([])
        ),
        // A prebuilt sandbox's VM that ended says so, and an image's sandbox without one starts one.
        switchMap(() => this.vm()),
        map(() => this)
      )
    );
  }

  async metadata(): Promise<SandboxMetadata<'aws.microvm'>> {
    // Its image was built before it started.
    if (this.record) {
      const { microvmId: microvmIdentifier } = this.record;
      return lastValueFrom(
        defer(() => this.microvms.send(new GetMicrovmCommand({ microvmIdentifier }))).pipe(
          catchError((error) =>
            isNotFound(error) ? of({ state: undefined, startedAt: undefined }) : throwError(() => error)
          ),
          map(({ state, startedAt }): SandboxMetadata<'aws.microvm'> => {
            const live = !!state && !DEAD.includes(state) && !!startedAt;
            return {
              name: this.sandboxId,
              runtime: 'aws.microvm',
              meta: this.record!.meta,
              memory: this.record!.memory,
              timeout: this.record!.timeout,
              status: !live ? 'stopped' : ASLEEP.includes(state!) ? 'suspended' : 'running',
              startedAt: live ? startedAt : undefined,
              expiresAt: live ? new Date(startedAt!.getTime() + LIFETIME * 1000) : undefined,
            };
          })
        )
      ).then((metadata) => (this.snapshot = metadata));
    }
    const imageIdentifier = this.imageArn;
    return lastValueFrom(
      forkJoin({
        image: defer(() => this.microvms.send(new GetMicrovmImageCommand({ imageIdentifier }))),
        live: defer(() => this.microvms.send(new ListMicrovmsCommand({ imageIdentifier }))).pipe(
          map(({ items = [] }) => items.find(({ state, startedAt }) => state && !DEAD.includes(state) && startedAt))
        ),
      }).pipe(
        switchMap(
          ({ image: { state, latestActiveImageVersion, latestFailedImageVersion: imageVersion, tags }, live }) => {
            const vm = {
              name: this.sandboxId,
              runtime: 'aws.microvm' as const,
              meta: Object.fromEntries(
                Object.entries(tags ?? {})
                  .filter(([key]) => key.startsWith(META_TAG))
                  .map(([key, value]) => [key.slice(META_TAG.length), value])
              ),
              memory: tags?.[MEMORY_TAG] ? Number(tags[MEMORY_TAG]) : undefined,
              timeout: tags?.[TIMEOUT_TAG] ? Number(tags[TIMEOUT_TAG]) * 1000 : undefined,
              startedAt: live?.startedAt,
              expiresAt: live?.startedAt ? new Date(live.startedAt.getTime() + LIFETIME * 1000) : undefined,
            };
            if ((state === 'CREATE_FAILED' || state === 'UPDATE_FAILED') && imageVersion) {
              return from(
                this.microvms.send(new GetMicrovmImageVersionCommand({ imageIdentifier, imageVersion }))
              ).pipe(
                map(
                  ({ stateReason }): SandboxMetadata<'aws.microvm'> => ({
                    status: 'failed',
                    reason: stateReason,
                    ...vm,
                  })
                )
              );
            }
            return of<SandboxMetadata<'aws.microvm'>>({
              status:
                !latestActiveImageVersion || state?.endsWith('ING')
                  ? 'pending'
                  : !live
                    ? 'stopped'
                    : ASLEEP.includes(live.state!)
                      ? 'suspended'
                      : 'running',
              ...vm,
            });
          }
        )
      )
    ).then((metadata) => (this.snapshot = metadata));
  }

  async delete(): Promise<this> {
    if (this.record) {
      const { bucket: Bucket, microvmId } = this.record;
      // The prebuilt image is never its to delete: only its VM, its secrets and its record are its own. The record last,
      // so a delete that fails before it can be repeated.
      return lastValueFrom(
        defer(() => this.stop()).pipe(
          concatMap(() => [payloadKey(microvmId), `${RECORDS}${microvmId}.json`]),
          concatMap((Key) => this.s3.send(new DeleteObjectCommand({ Bucket, Key }))),
          last(),
          map(() => {
            this.snapshot = {
              ...this.snapshot,
              status: 'deleted',
              reason: undefined,
              startedAt: undefined,
              expiresAt: undefined,
            };
            return this;
          })
        )
      );
    }
    return lastValueFrom(
      defer(() => this.stop()).pipe(
        switchMap(() => concat(this.deletePayload(this.sandboxId), this.image.delete())),
        last(),
        map(() => {
          this.snapshot = {
            ...this.snapshot,
            status: 'deleted',
            reason: undefined,
            startedAt: undefined,
            expiresAt: undefined,
          };
          return this;
        })
      )
    );
  }

  /** Completes once the VM is gone, so a next command can't land on one that's ending. */
  private terminate(microvmIdentifier: string): Observable<string | undefined> {
    return from(this.microvms.send(new TerminateMicrovmCommand({ microvmIdentifier }))).pipe(
      catchError((error) => {
        // One that ended since the listing is what stop wanted.
        if (isNotFound(error) || error?.name === 'ConflictException') return of(undefined);
        throw error;
      }),
      switchMap(() =>
        defer(() => this.microvms.send(new GetMicrovmCommand({ microvmIdentifier }))).pipe(
          map(({ state }) => state),
          catchError((error) => {
            if (isNotFound(error)) return of(undefined);
            throw error;
          }),
          repeat({ delay: this.environment.pollInterval ?? TERMINATE_POLL.delay }),
          first((state) => state === undefined || DEAD.includes(state))
        )
      )
    );
  }

  /**
   * Starts a VM from an image ARN. It suspends after `idle` seconds without traffic, and stays resumable for its lifetime.
   * Its `payload` is its run hook's request body.
   */
  // A payload's values never reach a log.
  @Redact({ args: (spec: { payload?: SandboxPayload }) => [{ ...spec, payload: spec.payload && '[payload]' }] })
  // How many of each its VM is given, never their names or values.
  @Attributes({
    args: ({ payload }: { payload?: SandboxPayload }) => ({
      'rowdy.payload.env.count': Object.keys(payload?.env ?? {}).length,
      'rowdy.payload.secrets.count': Object.keys(payload?.secrets ?? {}).length,
    }),
  })
  private runVM({
    imageIdentifier,
    imageVersion,
    executionRoleArn,
    idle,
    payload,
  }: {
    imageIdentifier: string;
    imageVersion?: string;
    executionRoleArn?: string;
    idle: number;
    payload?: SandboxPayload;
  }): Observable<RunMicrovmCommandOutput> {
    const region = imageIdentifier.split(':')[3];
    const connector = (id: string): string =>
      `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:${id}`;
    return defer(() =>
      this.microvms.send(
        new RunMicrovmCommand({
          imageIdentifier,
          imageVersion,
          executionRoleArn,
          ingressNetworkConnectors: [connector('HTTP_INGRESS')],
          egressNetworkConnectors: [connector('INTERNET_EGRESS')],
          maximumDurationInSeconds: LIFETIME,
          // Base64 of its JSON: a string with nothing in it to escape, in an envelope, a variable or a shell.
          ...(payload && { runHookPayload: toRunHookPayload(payload) }),
          // A quiet command doesn't count as traffic, so it's suspended with the VM.
          idlePolicy: {
            maxIdleDurationSeconds: Math.min(idle, LIFETIME),
            suspendedDurationSeconds: LIFETIME,
            autoResumeEnabled: true,
          },
        })
      )
    );
  }

  /** This image's VM, started if it has none, and where its command output lands. */
  private vm(): Observable<Vm> {
    // A sandbox started from a prebuilt image is its one VM, and ends with it.
    if (this.record) {
      const { microvmId: microvmIdentifier } = this.record;
      return defer(() => this.microvms.send(new GetMicrovmCommand({ microvmIdentifier }))).pipe(
        repeat({ delay: this.environment.pollInterval ?? POLL.delay }),
        first(({ state }) => state !== 'PENDING'),
        map(({ microvmId, state, endpoint, imageVersion, startedAt }) => {
          if (state === undefined || DEAD.includes(state)) {
            throw new SandboxError('This sandbox has stopped: create another to run a command.');
          }
          return { microvmId: microvmId!, endpoint: endpoint!, imageVersion: imageVersion!, startedAt: startedAt! };
        })
      );
    }
    const imageIdentifier = this.imageArn;

    const start$ = defer(() => this.microvms.send(new GetMicrovmImageCommand({ imageIdentifier }))).pipe(
      map((image) => {
        if (image.latestActiveImageVersion) return image;
        throw new SandboxError(
          image.state?.endsWith('FAILED')
            ? 'This sandbox failed to build: create it again to retry.'
            : "This sandbox is still building, so it can't run a command yet. Try again in a minute."
        );
      }),
      switchMap(({ latestActiveImageVersion: imageVersion, tags }) =>
        from(this.microvms.send(new ListMicrovmsCommand({ imageIdentifier }))).pipe(
          switchMap(({ items = [] }) => {
            const live = items.find(({ state }) => state && !DEAD.includes(state));
            if (live?.microvmId) return of(live.microvmId);

            return forkJoin({
              version: from(this.microvms.send(new GetMicrovmImageVersionCommand({ imageIdentifier, imageVersion }))),
              // Read fresh, never cached: another handle's putSecret is in it too.
              payload: this.readPayload(this.sandboxId).pipe(
                map(({ payload }) => payload),
                tap((payload) => this.payload$.next(payload))
              ),
            }).pipe(
              switchMap(({ version: { buildRoleArn: executionRoleArn }, payload }) =>
                this.runVM({
                  imageIdentifier,
                  imageVersion,
                  executionRoleArn,
                  idle: Number(tags?.[TIMEOUT_TAG]) || 900,
                  payload,
                })
              ),
              map(({ microvmId }) => microvmId!)
            );
          })
        )
      ),
      switchMap((microvmIdentifier) =>
        defer(() => this.microvms.send(new GetMicrovmCommand({ microvmIdentifier }))).pipe(
          repeat({ delay: this.environment.pollInterval ?? POLL.delay }),
          first(({ state }) => state !== 'PENDING')
        )
      ),
      map(({ microvmId, state, stateReason, endpoint, imageVersion, startedAt }) => {
        if (state === undefined || DEAD.includes(state)) {
          throw new Error(`Sandbox ${imageIdentifier} stopped: ${stateReason ?? state}`);
        }
        return { microvmId: microvmId!, endpoint: endpoint!, imageVersion: imageVersion!, startedAt: startedAt! };
      }),
      finalize(() => STARTING.delete(imageIdentifier)),
      shareReplay({ bufferSize: 1, refCount: false })
    );

    // Two first commands at once would each start a VM, so a second waits on the first's, whichever handle it's on.
    return defer(() => {
      const started$ = STARTING.get(imageIdentifier) ?? start$;
      STARTING.set(imageIdentifier, started$);
      return started$;
    });
  }

  /** A request to rowdy's hooks server in the VM, with an auth token for it. */
  // Its init carries a command's body, env included.
  @Redact({
    args: (microvmIdentifier: string, endpoint: string, path: string) => [microvmIdentifier, endpoint, path, '[init]'],
  })
  private fetchHooks(
    microvmIdentifier: string,
    endpoint: string,
    path: string,
    init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string>; signal: AbortSignal }
  ): Observable<globalThis.Response> {
    const token$ =
      this.hooksTokens.get(microvmIdentifier) ??
      defer(() =>
        this.microvms.send(
          new CreateMicrovmAuthTokenCommand({
            microvmIdentifier,
            expirationInMinutes: 60,
            allowedPorts: [{ port: HOOKS_PORT }],
          })
        )
      ).pipe(
        map(({ authToken }) => authToken ?? {}),
        share({
          connector: () => new ReplaySubject(1),
          // A failed ask isn't kept, so the next request asks again.
          resetOnError: true,
          // Half its hour. Unref'd where it can be, so a waiting reset never keeps Node alive; a Worker's has no unref.
          resetOnComplete: () =>
            new Promise((resolve) => (setTimeout(resolve, 30 * 60_000) as { unref?: () => unknown }).unref?.()),
          resetOnRefCountZero: false,
        })
      );
    this.hooksTokens.set(microvmIdentifier, token$);
    return token$.pipe(
      switchMap((authToken) =>
        fetch(`https://${endpoint}${path}`, {
          ...init,
          headers: { ...init.headers, ...authToken, 'X-aws-proxy-port': `${HOOKS_PORT}` },
        })
      ),
      // AWS refused the token, so the next request asks for a new one.
      tap(({ status }) => {
        if (status === 403 && this.hooksTokens.get(microvmIdentifier) === token$)
          this.hooksTokens.delete(microvmIdentifier);
      })
    );
  }
}
