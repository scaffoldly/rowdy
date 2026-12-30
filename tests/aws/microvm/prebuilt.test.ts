import { AxiosError, type AxiosResponse } from 'axios';
import { firstValueFrom, lastValueFrom, of, throwError } from 'rxjs';
import { Logger } from '../../../src';
import { SandboxEnvironment } from '../../../src/sandbox/internal/environment';
import {
  EXEC_FILE_POLL,
  MicrovmCompute,
  MicrovmRuntime,
  POLL,
  PrebuiltRecord,
  TERMINATE_POLL,
} from '../../../src/aws/microvm/compute';
import { ComputeSpec, SandboxError } from '../../../src/sandbox/internal/compute';
import type { TPulledImage } from '../../../src/api/types';
import * as exec from '../../../src/aws/exec';

type Sent = { name: string; input: Record<string, unknown> };
type Handler = (input: Record<string, unknown>) => unknown;
type Client = {
  send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => Promise<unknown>;
};

const ACCOUNT = '123456789012';
const IMAGE_URI = `${ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/tunneld-it/ubuntu@sha256:ecr`;
const BASE_ARN = 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1';
const MICROVM_ID = 'microvm-11111111-2222-3333-4444-555555555555';
const STARTED = new Date('2026-11-13T06:00:00.000Z');
const PULLED: TPulledImage = {
  Image: 'ghcr.io/tunneld-it/ubuntu:latest',
  ImageUri: IMAGE_URI,
  Source: {
    registry: 'ghcr.io',
    namespace: 'tunneld-it',
    name: 'ubuntu',
    tag: 'latest',
    digest: `sha256:${'0'.repeat(64)}`,
  },
  Layers: [{ from: 'ghcr.io/scaffoldly/rowdy:beta', digest: `sha256:${'a'.repeat(64)}` }],
};
const SPEC: ComputeSpec = {
  image: 'ghcr.io/tunneld-it/ubuntu:latest',
  name: 'box-abcde',
  timeout: 300_000,
  memory: 1024,
  env: {},
  meta: { sub: 'github:1' },
  layersFrom: [],
  wait: true,
};

const missing = (name: string): Error => Object.assign(new Error('missing'), { name });

describe('aws microvm compute from a prebuilt image', () => {
  const timing = { poll: { ...POLL }, terminate: { ...TERMINATE_POLL } };
  beforeAll(() => Object.assign(POLL, { delay: 1 }) && Object.assign(TERMINATE_POLL, { delay: 1 }));
  afterAll(() => Object.assign(POLL, timing.poll) && Object.assign(TERMINATE_POLL, timing.terminate));
  afterEach(() => jest.restoreAllMocks());

  // The name, description and tags a prebuilt image of SPEC has, as --build would give them, with `entrypoint` as its
  // process's ROWDY_ENTRYPOINT gives it.
  const prebuilt = async (
    entrypoint?: string[]
  ): Promise<{ name: string; description: string; tags: Record<string, string> }> => {
    const { compute } = setup();
    return lastValueFrom(
      compute['image'].withImage(SPEC.image, SPEC.layersFrom, entrypoint).withMemory(SPEC.memory).prebuilt(false)
    );
  };

  const setup = (
    handlers: Record<string, Handler> = {}
  ): { compute: MicrovmCompute; sent: Sent[]; logged: string[] } => {
    const logged: string[] = [];
    const environment = new SandboxEnvironment({
      loggerProvider: { getLogger: () => new Logger('test', { write: (line) => logged.push(line) }, 'info') },
      logLevel: 'info',
    });
    const compute = new MicrovmCompute(new MicrovmRuntime(), environment);
    const sent: Sent[] = [];
    const vms: Record<string, string> = {};
    const defaults: Record<string, Handler> = {
      ListManagedMicrovmImagesCommand: () => ({ items: [{ imageArn: BASE_ARN, createdAt: new Date(1) }] }),
      ListManagedMicrovmImageVersionsCommand: () => ({
        items: [
          {
            imageVersion: '3',
            createdAt: new Date(1),
            status: 'AVAILABLE',
            supportedCpuConfigurations: [{ architecture: 'X86_64' }],
          },
        ],
      }),
      GetCallerIdentityCommand: () => ({ Account: ACCOUNT }),
      GetMicrovmImageCommand: () => Promise.reject(missing('ResourceNotFoundException')),
      GetMicrovmImageVersionCommand: () => ({
        state: 'SUCCESSFUL',
        codeArtifact: { uri: 's3://rowdy-sandboxes-abc/prebuilt/zip.zip' },
      }),
      ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-abc' }] }),
      GetBucketTaggingCommand: () => ({ TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] }),
      CreateLogGroupCommand: () => ({}),
      CreateRoleCommand: ({ RoleName }) => ({
        Role: { Arn: `arn:aws:iam::${ACCOUNT}:role/rowdy/sandbox/${RoleName}` },
      }),
      PutRolePolicyCommand: () => ({}),
      RunMicrovmCommand: () => ({ microvmId: MICROVM_ID }),
      GetMicrovmCommand: ({ microvmIdentifier }) => ({
        microvmId: microvmIdentifier,
        state: vms[`${microvmIdentifier}`] ?? 'RUNNING',
        endpoint: 'vm.example',
        imageVersion: '1',
        startedAt: STARTED,
      }),
      TerminateMicrovmCommand: ({ microvmIdentifier }) => {
        vms[`${microvmIdentifier}`] = 'TERMINATED';
        return {};
      },
      PutObjectCommand: () => ({}),
      // No payload yet.
      GetObjectCommand: () => Promise.reject(missing('NoSuchKey')),
      DeleteRolePolicyCommand: () => ({}),
      DeleteRoleCommand: () => ({}),
      DeleteLogGroupCommand: () => ({}),
      DeleteObjectCommand: () => ({}),
      GetResourcesCommand: ({ ResourceARNList }) => ({
        ResourceTagMappingList: ((ResourceARNList as string[] | undefined) ?? []).map((ResourceARN) => ({
          ResourceARN,
          Tags: [{ Key: 'run.rowdy.aws', Value: 'microvm' }],
        })),
      }),
    };
    const send: Client['send'] = async (command) => {
      const { name } = command.constructor;
      sent.push({ name, input: command.input });
      const handler = handlers[name] ?? defaults[name];
      if (!handler) throw new Error(`unexpected ${name}`);
      return handler(command.input);
    };
    const clients = compute as unknown as Record<'s3' | 'sts' | 'microvms' | 'tagging', Client> & {
      image: Record<'iam' | 'logs' | 'microvms' | 's3' | 'sts' | 'tagging', Client>;
    };
    [
      clients.s3,
      clients.sts,
      clients.microvms,
      clients.tagging,
      clients.image.iam,
      clients.image.logs,
      clients.image.microvms,
      clients.image.s3,
      clients.image.sts,
      clients.image.tagging,
    ].forEach((client) => (client.send = send));
    jest.spyOn(compute['microvms'].config, 'region').mockResolvedValue('us-east-1');
    jest.spyOn(compute['s3'].config, 'region').mockResolvedValue('us-east-1');
    jest.spyOn(compute['image']['s3'].config, 'region').mockResolvedValue('us-east-1');
    jest.spyOn(environment.images, 'pullImage').mockReturnValue(of(PULLED));
    return { compute, sent, logged };
  };

  const input = (sent: Sent[], name: string): Record<string, unknown> => sent.find((s) => s.name === name)!.input;
  const names = (sent: Sent[]): string[] => sent.map(({ name }) => name);
  const runHookPayload = (sent: Sent[]): { env: object; secrets: object } =>
    JSON.parse(Buffer.from(`${input(sent, 'RunMicrovmCommand').runHookPayload}`, 'base64').toString());
  const payloadKeys = (sent: Sent[], command: string): string[] =>
    sent
      .filter(({ name, input }) => name === command && `${input.Key}`.endsWith('/payload.json'))
      .map(({ input }) => `${input.Key}`);

  // Answers for the prebuilt image of SPEC, found by its tags, with `versions` built: by default, version 1 of SPEC.
  const built = async (
    versions?: { imageVersion: string; state: string; description: string }[],
    entrypoint?: string[]
  ): Promise<Record<string, Handler>> => {
    const { name, description } = await prebuilt(entrypoint);
    const imageArn = `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:${name}`;
    return {
      // By its tags, the prebuilt image; by ARN, an image a sandbox built for itself, tagged as one.
      GetResourcesCommand: ({ TagFilters, ResourceARNList }) => ({
        ResourceTagMappingList: TagFilters
          ? [{ ResourceARN: imageArn }]
          : ((ResourceARNList as string[] | undefined) ?? []).map((ResourceARN) => ({
              ResourceARN,
              Tags: [{ Key: 'run.rowdy.aws', Value: 'microvm' }],
            })),
      }),
      ListMicrovmImageVersionsCommand: ({ imageIdentifier }) => ({
        items:
          imageIdentifier === imageArn ? (versions ?? [{ imageVersion: '1', state: 'SUCCESSFUL', description }]) : [],
      }),
    };
  };

  describe('create', () => {
    it('looks for one without copying anything', async () => {
      const { compute } = setup(await built());

      await compute.create(SPEC, new AbortController().signal);

      expect(compute['environment'].images.pullImage).toHaveBeenCalledWith(
        SPEC.image,
        expect.objectContaining({ upload: false })
      );
      expect(compute['environment'].images.pullImage).toHaveBeenCalledTimes(1);
    });

    it('starts the sandbox as a VM of the prebuilt image, named for it, building nothing', async () => {
      const { compute, sent, logged } = setup(await built());

      await compute.create(SPEC, new AbortController().signal);

      expect(compute.sandboxId).toBe(MICROVM_ID);
      expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
      expect(names(sent)).not.toContain('UpdateMicrovmImageCommand');
      expect(input(sent, 'RunMicrovmCommand')).toMatchObject({
        imageVersion: '1',
        maximumDurationInSeconds: 28_800,
        idlePolicy: { maxIdleDurationSeconds: 300, suspendedDurationSeconds: 28_800, autoResumeEnabled: true },
      });
      expect(logged).toContainEqual(expect.stringContaining('Starting From A Prebuilt Image'));
    });

    it('runs its VM with no role, so code in it has no credentials, and makes no role or log group', async () => {
      const { compute, sent } = setup(await built());

      await compute.create(SPEC, new AbortController().signal);

      const run = input(sent, 'RunMicrovmCommand');
      expect(run?.executionRoleArn).toBeUndefined();
      expect(run).not.toHaveProperty('logging');
      expect(names(sent)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^(CreateRole|PutRolePolicy|CreateLogGroup)Command$/)])
      );
    });

    it('finds one built on another rowdy', async () => {
      const handlers = await built();
      const { compute, sent } = setup(handlers);
      Object.assign(compute['environment'], { version: '9.9.9' });

      await compute.create(SPEC, new AbortController().signal);

      expect(compute.sandboxId).toBe(MICROVM_ID);
      expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
    });

    it('builds its own once a layer is pushed since', async () => {
      let made = false;
      const { compute, sent } = setup({
        ...(await built()),
        HeadObjectCommand: () => Promise.reject(missing('NotFound')),
        UpdateAssumeRolePolicyCommand: () => ({}),
        GetRoleCommand: () => ({ Role: { Arn: `arn:aws:iam::${ACCOUNT}:role/box` } }),
        CreateMicrovmImageCommand: () => ((made = true), { imageVersion: '1.0' }),
        GetMicrovmImageCommand: () =>
          made
            ? { state: 'CREATED', latestActiveImageVersion: '1.0' }
            : Promise.reject(missing('ResourceNotFoundException')),
        ListMicrovmsCommand: () => ({ items: [] }),
        RunMicrovmCommand: () => ({ microvmId: MICROVM_ID }),
        GetMicrovmCommand: () => ({
          microvmId: MICROVM_ID,
          state: 'RUNNING',
          endpoint: 'vm.example',
          imageVersion: '1.0',
        }),
      });
      jest.spyOn(compute['environment'].images, 'pullImage').mockReturnValue(
        of({
          ...PULLED,
          ImageUri: IMAGE_URI.replace('sha256:ecr', 'sha256:recopied'),
          Layers: [{ from: 'ghcr.io/scaffoldly/rowdy:beta', digest: `sha256:${'f'.repeat(64)}` }],
        })
      );

      await compute.create(SPEC, new AbortController().signal);

      expect(names(sent)).toContain('CreateMicrovmImageCommand');
      expect(input(sent, 'RunMicrovmCommand').imageIdentifier).toBe(
        `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:box-abcde`
      );
    });

    it('hands its env to its VM alone, storing it nowhere', async () => {
      const { compute, sent } = setup(await built());

      await compute.create({ ...SPEC, env: { TOKEN: 'hunter2' } }, new AbortController().signal);

      expect(runHookPayload(sent)).toEqual({ env: { TOKEN: 'hunter2' }, secrets: {} });
      expect(payloadKeys(sent, 'PutObjectCommand')).toEqual([]);
      expect(sent.filter(({ name, input }) => name === 'PutObjectCommand' && /hunter2/.test(`${input.Body}`))).toEqual(
        []
      );
    });

    it('is never given the secrets of another sandbox created with the same options', async () => {
      const { compute, sent } = setup({
        ...(await built()),
        GetObjectCommand: () => ({
          Body: { transformToString: async () => JSON.stringify({ env: {}, secrets: { TOKEN: 'another' } }) },
          ETag: '"e1"',
        }),
      });

      await compute.create(SPEC, new AbortController().signal);

      expect(runHookPayload(sent).secrets).toEqual({});
    });

    it('refuses an env past what a run hook takes, starting nothing', async () => {
      const { compute, sent } = setup(await built());

      await expect(
        compute.create({ ...SPEC, env: { BIG: 'x'.repeat(12_288) } }, new AbortController().signal)
      ).rejects.toThrow(/at most 16384 bytes as base64 JSON/);
      expect(names(sent)).not.toContain('RunMicrovmCommand');
    });

    it("keeps its secrets by its VM, never by its options or its prebuilt image's name", async () => {
      const { compute, sent } = setup(await built());
      await compute.create(SPEC, new AbortController().signal);

      await compute.putSecret('TOKEN', 'abc');

      expect(payloadKeys(sent, 'PutObjectCommand')).toEqual([`${MICROVM_ID}/payload.json`]);
    });

    it('keeps its record by its VM', async () => {
      const { compute, sent } = setup(await built());

      await compute.create(SPEC, new AbortController().signal);

      const { Bucket, Key, Body } = sent.find(
        ({ name, input }) => name === 'PutObjectCommand' && `${input.Key}`.startsWith('sandboxes/')
      )!.input as { Bucket: string; Key: string; Body: string };
      expect(Bucket).toBe('rowdy-sandboxes-abc');
      expect(Key).toBe(`sandboxes/${MICROVM_ID}.json`);
      expect(JSON.parse(Body)).toMatchObject({
        microvmId: MICROVM_ID,
        name: 'box-abcde',
        meta: { sub: 'github:1' },
        timeout: 300_000,
        memory: 1024,
        startedAt: STARTED.toISOString(),
      });
    });

    it('looks among the images of its repository, architecture, memory and capabilities', async () => {
      const { tags } = await prebuilt();
      const { compute, sent } = setup(await built());

      await compute.create(SPEC, new AbortController().signal);

      expect(input(sent, 'GetResourcesCommand')).toEqual({
        TagFilters: [
          'registry',
          'namespace',
          'name',
          'architecture',
          'minimumMemoryInMiB',
          'additionalOsCapabilities',
        ].map((Key) => ({ Key, Values: [tags[Key]] })),
      });
    });

    it('runs the version built from its spec, not the newest', async () => {
      const { description } = await prebuilt();
      const { compute, sent } = setup(
        await built([
          { imageVersion: '3', state: 'SUCCESSFUL', description: 'sha256:other spec:other' },
          { imageVersion: '2', state: 'FAILED', description },
          { imageVersion: '1', state: 'SUCCESSFUL', description },
        ])
      );

      await compute.create(SPEC, new AbortController().signal);

      expect(input(sent, 'RunMicrovmCommand')).toMatchObject({ imageVersion: '1' });
    });

    it('builds its own image when no version of the prebuilt one was built from its spec', async () => {
      let made = false;
      const { compute, sent } = setup({
        ...(await built([{ imageVersion: '1', state: 'SUCCESSFUL', description: 'sha256:other spec:other' }])),
        HeadObjectCommand: () => Promise.reject(missing('NotFound')),
        UpdateAssumeRolePolicyCommand: () => ({}),
        GetRoleCommand: () => ({ Role: { Arn: `arn:aws:iam::${ACCOUNT}:role/box` } }),
        CreateMicrovmImageCommand: () => ((made = true), { imageVersion: '1.0' }),
        GetMicrovmImageCommand: () =>
          made
            ? { state: 'CREATED', latestActiveImageVersion: '1.0' }
            : Promise.reject(missing('ResourceNotFoundException')),
        ListMicrovmsCommand: () => ({ items: [] }),
        RunMicrovmCommand: () => ({ microvmId: MICROVM_ID }),
        GetMicrovmCommand: () => ({
          microvmId: MICROVM_ID,
          state: 'RUNNING',
          endpoint: 'vm.example',
          imageVersion: '1.0',
        }),
      });

      await compute.create(SPEC, new AbortController().signal);

      expect(names(sent)).toContain('CreateMicrovmImageCommand');
      expect(input(sent, 'RunMicrovmCommand').imageIdentifier).toBe(
        `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:box-abcde`
      );
    });

    it("fails when its image isn't in its registry, pulling it once and making nothing", async () => {
      const { compute, sent } = setup(await built());
      const notFound = new AxiosError('not found', 'ERR_BAD_REQUEST', undefined, null, {
        status: 404,
      } as AxiosResponse);
      const pullImage = jest
        .spyOn(compute['environment'].images, 'pullImage')
        .mockReturnValue(throwError(() => notFound));

      await expect(compute.create(SPEC, new AbortController().signal)).rejects.toBe(notFound);

      expect(pullImage).toHaveBeenCalledTimes(1);
      expect(names(sent).filter((name) => /^(Create|Put|Run)/.test(name))).toEqual([]);
    });

    it('ends a VM it started for a sandbox it could not keep a record of', async () => {
      const { compute, sent } = setup({
        ...(await built()),
        // Its record, after its VM started.
        PutObjectCommand: ({ Key }) =>
          `${Key}`.startsWith('sandboxes/')
            ? Promise.reject(Object.assign(new Error('nope'), { name: 'AccessDenied' }))
            : {},
      });

      await expect(compute.create(SPEC, new AbortController().signal)).rejects.toThrow('nope');

      expect(input(sent, 'TerminateMicrovmCommand')).toEqual({ microvmIdentifier: MICROVM_ID });
    });
  });

  describe("from a microVM image's ARN", () => {
    // Any prebuilt image: named as the CLI, the Action or Sandbox.build would.
    const ARN = `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:sandbox-nix-arm64-2048-privileged`;
    const fromArn: ComputeSpec = { ...SPEC, image: ARN, memory: 512, env: { ROWDY_ENTRYPOINT: '', TOKEN: 'secret' } };
    const image: Record<string, Handler> = {
      GetMicrovmImageCommand: () => ({ imageArn: ARN, state: 'CREATED', latestActiveImageVersion: '3.0' }),
      GetMicrovmImageVersionCommand: () => ({ state: 'SUCCESSFUL', resources: [{ minimumMemoryInMiB: 2048 }] }),
    };

    it('starts its newest active version, reading no registry and searching no tags', async () => {
      const { compute, sent } = setup(image);

      await compute.create(fromArn, new AbortController().signal);

      expect(compute.sandboxId).toBe(MICROVM_ID);
      expect(input(sent, 'RunMicrovmCommand')).toMatchObject({ imageIdentifier: ARN, imageVersion: '3.0' });
      expect(compute['environment'].images.pullImage).not.toHaveBeenCalled();
      expect(names(sent)).not.toContain('GetResourcesCommand');
      expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
    });

    it("keeps the image's memory as its own", async () => {
      const { compute, sent } = setup(image);

      await compute.create(fromArn, new AbortController().signal);

      const record = sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.includes(MICROVM_ID))!.input;
      expect(JSON.parse(record.Body as string)).toMatchObject({ imageArn: ARN, imageVersion: '3.0', memory: 2048 });
      expect((await compute.metadata()).memory).toBe(2048);
    });

    it.each([
      ['there is none', {}, 'There is no microVM image'],
      [
        'no version of it is active',
        { GetMicrovmImageCommand: () => ({ imageArn: ARN, state: 'CREATE_FAILED' }) },
        'has no active version to start: CREATE_FAILED',
      ],
    ])('rejects, building nothing, when %s', async (_when, handlers: Record<string, Handler>, message) => {
      const { compute, sent } = setup(handlers);

      await expect(compute.create(fromArn, new AbortController().signal)).rejects.toThrow(message);
      expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
      expect(names(sent)).not.toContain('RunMicrovmCommand');
    });
  });

  describe("with ROWDY_ENTRYPOINT in its env, its image's", () => {
    // What a build of its own needs, past a prebuilt image's lookup.
    const building = (): Record<string, Handler> => {
      let made = false;
      return {
        HeadObjectCommand: () => Promise.reject(missing('NotFound')),
        UpdateAssumeRolePolicyCommand: () => ({}),
        GetRoleCommand: () => ({ Role: { Arn: `arn:aws:iam::${ACCOUNT}:role/box` } }),
        CreateMicrovmImageCommand: () => ((made = true), { imageVersion: '1.0' }),
        GetMicrovmImageCommand: () =>
          made
            ? { state: 'CREATED', latestActiveImageVersion: '1.0' }
            : Promise.reject(missing('ResourceNotFoundException')),
        ListMicrovmsCommand: () => ({ items: [] }),
        GetMicrovmCommand: () => ({
          microvmId: MICROVM_ID,
          state: 'RUNNING',
          endpoint: 'vm.example',
          imageVersion: '1.0',
        }),
      };
    };

    it('starts from the image a Prebuild built with ROWDY_ENTRYPOINT empty when its own is empty', async () => {
      const { compute, sent } = setup(await built(undefined, []));

      await compute.create({ ...SPEC, env: { ROWDY_ENTRYPOINT: '' } }, new AbortController().signal);

      expect(compute.sandboxId).toBe(MICROVM_ID);
      expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
    });

    it("builds its own when its entrypoint isn't the one that image was built with", async () => {
      const { compute, sent } = setup({ ...(await built(undefined, [])), ...building() });

      await compute.create(
        { ...SPEC, env: { ROWDY_ENTRYPOINT: '/usr/local/bin/rowdy --' } },
        new AbortController().signal
      );

      expect(names(sent)).toContain('CreateMicrovmImageCommand');
      expect(await firstValueFrom(compute['image']['Dockerfile'])).toContain(
        'ENTRYPOINT ["/usr/local/bin/rowdy","--"]'
      );
    });

    it("is the process's ROWDY_ENTRYPOINT's when its env has none", async () => {
      const { compute, sent } = setup({ ...(await built(undefined, [])), ...building() });

      await compute.create(SPEC, new AbortController().signal);

      expect(compute['image']['Entrypoint'].getValue()).toEqual(['/usr/local/bin/rowdy', '--']);
      expect(names(sent)).toContain('CreateMicrovmImageCommand');
    });

    it("builds its own with the image's own ENTRYPOINT when empty", async () => {
      const { compute } = setup({
        ...(await built([{ imageVersion: '1', state: 'SUCCESSFUL', description: 'sha256:other spec:other' }])),
        ...building(),
      });

      await compute.create({ ...SPEC, env: { ROWDY_ENTRYPOINT: '' } }, new AbortController().signal);

      expect(await firstValueFrom(compute['image']['Dockerfile'])).not.toContain('ENTRYPOINT');
    });

    it("splits it into its words, as the process's is", async () => {
      const { compute } = setup(await built());

      await compute
        .create({ ...SPEC, env: { ROWDY_ENTRYPOINT: ' /usr/local/bin/tunneld  -- ' } }, new AbortController().signal)
        .catch(() => undefined);

      expect(compute['image']['Entrypoint'].getValue()).toEqual(['/usr/local/bin/tunneld', '--']);
    });

    it('starts from the image a Prebuild built with an older rowdy layer when its own is empty', async () => {
      const { compute, sent } = setup(await built(undefined, []));
      jest
        .spyOn(compute['environment'].images, 'pullImage')
        .mockReturnValue(
          of({ ...PULLED, Layers: [{ from: 'ghcr.io/scaffoldly/rowdy:beta', digest: `sha256:${'f'.repeat(64)}` }] })
        );

      await compute.create({ ...SPEC, env: { ROWDY_ENTRYPOINT: '' } }, new AbortController().signal);

      expect(compute.sandboxId).toBe(MICROVM_ID);
      expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
    });

    it("keeps it out of its VM's env", async () => {
      const { compute, sent } = setup(await built(undefined, []));

      await compute.create({ ...SPEC, env: { ROWDY_ENTRYPOINT: '', FOO: 'bar' } }, new AbortController().signal);

      expect(runHookPayload(sent).env).toEqual({ FOO: 'bar' });
    });
  });

  describe('once started', () => {
    const RECORD: PrebuiltRecord = {
      microvmId: MICROVM_ID,
      name: 'box-abcde',
      meta: { sub: 'github:1' },
      timeout: 300_000,
      memory: 2048,
      imageArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:prebuilt`,
      imageVersion: '1',
      bucket: 'rowdy-sandboxes-abc',
      startedAt: STARTED.toISOString(),
    };
    const stored = (record: PrebuiltRecord | null = RECORD): Record<string, Handler> => ({
      GetObjectCommand: ({ Key }) =>
        record && Key === `sandboxes/${record.microvmId}.json`
          ? { Body: { transformToString: async () => JSON.stringify(record) } }
          : Promise.reject(missing('NoSuchKey')),
    });

    it('is found by its VM id', async () => {
      const { compute } = setup(stored());

      await compute.lookup(MICROVM_ID, new AbortController().signal);

      expect(compute.sandboxId).toBe(MICROVM_ID);
    });

    it("is found whoever's it is: whose it is, rowdy says, by its meta", async () => {
      const { compute } = setup(stored());

      await expect(compute.lookup(MICROVM_ID, new AbortController().signal)).resolves.toBe(compute);
    });

    it('completes without a sandbox once its record is gone, a miss rather than an error', async () => {
      const { compute } = setup(stored(null));

      await expect(compute.lookup(MICROVM_ID, new AbortController().signal)).resolves.toBeUndefined();
    });

    it('stops by ending only its VM', async () => {
      const { compute, sent } = setup(stored());
      await compute.lookup(MICROVM_ID, new AbortController().signal);

      await compute.stop();

      expect(sent.filter(({ name }) => name === 'TerminateMicrovmCommand').map(({ input }) => input)).toEqual([
        { microvmIdentifier: MICROVM_ID },
      ]);
      expect(names(sent)).not.toContain('ListMicrovmsCommand');
    });

    it('suspends and resumes only its VM', async () => {
      const states = ['SUSPENDED', 'RUNNING'];
      const { compute, sent } = setup({
        ...stored(),
        GetMicrovmCommand: () => ({
          microvmId: MICROVM_ID,
          state: states.shift() ?? 'RUNNING',
          endpoint: 'vm.example',
          imageVersion: '1',
          startedAt: new Date(0),
        }),
        SuspendMicrovmCommand: () => ({}),
        ResumeMicrovmCommand: () => ({}),
      });
      await compute.lookup(MICROVM_ID, new AbortController().signal);

      await compute.suspend();
      await compute.resume();

      expect(
        sent.filter(({ name }) => /^(Suspend|Resume)MicrovmCommand$/.test(name)).map(({ name, input }) => [name, input])
      ).toEqual([
        ['SuspendMicrovmCommand', { microvmIdentifier: MICROVM_ID }],
        ['ResumeMicrovmCommand', { microvmIdentifier: MICROVM_ID }],
      ]);
      expect(names(sent)).not.toContain('ListMicrovmsCommand');
    });

    it.each([
      [{ microvmId: MICROVM_ID, state: 'SUSPENDED', startedAt: new Date(0) }, 'suspended'],
      [{ microvmId: MICROVM_ID, state: 'TERMINATED', startedAt: new Date(0) }, 'stopped'],
    ])('says from %j that it is %s', async (vm, status) => {
      const { compute } = setup({ ...stored(), GetMicrovmCommand: () => vm });
      await compute.lookup(MICROVM_ID, new AbortController().signal);

      expect(await compute.metadata()).toMatchObject({ name: MICROVM_ID, status, memory: 2048, timeout: 300_000 });
    });

    it("can't resume once its VM has ended", async () => {
      const { compute } = setup({
        ...stored(),
        GetMicrovmCommand: () => ({ microvmId: MICROVM_ID, state: 'TERMINATED' }),
        ResumeMicrovmCommand: () => Promise.reject(Object.assign(new Error('gone'), { name: 'ConflictException' })),
      });
      await compute.lookup(MICROVM_ID, new AbortController().signal);

      await expect(compute.resume()).rejects.toThrow('This sandbox has stopped');
    });

    it("can't run a command once its VM has ended", async () => {
      const { compute } = setup({
        ...stored(),
        GetMicrovmCommand: () => ({ microvmId: MICROVM_ID, state: 'TERMINATED' }),
      });
      await compute.lookup(MICROVM_ID, new AbortController().signal);

      await expect(lastValueFrom(compute['vm']())).rejects.toBeInstanceOf(SandboxError);
    });

    it('deletes its VM and its secrets, then its record, never the prebuilt image', async () => {
      const { compute, sent } = setup(stored());
      await compute.lookup(MICROVM_ID, new AbortController().signal);

      await compute.delete();

      expect(input(sent, 'TerminateMicrovmCommand')).toEqual({ microvmIdentifier: MICROVM_ID });
      expect(sent.filter(({ name }) => name === 'DeleteObjectCommand').map(({ input }) => input)).toEqual([
        { Bucket: RECORD.bucket, Key: `${MICROVM_ID}/payload.json` },
        { Bucket: RECORD.bucket, Key: `sandboxes/${MICROVM_ID}.json` },
      ]);
      expect(names(sent)).not.toContain('DeleteMicrovmImageCommand');
      expect(names(sent).pop()).toBe('DeleteObjectCommand');
    });

    describe('its command output, read from the VM', () => {
      const EXEC = '0f0e0d0c-0b0a-4908-8706-050403020100';
      const cmdId = exec.CmdId.stringify({
        sandbox: MICROVM_ID,
        day: '2026/11/13',
        version: '1',
        vm: MICROVM_ID,
        exec: EXEC,
      });
      const json = (seq: number, stream: number, data: string): string =>
        `${JSON.stringify({ 'rowdy.exec': { cmd: EXEC, seq, stream, data: Buffer.from(data).toString('base64') } })}\n`;
      const FILE = json(0, 1, 'one\n') + json(1, 2, 'two\n') + json(2, 4, JSON.stringify({ code: 3 }));

      // The VM's file for EXEC, as it is after `at` reads, read from where it's asked.
      const vmFile = (compute: MicrovmCompute, ...versions: string[]): jest.SpyInstance => {
        let reads = 0;
        return jest
          .spyOn(compute as unknown as { readFile: MicrovmCompute['readFile'] }, 'readFile')
          .mockImplementation((path: string, { offset = 0 }) => {
            const file = versions[Math.min(reads++, versions.length - 1)]!;
            return Promise.resolve(
              path === `/var/lib/rowdy/exec/${EXEC}.jsonl` ? Buffer.from(file).subarray(offset) : null
            );
          });
      };

      it('reads every line, and how it ended', async () => {
        const { compute } = setup(stored());
        await compute.lookup(MICROVM_ID, new AbortController().signal);
        vmFile(compute, FILE);

        const read = await compute.output(cmdId);

        expect(read).toMatchObject({ text: 'one\ntwo\n', exitCode: 3, dropped: false });
      });

      it('reads one stream', async () => {
        const { compute } = setup(stored());
        await compute.lookup(MICROVM_ID, new AbortController().signal);
        vmFile(compute, FILE);

        await expect(compute.output(cmdId, { stream: 'stderr' })).resolves.toMatchObject({
          text: 'two\n',
        });
      });

      it('reads on from its cursor, a line written half-way included once it is whole', async () => {
        const { compute } = setup(stored());
        await compute.lookup(MICROVM_ID, new AbortController().signal);
        const first = json(0, 1, 'one\n');
        const half = json(1, 1, 'two\n').slice(0, 10);
        const read = vmFile(compute, first + half, FILE.replace(json(1, 2, 'two\n'), json(1, 1, 'two\n')));

        const before = await compute.output(cmdId);
        const after = await compute.output(cmdId, { cursor: before.cursor });

        expect(before).toMatchObject({ text: 'one\n', exitCode: undefined, cursor: `${Buffer.byteLength(first)}.1` });
        expect(after).toMatchObject({ text: 'two\n', exitCode: 3 });
        expect(read.mock.calls[1]?.[1]).toEqual({ offset: Buffer.byteLength(first) });
      });

      it('waits for more with a timeout, until it ends', async () => {
        const { compute } = setup(stored());
        await compute.lookup(MICROVM_ID, new AbortController().signal);
        const timing = { ...EXEC_FILE_POLL };
        Object.assign(EXEC_FILE_POLL, { delay: 1 });
        vmFile(
          compute,
          json(0, 1, 'one\n'),
          json(0, 1, 'one\n'),
          FILE.replace(json(1, 2, 'two\n'), json(1, 1, 'two\n'))
        );

        const read = await compute.output(cmdId, { timeout: 5_000 });
        Object.assign(EXEC_FILE_POLL, timing);

        expect(read).toMatchObject({ text: 'one\ntwo\n', exitCode: 3 });
      });

      it('says its output went with it once its VM has ended', async () => {
        const { compute } = setup({
          ...stored(),
          GetMicrovmCommand: () => ({ microvmId: MICROVM_ID, state: 'TERMINATED' }),
        });
        await compute.lookup(MICROVM_ID, new AbortController().signal);

        await expect(compute.output(cmdId)).rejects.toThrow(
          'This sandbox has stopped, and its command output went with it.'
        );
      });

      it('refuses a command id that names no file of its own', async () => {
        const { compute } = setup(stored());
        await compute.lookup(MICROVM_ID, new AbortController().signal);
        const sneaky = exec.CmdId.stringify({
          sandbox: MICROVM_ID,
          day: '2026/11/13',
          version: '1',
          vm: MICROVM_ID,
          exec: '..',
        });

        await expect(compute.output(sneaky)).rejects.toBeInstanceOf(SandboxError);
      });
    });
  });
});
