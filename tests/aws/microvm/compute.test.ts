import { createHash } from 'crypto';
import { strFromU8, unzipSync } from 'fflate';
import { of, throwError } from 'rxjs';
import { SandboxEnvironment } from '../../../src/sandbox/internal/environment';
import { CdkInstrumentation, Logger } from '../../../src/log';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { ExecFinished } from '../../../src/api/types';
import { MicrovmCompute, MicrovmRuntime, POLL, TERMINATE_POLL } from '../../../src/aws/microvm/compute';
import { EXEC_STREAM, execFrame } from '../../../src/proxy/shell';
import { EXEC_ID_HEADER, EXEC_PATH, FILES_PATH, HOOKS_PORT } from '../../../src/aws/microvm';
import { ComputeSpec, SandboxError } from '../../../src/sandbox/internal/compute';
import { CmdId } from '../../../src/aws/exec';
import * as shared from '../../../src/aws/shared';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';

const IMAGE_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/scaffoldly/sandbox@sha256:abc';
const IMAGE_ARN = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox-box';
const BASE_ARN = 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1';
const AVAILABLE = {
  imageVersion: '1',
  createdAt: new Date(1),
  status: 'AVAILABLE',
  supportedCpuConfigurations: [{ architecture: 'X86_64' }],
};
const ROLE_ARN = 'arn:aws:iam::123456789012:role/box';
const SPEC: ComputeSpec = {
  image: 'scaffoldly/sandbox',
  name: 'sandbox-box',
  timeout: 60_000,
  memory: 1024,
  env: { A: 'b' },
  meta: {},
  layersFrom: [],
  wait: true,
};

type Sent = { name: string; input: Record<string, unknown> };
type Handler = (input: Record<string, unknown>) => unknown;
type Client = {
  send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => Promise<unknown>;
};

const missing = (name: string): Error => Object.assign(new Error('missing'), { name });

describe('aws microvm compute', () => {
  const timing = { ...POLL };
  beforeAll(() => Object.assign(POLL, { delay: 1 }));
  beforeAll(() => Object.assign(TERMINATE_POLL, { delay: 1 }));
  afterAll(() => Object.assign(POLL, timing));
  afterEach(() => jest.restoreAllMocks());

  const setup = (
    handlers: Record<string, Handler> = {},
    environment = new SandboxEnvironment()
  ): { compute: MicrovmCompute; sent: Sent[] } => {
    const compute = new MicrovmCompute(new MicrovmRuntime(), environment);
    const sent: Sent[] = [];
    // An image is there, built, once it's created.
    let built = false;
    const defaults: Record<string, Handler> = {
      ListManagedMicrovmImagesCommand: () => ({ items: [{ imageArn: BASE_ARN, createdAt: new Date(1) }] }),
      ListManagedMicrovmImageVersionsCommand: () => ({ items: [AVAILABLE] }),
      ListBucketsCommand: () => ({ Buckets: [] }),
      CreateBucketCommand: () => ({}),
      HeadObjectCommand: () => Promise.reject(missing('NotFound')),
      PutObjectCommand: () => ({}),
      // No payload yet.
      GetObjectCommand: () => Promise.reject(missing('NoSuchKey')),
      GetCallerIdentityCommand: () => ({ Account: '123456789012' }),
      CreateLogGroupCommand: () => ({}),
      CreateRoleCommand: () => Promise.reject(missing('EntityAlreadyExistsException')),
      UpdateAssumeRolePolicyCommand: () => ({}),
      GetRoleCommand: () => ({ Role: { Arn: ROLE_ARN } }),
      PutRolePolicyCommand: () => ({}),
      GetMicrovmImageCommand: () =>
        built
          ? { state: 'CREATED', latestActiveImageVersion: '1.0' }
          : Promise.reject(missing('ResourceNotFoundException')),
      CreateMicrovmImageCommand: () => ({ imageVersion: '1.0' }),
      UpdateMicrovmImageCommand: () => ({ imageVersion: '2.0' }),
      GetMicrovmImageVersionCommand: () => ({ state: 'SUCCESSFUL' }),
      ListMicrovmsCommand: () => ({ items: [] }),
      RunMicrovmCommand: () => ({ microvmId: 'mvm-1' }),
      GetMicrovmCommand: () => ({ microvmId: 'mvm-1', state: 'RUNNING', endpoint: 'vm.example', imageVersion: '1.0' }),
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
      const result = await handler(command.input);
      if (name === 'CreateMicrovmImageCommand') built = true;
      return result;
    };
    const { image } = compute as unknown as {
      image: Record<'iam' | 'logs' | 'microvms' | 's3' | 'sts' | 'tagging', Client>;
    };
    [
      image.iam,
      image.logs,
      image.microvms,
      image.s3,
      image.sts,
      image.tagging,
      compute['microvms'],
      compute['sts'],
      compute['s3'],
    ].forEach((client) => {
      (client as unknown as Client).send = send;
    });
    jest.spyOn(compute['image']['s3'].config, 'region').mockResolvedValue('us-east-1');
    jest.spyOn(compute['microvms'].config, 'region').mockResolvedValue('us-east-1');
    jest.spyOn(compute['s3'].config, 'region').mockResolvedValue('us-east-1');
    jest
      .spyOn(compute['environment'].images, 'pullImage')
      .mockReturnValue(of({ Image: 'alpine', ImageUri: IMAGE_URI }));
    return { compute, sent };
  };

  const input = (sent: Sent[], name: string): Record<string, unknown> => sent.find((s) => s.name === name)!.input;
  const names = (sent: Sent[]): string[] => sent.map(({ name }) => name);
  const dockerfile = (sent: Sent[]): string =>
    strFromU8(
      unzipSync(
        sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.endsWith('.zip'))!.input.Body as Uint8Array
      ).Dockerfile!
    );
  const create = (compute: MicrovmCompute): Promise<MicrovmCompute> =>
    compute.create(SPEC, new AbortController().signal);

  describe('assert', () => {
    const valid = { timeout: 60_000, memory: 512, env: {}, meta: {} };

    it('allows what AWS allows', () => {
      expect(() => new MicrovmRuntime().assert({ ...valid, timeout: 28_800_000, memory: 8192 })).not.toThrow();
    });

    it.each([500, 1500, 28_801_000])('refuses a timeout of %d', (timeout) => {
      expect(() => new MicrovmRuntime().assert({ ...valid, timeout })).toThrow('timeout must be whole seconds');
    });

    it.each([128, 600, 10240])('refuses %d MB', (memory) => {
      expect(() => new MicrovmRuntime().assert({ ...valid, memory })).toThrow('memory must be one of');
    });

    it('refuses more than 50 env variables', () => {
      const env = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`K${i}`, 'v']));

      expect(() => new MicrovmRuntime().assert({ ...valid, env })).toThrow('at most 50');
    });

    it("doesn't count ROWDY_ENTRYPOINT, its image's, among them", () => {
      const env = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`K${i}`, 'v']));

      expect(() => new MicrovmRuntime().assert({ ...valid, env: { ...env, ROWDY_ENTRYPOINT: '' } })).not.toThrow();
    });

    it.each<Record<string, string>>([{ 'a/b': 'x' }, { k: 'x'.repeat(257) }, { k: 'no#' }])(
      'refuses meta AWS would not tag: %j',
      (meta) => {
        expect(() => new MicrovmRuntime().assert({ ...valid, meta })).toThrow('meta must be what AWS takes in a tag');
      }
    );
  });

  describe('create', () => {
    it('checks on a build at the pollInterval it was given', async () => {
      const at: number[] = [];
      const { compute } = setup(
        {
          GetMicrovmImageVersionCommand: () => {
            at.push(Date.now());
            return { state: at.length < 2 ? 'BUILDING' : 'SUCCESSFUL' };
          },
        },
        new SandboxEnvironment({ pollInterval: 60 })
      );

      await create(compute);

      expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(50);
    });

    it('resolves with the image as the sandbox', async () => {
      const { compute } = setup();

      await create(compute);

      expect(compute.sandboxId).toBe('sandbox-box');
    });

    it('starts its VM once built, as one from a prebuilt image is started', async () => {
      let built = false;
      const { compute, sent } = setup({
        CreateMicrovmImageCommand: () => ((built = true), { imageVersion: '1.0' }),
        GetMicrovmImageCommand: () =>
          built
            ? { latestActiveImageVersion: '1.0', tags: { 'run.rowdy.timeout': '60' } }
            : Promise.reject(missing('ResourceNotFoundException')),
        GetMicrovmImageVersionCommand: () => ({ state: 'SUCCESSFUL', buildRoleArn: ROLE_ARN }),
        ListMicrovmsCommand: () => ({ items: [] }),
        RunMicrovmCommand: () => ({ microvmId: 'mvm-1' }),
        GetMicrovmCommand: () => ({
          microvmId: 'mvm-1',
          state: 'RUNNING',
          endpoint: 'vm.example',
          imageVersion: '1.0',
        }),
      });

      await create(compute);

      expect(input(sent, 'RunMicrovmCommand')).toMatchObject({
        imageIdentifier: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox-box',
        imageVersion: '1.0',
        executionRoleArn: ROLE_ARN,
      });
      expect(names(sent).indexOf('RunMicrovmCommand')).toBeGreaterThan(
        names(sent).indexOf('CreateMicrovmImageCommand')
      );
    });

    it('rejects when its VM stops as it starts', async () => {
      let built = false;
      const { compute } = setup({
        CreateMicrovmImageCommand: () => ((built = true), { imageVersion: '1.0' }),
        GetMicrovmImageCommand: () =>
          built ? { latestActiveImageVersion: '1.0' } : Promise.reject(missing('ResourceNotFoundException')),
        GetMicrovmImageVersionCommand: () => ({ state: 'SUCCESSFUL', buildRoleArn: ROLE_ARN }),
        ListMicrovmsCommand: () => ({ items: [] }),
        RunMicrovmCommand: () => ({ microvmId: 'mvm-1' }),
        GetMicrovmCommand: () => ({ microvmId: 'mvm-1', state: 'TERMINATED', stateReason: 'capacity' }),
      });

      await expect(create(compute)).rejects.toThrow('capacity');
    });

    it('builds FROM the image in ECR with rowdy as the entrypoint', async () => {
      const { compute, sent } = setup();

      await create(compute);

      expect(dockerfile(sent)).toBe(`FROM ${IMAGE_URI}\nENTRYPOINT ["/usr/local/bin/rowdy","--"]\n`);
      expect(compute['environment'].images.pullImage).toHaveBeenCalledWith(SPEC.image, {
        layersFrom: ['ghcr.io/scaffoldly/rowdy:beta'],
        platform: 'linux/amd64',
      });
    });

    it('copies and builds for ROWDY_PLATFORM', async () => {
      jest.replaceProperty(shared, 'ROWDY_PLATFORM', 'linux/arm64');
      const { compute, sent } = setup({
        ListManagedMicrovmImageVersionsCommand: () => ({
          items: [{ ...AVAILABLE, supportedCpuConfigurations: [{ architecture: 'ARM_64' }] }],
        }),
      });

      await create(compute);

      expect(compute['environment'].images.pullImage).toHaveBeenCalledWith(
        SPEC.image,
        expect.objectContaining({ platform: 'linux/arm64' })
      );
      expect(input(sent, 'CreateMicrovmImageCommand')).toMatchObject({
        cpuConfigurations: [{ architecture: 'ARM_64' }],
      });
    });

    it("adds the spec's layers after rowdy's", async () => {
      const { compute } = setup();

      await compute.create({ ...SPEC, layersFrom: ['tunneld/tunneld:latest'] }, new AbortController().signal);

      expect(compute['environment'].images.pullImage).toHaveBeenCalledWith(SPEC.image, {
        layersFrom: ['ghcr.io/scaffoldly/rowdy:beta', 'tunneld/tunneld:latest'],
        platform: 'linux/amd64',
      });
    });

    it('keeps the zip in a folder for the sandbox', async () => {
      const { compute, sent } = setup();

      await create(compute);

      expect(sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.endsWith('.zip'))!.input).toMatchObject(
        { Key: `sandbox-box/${IMAGE_URI}.zip` }
      );
    });

    it('configures the image', async () => {
      const { compute, sent } = setup();

      await create(compute);

      const { Bucket } = sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.endsWith('.zip'))!.input;
      expect(input(sent, 'CreateMicrovmImageCommand')).toMatchObject({
        name: 'sandbox-box',
        buildRoleArn: ROLE_ARN,
        cpuConfigurations: [{ architecture: 'X86_64' }],
        additionalOsCapabilities: ['ALL'],
        resources: [{ minimumMemoryInMiB: 1024 }],
        // Its env is its VM's, in its payload, never its image's.
        environmentVariables: {},
        hooks: { port: HOOKS_PORT },
        codeArtifact: { uri: `s3://${Bucket}/sandbox-box/${IMAGE_URI}.zip` },
      });
    });

    it('zips the same bytes every time', async () => {
      const [a, b] = [setup(), setup()];

      await create(a.compute);
      await create(b.compute);

      expect(input(a.sent, 'PutObjectCommand').Body).toEqual(input(b.sent, 'PutObjectCommand').Body);
    });

    const md5 = async (): Promise<string> => {
      const { compute, sent } = setup();
      await create(compute);
      const body = sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.endsWith('.zip'))!.input
        .Body as Uint8Array;
      return `"${createHash('md5').update(body).digest('hex')}"`;
    };

    it.each(['CREATE_FAILED', 'UPDATE_FAILED'])('rebuilds an image in %s from the same Dockerfile', async (state) => {
      const ETag = await md5();
      const { compute, sent } = setup({
        GetMicrovmImageCommand: () => ({ state, latestActiveImageVersion: '1.0' }),
        HeadObjectCommand: () => ({ ETag }),
      });

      await create(compute);

      expect(names(sent)).toContain('UpdateMicrovmImageCommand');
      expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
    });

    it('waits until tag search has a new image, so a list finds it', async () => {
      let searched = 0;
      const { compute, sent } = setup(
        {
          GetResourcesCommand: ({ ResourceARNList }) => ({
            ResourceTagMappingList:
              ++searched < 3
                ? []
                : ((ResourceARNList as string[] | undefined) ?? []).map((ResourceARN) => ({
                    ResourceARN,
                    Tags: [{ Key: 'run.rowdy.aws', Value: 'microvm' }],
                  })),
          }),
        },
        new SandboxEnvironment({ pollInterval: 10 })
      );

      await create(compute);

      expect(searched).toBe(3);
      expect(input(sent, 'GetResourcesCommand')).toEqual({ ResourceARNList: [IMAGE_ARN] });
      const order = names(sent);
      expect(order.indexOf('GetResourcesCommand')).toBeGreaterThan(order.indexOf('CreateMicrovmImageCommand'));
    });

    it('asks tag search nothing for an image it updates, whose tags it had', async () => {
      const { compute, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: 'UPDATED', latestActiveImageVersion: '1.0' }),
      });

      await create(compute);

      expect(names(sent)).toContain('UpdateMicrovmImageCommand');
      expect(names(sent)).not.toContain('GetResourcesCommand');
    });

    it('reuses an image built from the same Dockerfile', async () => {
      const ETag = await md5();
      const { compute, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: 'CREATED', latestActiveImageVersion: '1.0' }),
        HeadObjectCommand: () => ({ ETag }),
      });

      await create(compute);

      expect(sent.filter(({ name, input }) => name === 'PutObjectCommand' && `${input.Key}`.endsWith('.zip'))).toEqual(
        []
      );
      expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
      expect(names(sent)).not.toContain('UpdateMicrovmImageCommand');
    });

    it('updates an image whose Dockerfile changed', async () => {
      const { compute, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: 'UPDATED', latestActiveImageVersion: '1.0' }),
        HeadObjectCommand: () => ({ ETag: '"stale"' }),
      });

      await create(compute);

      const update = input(sent, 'UpdateMicrovmImageCommand');
      expect(update).toMatchObject({ imageIdentifier: IMAGE_ARN, buildRoleArn: ROLE_ARN });
      expect(update).not.toHaveProperty('name');
      expect(update).not.toHaveProperty('tags');
    });

    it('waits for a build already running', async () => {
      const states = ['CREATING', 'CREATED'];
      const { compute, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: states.shift(), latestActiveImageVersion: '1.0' }),
      });

      await create(compute);

      // Two while it builds, then one as its VM starts.
      expect(names(sent).filter((name) => name === 'GetMicrovmImageCommand')).toHaveLength(3);
    });

    it('waits for the build', async () => {
      const states = ['PENDING', 'IN_PROGRESS', 'SUCCESSFUL'];
      const { compute, sent } = setup({ GetMicrovmImageVersionCommand: () => ({ state: states.shift() }) });

      await create(compute);

      const building = names(sent).slice(0, names(sent).indexOf('ListMicrovmsCommand'));
      expect(building.filter((name) => name === 'GetMicrovmImageVersionCommand')).toHaveLength(3);
    });

    describe('without waiting', () => {
      const start = (compute: MicrovmCompute): Promise<MicrovmCompute> =>
        compute.create({ ...SPEC, wait: false }, new AbortController().signal);

      it('resolves once the build has started, with the sandbox', async () => {
        const { compute, sent } = setup({ GetMicrovmImageVersionCommand: () => ({ state: 'IN_PROGRESS' }) });

        await expect(start(compute)).resolves.toBe(compute);
        expect(compute.sandboxId).toBe('sandbox-box');
        expect(names(sent)).toContain('CreateMicrovmImageCommand');
        expect(names(sent)).not.toContain('GetMicrovmImageVersionCommand');
      });

      it('starts no VM before its image is built', async () => {
        const { compute, sent } = setup({ GetMicrovmImageVersionCommand: () => ({ state: 'IN_PROGRESS' }) });

        await start(compute);

        expect(names(sent)).not.toContain('RunMicrovmCommand');
      });

      it('leaves a build already running to finish', async () => {
        const { compute, sent } = setup({ GetMicrovmImageCommand: () => ({ state: 'CREATING' }) });

        await start(compute);

        expect(names(sent).filter((name) => name === 'GetMicrovmImageCommand')).toHaveLength(1);
        expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
        expect(names(sent)).not.toContain('UpdateMicrovmImageCommand');
      });
    });

    it('rejects with why a build failed', async () => {
      const { compute } = setup({
        GetMicrovmImageVersionCommand: () => ({ state: 'FAILED', stateReason: 'The container image build failed.' }),
      });

      await expect(create(compute)).rejects.toThrow(
        'Sandbox sandbox-box failed to build: The container image build failed.'
      );
    });

    it('makes its role first, so a host allowed only the sandbox path can make one', async () => {
      let created = false;
      // As IAM does for such a host: a role that isn't there is refused, not missing.
      const { compute, sent } = setup({
        CreateRoleCommand: () => {
          created = true;
          return {};
        },
        UpdateAssumeRolePolicyCommand: () => (created ? {} : Promise.reject(missing('AccessDenied'))),
      });

      await expect(create(compute)).resolves.toBe(compute);
      expect(names(sent).indexOf('CreateRoleCommand')).toBeLessThan(
        names(sent).indexOf('UpdateAssumeRolePolicyCommand')
      );
    });

    it('retries a role that is still propagating', async () => {
      const errors = [Object.assign(new Error('denied'), { name: 'AccessDeniedException' })];
      const { compute, sent } = setup({
        CreateMicrovmImageCommand: () => {
          const error = errors.shift();
          if (error) throw error;
          return { imageVersion: '1.0' };
        },
      });

      await create(compute);

      expect(names(sent).filter((name) => name === 'CreateMicrovmImageCommand')).toHaveLength(2);
    });

    it('creates a role only AWS can assume, with no wider S3 access than the zip', async () => {
      const { compute, sent } = setup({
        UpdateAssumeRolePolicyCommand: (() => {
          let exists = false;
          return () => {
            if (exists) return {};
            exists = true;
            throw missing('NoSuchEntityException');
          };
        })(),
        CreateRoleCommand: () => ({}),
      });

      await create(compute);

      const {
        Statement: [trust],
      } = JSON.parse(`${input(sent, 'CreateRoleCommand').AssumeRolePolicyDocument}`);
      expect(input(sent, 'CreateRoleCommand').Path).toBe('/rowdy/sandbox/');
      expect(trust).toMatchObject({
        Principal: { Service: 'lambda.amazonaws.com' },
        Action: ['sts:AssumeRole', 'sts:TagSession'],
      });
      const { Bucket } = sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.endsWith('.zip'))!.input;
      const { Statement } = JSON.parse(`${input(sent, 'PutRolePolicyCommand').PolicyDocument}`);
      expect(Statement[0]).toMatchObject({ Resource: `arn:aws:s3:::${Bucket}/sandbox-box/${IMAGE_URI}.zip` });
      expect(Statement[3]).toMatchObject({
        Action: ['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage'],
        Resource: 'arn:aws:ecr:us-east-1:123456789012:repository/scaffoldly/sandbox',
      });
    });

    it('makes the log group, and the role writes only to it', async () => {
      const { compute, sent } = setup();

      await create(compute);

      expect(input(sent, 'CreateLogGroupCommand')).toEqual({ logGroupName: '/aws/lambda-microvms/sandbox-box' });
      expect(names(sent).indexOf('CreateLogGroupCommand')).toBeLessThan(
        names(sent).indexOf('CreateMicrovmImageCommand')
      );
      const { Statement } = JSON.parse(`${input(sent, 'PutRolePolicyCommand').PolicyDocument}`);
      expect(Statement[1]).toEqual({
        Effect: 'Allow',
        Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        Resource: 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda-microvms/sandbox-box:*',
      });
    });

    it('is fine with a log group that is there', async () => {
      const { compute, sent } = setup({
        CreateLogGroupCommand: () => Promise.reject(missing('ResourceAlreadyExistsException')),
      });

      await create(compute);

      expect(names(sent)).toContain('CreateMicrovmImageCommand');
    });

    it("rejects when it can't make the log group", async () => {
      const { compute } = setup({ CreateLogGroupCommand: () => Promise.reject(missing('AccessDeniedException')) });

      await expect(create(compute)).rejects.toMatchObject({ name: 'AccessDeniedException' });
    });
  });

  describe('base image', () => {
    const NEWER = 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-2';
    const images = (): { items: unknown[] } => ({
      items: [
        { imageArn: BASE_ARN, createdAt: new Date(1) },
        { imageArn: NEWER, createdAt: new Date(2) },
      ],
    });

    it('uses al2023-1, never a newer image', async () => {
      const { compute, sent } = setup({ ListManagedMicrovmImagesCommand: images });

      await create(compute);

      expect(input(sent, 'CreateMicrovmImageCommand')).toMatchObject({ baseImageArn: BASE_ARN });
      expect(
        sent.filter((s) => s.name === 'ListManagedMicrovmImageVersionsCommand').map((s) => s.input.imageIdentifier)
      ).not.toContain(NEWER);
    });

    it('rejects without al2023-1', async () => {
      const { compute } = setup({
        ListManagedMicrovmImagesCommand: () => ({ items: [{ imageArn: NEWER, createdAt: new Date(2) }] }),
      });

      await expect(create(compute)).rejects.toThrow('AWS has no base image for X86_64');
    });

    it.each([
      ['only ARM', { ...AVAILABLE, supportedCpuConfigurations: [{ architecture: 'ARM_64' }] }],
      ['expired', { ...AVAILABLE, status: 'EXPIRED' }],
    ])('skips one that is %s', async (_, version) => {
      const { compute, sent } = setup({
        ListManagedMicrovmImageVersionsCommand: () => ({
          items: [{ ...version, imageVersion: '2', createdAt: new Date(2) }, AVAILABLE],
        }),
      });

      await create(compute);

      expect(input(sent, 'CreateMicrovmImageCommand')).toMatchObject({ baseImageArn: BASE_ARN, baseImageVersion: '1' });
    });

    it('pins its newest version for the architecture', async () => {
      const { compute, sent } = setup({
        ListManagedMicrovmImageVersionsCommand: () => ({
          items: [
            AVAILABLE,
            { ...AVAILABLE, imageVersion: '3', createdAt: new Date(3), status: 'EXPIRED' },
            { ...AVAILABLE, imageVersion: '2', createdAt: new Date(2) },
          ],
        }),
      });

      await create(compute);

      expect(input(sent, 'CreateMicrovmImageCommand')).toMatchObject({ baseImageVersion: '2' });
    });

    it('rejects when none will do', async () => {
      const { compute } = setup({ ListManagedMicrovmImageVersionsCommand: () => ({ items: [] }) });

      await expect(create(compute)).rejects.toThrow('AWS has no base image for X86_64');
    });
  });

  describe('payload', () => {
    const PAYLOAD = 'sandbox-box/payload.json';
    // What it wrote to the sandbox's payload, last.
    const written = (sent: Sent[]): Record<string, unknown> | undefined =>
      sent.filter(({ name, input }) => name === 'PutObjectCommand' && input.Key === PAYLOAD).pop()?.input;
    const stored = (payload: object, ETag = '"e1"') => ({
      Body: { transformToString: async () => JSON.stringify(payload) },
      ETag,
    });
    describe('create', () => {
      it('writes its env to its payload, not its image, keeping the secrets there, only over what it read', async () => {
        const { compute, sent } = setup({
          GetObjectCommand: () => stored({ env: { OLD: '1' }, secrets: { TOKEN: 's' } }),
        });

        await create(compute);

        expect(JSON.parse(written(sent)!.Body as string)).toEqual({ env: { A: 'b' }, secrets: { TOKEN: 's' } });
        expect(written(sent)).toMatchObject({ ContentType: 'application/json', IfMatch: '"e1"' });
        expect(input(sent, 'CreateMicrovmImageCommand')).toMatchObject({ environmentVariables: {} });
      });

      it('starts its VM with its payload as its run hook payload, read fresh', async () => {
        // S3's payload, as last written.
        let file = JSON.stringify({ secrets: { TOKEN: 's' } });
        const { compute, sent } = setup({
          // The sandbox's bucket, there already, as a fresh read finds it.
          ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-a' }] }),
          GetBucketTaggingCommand: () => ({ TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] }),
          GetObjectCommand: () => ({ Body: { transformToString: async () => file }, ETag: '"e1"' }),
          PutObjectCommand: ({ Key, Body }) => {
            if (Key === PAYLOAD) file = Body as string;
            return {};
          },
        });

        await create(compute);

        expect(
          JSON.parse(Buffer.from(input(sent, 'RunMicrovmCommand').runHookPayload as string, 'base64').toString())
        ).toEqual({
          env: { A: 'b' },
          secrets: { TOKEN: 's' },
        });
      });

      it("starts a later VM with another handle's secrets too, never its own cached copy", async () => {
        // S3's payload, as last written.
        let file: string | undefined;
        const { compute, sent } = setup({
          // The sandbox's bucket, there already, as a fresh read finds it.
          ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-a' }] }),
          GetBucketTaggingCommand: () => ({ TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] }),
          GetObjectCommand: () =>
            file === undefined
              ? Promise.reject(missing('NoSuchKey'))
              : { Body: { transformToString: async () => file }, ETag: '"e1"' },
          PutObjectCommand: ({ Key, Body }) => {
            if (Key === PAYLOAD) file = Body as string;
            return {};
          },
        });
        await create(compute);
        // Another handle's putSecret, straight to S3, and this one's VM gone.
        file = JSON.stringify({ env: { A: 'b' }, secrets: { TOKEN: 'from-elsewhere' } });
        compute['payload$'].next({ env: { A: 'b' }, secrets: {} });

        await compute.resume();

        const runs = sent.filter(({ name }) => name === 'RunMicrovmCommand');
        expect(JSON.parse(Buffer.from(runs.pop()!.input.runHookPayload as string, 'base64').toString())).toEqual({
          env: { A: 'b' },
          secrets: { TOKEN: 'from-elsewhere' },
        });
      });

      it('refuses env and secrets past what a run hook takes, starting nothing', async () => {
        const { compute, sent } = setup({ GetObjectCommand: () => stored({ secrets: { BIG: 'x'.repeat(12_288) } }) });

        await expect(create(compute)).rejects.toThrow(/at most 16384 bytes as base64 JSON/);
        expect(written(sent)).toBeUndefined();
        expect(names(sent)).not.toContain('RunMicrovmCommand');
      });
    });

    describe('a create that fails', () => {
      const deleted = (sent: Sent[]): unknown[] =>
        sent.filter(({ name }) => name === 'DeleteObjectCommand').map(({ input }) => input);
      const BUCKET: Record<string, Handler> = {
        ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-a' }] }),
        GetBucketTaggingCommand: () => ({ TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] }),
        DeleteObjectCommand: () => ({}),
      };

      it("stores no env for an image that can't be pulled", async () => {
        const { compute, sent } = setup(BUCKET);
        jest
          .spyOn(compute['environment'].images, 'pullImage')
          .mockReturnValue(throwError(() => new Error('no such image')));

        await expect(create(compute)).rejects.toThrow('no such image');

        expect(written(sent)).toBeUndefined();
      });

      it('removes its env when AWS made no image, which leaves no sandbox to delete', async () => {
        const { compute, sent } = setup({
          ...BUCKET,
          CreateMicrovmImageCommand: () => Promise.reject(missing('ServiceQuotaExceededException')),
        });

        await expect(create(compute)).rejects.toMatchObject({ name: 'ServiceQuotaExceededException' });

        expect(deleted(sent)).toEqual([{ Bucket: 'rowdy-sandboxes-a', Key: PAYLOAD }]);
      });

      it('keeps its env when its image is there, a sandbox that can be created again or deleted', async () => {
        const { compute, sent } = setup({
          ...BUCKET,
          GetMicrovmImageVersionCommand: () => ({ state: 'FAILED', stateReason: 'bad' }),
        });

        await expect(create(compute)).rejects.toThrow('failed to build');

        expect(written(sent)).toBeDefined();
        expect(deleted(sent)).toEqual([]);
      });
    });

    describe('putSecret', () => {
      it('keeps the env and the others, replaces its own, and removes one put as null, over what it read', async () => {
        // S3's payload, as last written.
        let file = JSON.stringify({ env: { A: 'b' }, secrets: { KEEP: '1', TOKEN: 'old', GONE: 'x' } });
        const { compute, sent } = setup({
          GetObjectCommand: () => ({ Body: { transformToString: async () => file }, ETag: '"e1"' }),
          PutObjectCommand: ({ Key, Body }) => {
            if (Key === PAYLOAD) file = Body as string;
            return {};
          },
        });
        await create(compute);

        await compute.putSecret('TOKEN', 'new');
        await compute.putSecret('GONE', null);

        expect(JSON.parse(file)).toEqual({ env: { A: 'b' }, secrets: { KEEP: '1', TOKEN: 'new' } });
        expect(written(sent)).toMatchObject({ Key: PAYLOAD, IfMatch: '"e1"' });
      });

      it('writes only where there is still none, when there was none', async () => {
        const { compute, sent } = setup();

        await create(compute);

        expect(written(sent)).toMatchObject({ IfNoneMatch: '*' });
        expect(written(sent)).not.toHaveProperty('IfMatch');
      });

      it('reads again and writes again when another write came first', async () => {
        const reads = [
          stored({ env: {}, secrets: { A: '1' } }),
          stored({ env: {}, secrets: { A: '1', B: '2' } }, '"e2"'),
        ];
        const writes = [
          Object.assign(new Error('changed'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }),
        ];
        const { compute, sent } = setup();
        await create(compute);
        compute['payload$'].next(undefined);
        const send = compute['s3'].send.bind(compute['s3']);
        compute['s3'].send = (async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (command.constructor.name === 'GetObjectCommand') {
            sent.push({ name: 'GetObjectCommand', input: command.input });
            return reads.shift();
          }
          if (command.constructor.name === 'PutObjectCommand') {
            sent.push({ name: 'PutObjectCommand', input: command.input });
            const error = writes.shift();
            if (error) throw error;
            return {};
          }
          return send(command as never);
        }) as typeof send;

        await compute.putSecret('TOKEN', 'abc');

        expect(JSON.parse(written(sent)!.Body as string).secrets).toEqual({ A: '1', B: '2', TOKEN: 'abc' });
        expect(written(sent)).toMatchObject({ IfMatch: '"e2"' });
      });

      it('tags what it writes with its meta, under the meta prefix, and with no tags without', async () => {
        const { compute, sent } = setup();
        await create(compute);

        await compute.putSecret('TOKEN', 'abc', { meta: { sub: 'github:1', by: 'a b' } });
        expect([...new URLSearchParams(written(sent)!.Tagging as string)]).toEqual([
          ['run.rowdy.meta.sub', 'github:1'],
          ['run.rowdy.meta.by', 'a b'],
        ]);

        await compute.putSecret('TOKEN', 'def', { meta: {} });
        expect(written(sent)).not.toHaveProperty('Tagging');
      });

      it('refuses one that would take its payload past what a run hook takes, writing nothing', async () => {
        const { compute, sent } = setup();
        await create(compute);
        const before = sent.length;

        await expect(compute.putSecret('BIG', 'x'.repeat(12_288))).rejects.toThrow(
          /at most 16384 bytes as base64 JSON/
        );
        expect(names(sent.slice(before))).not.toContain('PutObjectCommand');
      });

      it.each(['1TOKEN', 'MY-TOKEN', 'A B', '', '__proto__'])('refuses %p, which is no variable name', async (name) => {
        const { compute, sent } = setup();
        await create(compute);
        const before = sent.length;

        await expect(compute.putSecret(name, 'abc')).rejects.toBeInstanceOf(SandboxError);
        expect(names(sent.slice(before))).not.toContain('PutObjectCommand');
      });
    });

    describe('listSecrets and the payload it reads', () => {
      it('lists the names of what create and putSecret wrote, without reading it again', async () => {
        // S3's payload, as last written.
        let file: string | undefined;
        const { compute, sent } = setup({
          GetObjectCommand: () =>
            file === undefined
              ? Promise.reject(missing('NoSuchKey'))
              : { Body: { transformToString: async () => file }, ETag: '"e1"' },
          PutObjectCommand: ({ Key, Body }) => {
            if (Key === PAYLOAD) file = Body as string;
            return {};
          },
        });
        await create(compute);
        await compute.putSecret('TOKEN', 'abc');
        await compute.putSecret('LATER', 'x');
        const reads = names(sent).filter((name) => name === 'GetObjectCommand').length;

        await expect(compute.listSecrets()).resolves.toEqual(['TOKEN', 'LATER']);
        expect(names(sent).filter((name) => name === 'GetObjectCommand')).toHaveLength(reads);
      });

      it('reads it from S3 once for a handle that wrote nothing', async () => {
        const { compute, sent } = setup();
        await create(compute);
        compute['payload$'].next(undefined);
        const send = compute['s3'].send.bind(compute['s3']);
        compute['s3'].send = (async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (command.constructor.name === 'ListBucketsCommand') return { Buckets: [{ Name: 'rowdy-sandboxes-a' }] };
          if (command.constructor.name === 'GetBucketTaggingCommand')
            return { TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] };
          if (command.constructor.name === 'GetObjectCommand') {
            sent.push({ name: 'GetObjectCommand', input: command.input });
            return stored({ env: { A: 'b' }, secrets: { TOKEN: 'line\nbreak' } });
          }
          return send(command as never);
        }) as typeof send;
        const before = sent.length;

        await expect(compute.listSecrets()).resolves.toEqual(['TOKEN']);
        await expect(compute.listSecrets()).resolves.toEqual(['TOKEN']);
        expect(sent.slice(before).filter(({ input }) => input.Key === PAYLOAD)).toHaveLength(1);
      });

      it('is none without a sandbox bucket, and makes none', async () => {
        const { compute, sent } = setup();
        await create(compute);
        compute['payload$'].next(undefined);
        const before = sent.length;

        await expect(compute.listSecrets()).resolves.toEqual([]);
        expect(names(sent.slice(before))).toEqual(['ListBucketsCommand']);
      });
    });
  });

  describe('payload spans', () => {
    const spans = new InMemorySpanExporter();
    beforeAll(() =>
      CdkInstrumentation.create({
        tracerProvider: new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }),
      })
    );
    afterAll(() => CdkInstrumentation.create({ tracerProvider: new BasicTracerProvider() }));
    beforeEach(() => spans.reset());
    const counted = async (name: string) => {
      await new Promise(setImmediate);
      return spans
        .getFinishedSpans()
        .filter((span) => span.name === name)
        .map(({ attributes }) => [attributes['rowdy.payload.env.count'], attributes['rowdy.payload.secrets.count']]);
    };

    it('counts the env and secrets it writes and starts its VM with, never their values', async () => {
      // S3's payload, as last written.
      let file = JSON.stringify({ secrets: { TOKEN: 'hunter2', OTHER: 'x' } });
      const { compute } = setup({
        // The sandbox's bucket, there already, as a fresh read finds it.
        ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-a' }] }),
        GetBucketTaggingCommand: () => ({ TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] }),
        GetObjectCommand: () => ({ Body: { transformToString: async () => file }, ETag: '"e1"' }),
        PutObjectCommand: ({ Key, Body }) => {
          if (`${Key}`.endsWith('/payload.json')) file = Body as string;
          return {};
        },
      });

      await create(compute);

      expect(await counted('MicrovmCompute.writePayload')).toEqual([[1, 2]]);
      expect(await counted('MicrovmCompute.runVM')).toEqual([[1, 2]]);
      expect(JSON.stringify(spans.getFinishedSpans().map(({ attributes }) => attributes))).not.toContain('hunter2');
    });

    it('counts what putSecret writes', async () => {
      // S3's payload, as last written.
      let file: string | undefined;
      const { compute } = setup({
        GetObjectCommand: () =>
          file === undefined
            ? Promise.reject(missing('NoSuchKey'))
            : { Body: { transformToString: async () => file }, ETag: '"e1"' },
        PutObjectCommand: ({ Key, Body }) => {
          if (`${Key}`.endsWith('/payload.json')) file = Body as string;
          return {};
        },
      });
      await create(compute);
      spans.reset();

      await compute.putSecret('TOKEN', 'abc');

      expect(await counted('MicrovmCompute.writePayload')).toEqual([[1, 1]]);
    });
  });

  describe('bucket', () => {
    it('creates one with a random name and the owner tag', async () => {
      const { compute, sent } = setup();

      await create(compute);

      const { Bucket, CreateBucketConfiguration } = input(sent, 'CreateBucketCommand');
      expect(Bucket).toMatch(/^rowdy-sandboxes-[0-9a-f]{16}$/);
      expect(CreateBucketConfiguration).toEqual({ Tags: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] });
    });

    it('recovers an existing one by its tag', async () => {
      const { compute, sent } = setup({
        ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-a' }, { Name: 'rowdy-sandboxes-b' }] }),
        GetBucketTaggingCommand: ({ Bucket }) => {
          if (Bucket === 'rowdy-sandboxes-a') throw missing('NoSuchTagSet');
          return { TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] };
        },
      });

      await create(compute);

      expect(names(sent)).not.toContain('CreateBucketCommand');
      expect(sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.endsWith('.zip'))!.input).toMatchObject(
        { Bucket: 'rowdy-sandboxes-b' }
      );
    });

    it('takes the first by name when several match', async () => {
      const { compute, sent } = setup({
        ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-b' }, { Name: 'rowdy-sandboxes-a' }] }),
        GetBucketTaggingCommand: () => ({ TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] }),
      });

      await create(compute);

      expect(sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.endsWith('.zip'))!.input).toMatchObject(
        { Bucket: 'rowdy-sandboxes-a' }
      );
    });

    it('ignores a bucket owned by something else', async () => {
      const { compute, sent } = setup({
        ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-other' }] }),
        GetBucketTaggingCommand: () => ({ TagSet: [{ Key: 'rowdy:owner', Value: 'other' }] }),
      });

      await create(compute);

      expect(names(sent)).toContain('CreateBucketCommand');
    });

    it('looks only in this region', async () => {
      const { compute, sent } = setup();

      await create(compute);

      expect(input(sent, 'ListBucketsCommand')).toEqual({ Prefix: 'rowdy-sandboxes-', BucketRegion: 'us-east-1' });
    });
  });

  describe('output', () => {
    const cmdId = (sandbox = 'sandbox-box') =>
      CmdId.stringify({ sandbox, day: '2026/11/12', version: '1.0', vm: 'microvm-11111111', exec: '66666666' });

    it("reads the stream its cmdId names, in the image's log group", async () => {
      const { compute } = setup({
        GetMicrovmImageCommand: () => ({ latestActiveImageVersion: '1.0' }),
        GetMicrovmImageVersionCommand: () => ({
          logging: { cloudWatch: { logGroup: '/aws/lambda-microvms/sandbox-box' } },
        }),
      });
      compute['image'].withArn(IMAGE_ARN);
      const logs = jest.spyOn(CloudWatchLogsClient.prototype, 'send').mockResolvedValue({ events: [] } as never);

      await compute.output(cmdId());

      expect((logs.mock.calls[0]![0] as { input: unknown }).input).toMatchObject({
        logGroupIdentifier: 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda-microvms/sandbox-box',
        logStreamNamePrefix: '2026/11/12[1.0]microvm-11111111',
        filterPattern: '"rowdy.exec" "66666666"',
      });
    });

    it("refuses another sandbox's cmdId, before reaching AWS", async () => {
      const { compute, sent } = setup();
      compute['image'].withArn(IMAGE_ARN);

      await expect(compute.output(cmdId('sandbox-other'))).rejects.toThrow('Not a command in this sandbox.');
      expect(sent).toEqual([]);
    });
  });

  describe('lookup', () => {
    it('connects to a sandbox', async () => {
      const { compute } = setup({ ListTagsCommand: () => ({ Tags: { 'run.rowdy.aws': 'microvm' } }) });

      await compute.lookup('sandbox-box', new AbortController().signal);

      expect(compute.sandboxId).toBe('sandbox-box');
    });

    it("finds a sandbox by its name, at the ARN of the caller's own account and region", async () => {
      const { compute, sent } = setup({ ListTagsCommand: () => ({ Tags: { 'run.rowdy.aws': 'microvm' } }) });

      await compute.lookup('sandbox-box', new AbortController().signal);

      expect(input(sent, 'ListTagsCommand')).toEqual({ Resource: IMAGE_ARN });
      expect(compute['imageArn']).toBe(IMAGE_ARN);
    });

    it('refuses an image that is not one', async () => {
      const { compute } = setup({ ListTagsCommand: () => ({ Tags: {} }) });

      await expect(compute.lookup('sandbox-box', new AbortController().signal)).rejects.toThrow(
        'Not a sandbox: sandbox-box'
      );
    });

    it('connects to a sandbox by its name', async () => {
      const Tags = { 'run.rowdy.aws': 'microvm', 'run.rowdy.meta.sub': 'github:1', 'run.rowdy.meta.x': 'y' };
      const { compute } = setup({ ListTagsCommand: () => ({ Tags }) });

      await expect(compute.lookup('sandbox-box', new AbortController().signal)).resolves.toBe(compute);
    });

    it("finds a sandbox whoever's it is: whose it is, rowdy says, by its meta", async () => {
      const Tags = { 'run.rowdy.aws': 'microvm', 'run.rowdy.meta.sub': 'github:1' };
      const { compute } = setup({ ListTagsCommand: () => ({ Tags }) });

      await expect(compute.lookup('sandbox-box', new AbortController().signal)).resolves.toBe(compute);
    });
  });

  it('has no sandbox before create', () => {
    expect(() => setup().compute.sandboxId).toThrow('Sandbox has no image');
  });

  describe('exec', () => {
    const STARTED = new Date('2026-11-06T12:00:00Z');
    const EVENT = { cmd: 'echo', args: ['hi'] };
    const CMD = 'cmd-1';

    const frame = (stream: number, payload: string): Buffer => execFrame(stream, Buffer.from(payload));
    const exit = (code = 0): Buffer => frame(EXEC_STREAM.EXIT, JSON.stringify({ code }));

    const body = (chunks: Uint8Array[]): Response =>
      new Response(
        new ReadableStream({
          start: (controller) => {
            chunks.forEach((chunk) => controller.enqueue(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { [EXEC_ID_HEADER]: CMD } }
      );

    const running = (
      handlers: Record<string, Handler> = {},
      chunks: Uint8Array[] = [exit()]
    ): ReturnType<typeof setup> & { fetch: jest.SpyInstance } => {
      const fetch = jest.spyOn(global, 'fetch').mockImplementation(async () => body(chunks));
      const built = setup({
        GetMicrovmImageCommand: () => ({ latestActiveImageVersion: '1.0', tags: { 'run.rowdy.timeout': '600' } }),
        ListMicrovmsCommand: () => ({ items: [] }),
        GetMicrovmImageVersionCommand: () => ({
          buildRoleArn: ROLE_ARN,
          logging: { cloudWatch: { logGroup: '/aws/lambda-microvms/sandbox' } },
        }),
        RunMicrovmCommand: () => ({ microvmId: 'mvm-1' }),
        GetMicrovmCommand: () => ({
          microvmId: 'mvm-1',
          state: 'RUNNING',
          endpoint: 'vm.example',
          imageVersion: '1.0',
          startedAt: STARTED,
        }),
        CreateMicrovmAuthTokenCommand: () => ({ authToken: { 'X-aws-proxy-auth': 'token' } }),
        ...handlers,
      });
      built.compute['image'].withArn(IMAGE_ARN);
      return { ...built, fetch };
    };

    const run = async (compute: MicrovmCompute): Promise<ExecFinished> => {
      const controller = new AbortController();
      return compute
        .exec(EVENT, controller.signal)
        .then((exec) => exec.wait())
        .finally(() => controller.abort());
    };

    it('starts nothing for a signal that has already aborted', async () => {
      const { compute, fetch } = running();
      const controller = new AbortController();
      controller.abort(new Error('gone'));

      await expect(compute.exec(EVENT, controller.signal)).rejects.toThrow('gone');

      expect(fetch).not.toHaveBeenCalled();
      expect(compute['commands'].size).toBe(0);
    });

    it('brings back stdout, stderr and the exit code', async () => {
      const { compute } = running({}, [
        frame(EXEC_STREAM.STDOUT, 'hello world\n'),
        frame(EXEC_STREAM.STDERR, 'oops\n'),
        exit(3),
      ]);

      const done = await run(compute);

      expect(done.exitCode).toBe(3);
      expect(CmdId.parse(done.cmdId, 'sandbox-box')).toEqual({
        sandbox: 'sandbox-box',
        day: STARTED.toISOString().slice(0, 10).replace(/-/g, '/'),
        version: '1.0',
        vm: 'mvm-1',
        exec: CMD,
      });
      await expect(done.stdout()).resolves.toBe('hello world\n');
      await expect(done.stderr()).resolves.toBe('oops\n');
    });

    it('reassembles a frame split across chunks', async () => {
      const whole = Buffer.concat([frame(EXEC_STREAM.STDOUT, 'hello'), exit()]);
      const { compute } = running({}, [whole.subarray(0, 3), whole.subarray(3, 10), whole.subarray(10)]);

      await expect((await run(compute)).stdout()).resolves.toBe('hello');
    });

    it('rejects when the connection drops before the exit', async () => {
      const { compute } = running({}, [frame(EXEC_STREAM.STDOUT, 'partial')]);

      await expect(run(compute)).rejects.toThrow('Command ended without an exit');
    });

    it('starts a VM from the image, suspending after its timeout and resumable for its lifetime', async () => {
      const { compute, sent } = running();

      await run(compute);

      expect(input(sent, 'RunMicrovmCommand')).toMatchObject({
        imageIdentifier: IMAGE_ARN,
        imageVersion: '1.0',
        executionRoleArn: ROLE_ARN,
        maximumDurationInSeconds: 28_800,
        idlePolicy: { maxIdleDurationSeconds: 600, suspendedDurationSeconds: 28_800, autoResumeEnabled: true },
        ingressNetworkConnectors: [expect.stringContaining('HTTP_INGRESS')],
        egressNetworkConnectors: [expect.stringContaining('INTERNET_EGRESS')],
      });
    });

    it('uses a live VM rather than starting another', async () => {
      const { compute, sent } = running({
        ListMicrovmsCommand: () => ({ items: [{ microvmId: 'mvm-1', state: 'RUNNING' }] }),
      });

      await run(compute);

      expect(names(sent)).not.toContain('RunMicrovmCommand');
    });

    it('starts a VM when the only one is ending', async () => {
      const { compute, sent } = running({
        ListMicrovmsCommand: () => ({ items: [{ microvmId: 'old', state: 'TERMINATED' }] }),
      });

      await run(compute);

      expect(names(sent)).toContain('RunMicrovmCommand');
    });

    describe('files', () => {
      const { signal } = new AbortController();
      const answering = (status: number, body?: string | Uint8Array) => {
        const built = running();
        built.fetch.mockImplementation(async () => new Response(body ?? null, { status }));
        return built;
      };
      const called = (fetch: jest.SpyInstance) => {
        const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
        return { url: new globalThis.URL(url), init };
      };

      it('writes a file with PUT, its path and mode in the query', async () => {
        const { compute, fetch } = answering(204);
        const content = Buffer.from([0, 255]);

        await compute.writeFile('app/run.sh', content, 0o755, signal);

        const { url, init } = called(fetch);
        expect(url.host).toBe('vm.example');
        expect(url.pathname).toBe(FILES_PATH);
        expect(Object.fromEntries(url.searchParams)).toEqual({ path: 'app/run.sh', mode: '755' });
        expect(init).toMatchObject({ method: 'PUT', body: content, signal });
        expect(init.headers).toMatchObject({ 'X-aws-proxy-auth': 'token', 'X-aws-proxy-port': `${HOOKS_PORT}` });
      });

      it('reads a file, or null when it is not there', async () => {
        const found = answering(200, new Uint8Array([1, 2, 3]));
        await expect(found.compute.readFile('a', {}, signal)).resolves.toEqual(Buffer.from([1, 2, 3]));
        expect(called(found.fetch).init.headers).not.toHaveProperty('range');

        jest.restoreAllMocks();
        const missing = answering(404);
        await expect(missing.compute.readFile('a', {}, signal)).resolves.toBeNull();
      });

      it.each([
        [{ offset: 2, length: 3 }, 'bytes=2-4'],
        [{ offset: 7 }, 'bytes=7-'],
        [{ length: 4 }, 'bytes=0-3'],
      ])('asks for only %j, as %s', async (range, header) => {
        const { compute, fetch } = answering(206, new Uint8Array([2, 3, 4]));

        await expect(compute.readFile('a', range, signal)).resolves.toEqual(Buffer.from([2, 3, 4]));
        expect(called(fetch).init.headers).toMatchObject({ range: header, 'X-aws-proxy-auth': 'token' });
      });

      it('cuts the range itself from a runtime that sent the whole file', async () => {
        const { compute } = answering(200, new Uint8Array([0, 1, 2, 3, 4, 5]));

        await expect(compute.readFile('a', { offset: 2, length: 3 }, signal)).resolves.toEqual(Buffer.from([2, 3, 4]));
      });

      it('reads no bytes from past the end', async () => {
        const { compute } = answering(416);

        await expect(compute.readFile('a', { offset: 10 }, signal)).resolves.toEqual(Buffer.alloc(0));
      });

      it('makes a directory with POST', async () => {
        const { compute, fetch } = answering(204);

        await compute.mkDir('/data/cache', signal);

        const { url, init } = called(fetch);
        expect(Object.fromEntries(url.searchParams)).toEqual({ path: '/data/cache' });
        expect(init.method).toBe('POST');
      });

      it.each([
        ['writing', (compute: MicrovmCompute) => compute.writeFile('f', Buffer.from('x'), undefined, signal)],
        ['reading', (compute: MicrovmCompute) => compute.readFile('f', {}, signal)],
        ['making', (compute: MicrovmCompute) => compute.mkDir('f', signal)],
      ])('says why %s failed', async (_, call) => {
        const { compute } = answering(500, 'EACCES: permission denied');

        await expect(call(compute)).rejects.toThrow('EACCES: permission denied');
      });

      it('starts the VM like a command would', async () => {
        const { compute, sent } = answering(204);

        await compute.mkDir('d', signal);

        expect(sent.map(({ name }) => name)).toContain('RunMicrovmCommand');
      });
    });

    describe("the hooks port's token", () => {
      const { signal } = new AbortController();
      const tokens = (sent: Sent[]): Sent[] => sent.filter(({ name }) => name === 'CreateMicrovmAuthTokenCommand');
      const mkDir = (compute: MicrovmCompute): Promise<void> => compute.mkDir('d', signal);
      const answering = (...statuses: number[]) => {
        const built = running();
        built.fetch.mockImplementation(async () => new Response(null, { status: statuses.shift() ?? 204 }));
        return built;
      };

      it('is asked for once, for an hour, and replayed to each request', async () => {
        const { compute, sent, fetch } = answering();

        await mkDir(compute);
        await mkDir(compute);
        await mkDir(compute);

        expect(tokens(sent).map(({ input }) => input)).toEqual([
          { microvmIdentifier: 'mvm-1', expirationInMinutes: 60, allowedPorts: [{ port: HOOKS_PORT }] },
        ]);
        expect(fetch).toHaveBeenCalledTimes(3);
      });

      it('is asked for again once half its life is gone', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
          const { compute, sent } = answering();

          await mkDir(compute);
          await jest.advanceTimersByTimeAsync(29 * 60_000);
          await mkDir(compute);
          expect(tokens(sent)).toHaveLength(1);

          await jest.advanceTimersByTimeAsync(2 * 60_000);
          await mkDir(compute);
          expect(tokens(sent)).toHaveLength(2);
        } finally {
          jest.useRealTimers();
        }
      });

      it('is asked for again after a failed ask', async () => {
        const { compute, sent } = running({
          CreateMicrovmAuthTokenCommand: jest
            .fn()
            .mockRejectedValueOnce(missing('ThrottlingException'))
            .mockResolvedValue({ authToken: { 'X-aws-proxy-auth': 'token' } }),
        });

        await expect(mkDir(compute)).rejects.toThrow('missing');
        await mkDir(compute).catch(() => undefined);

        expect(tokens(sent)).toHaveLength(2);
      });

      it('is asked for again after AWS refuses it', async () => {
        const { compute, sent } = answering(403, 204, 204);

        await mkDir(compute).catch(() => undefined);
        await mkDir(compute);
        await mkDir(compute);

        expect(tokens(sent)).toHaveLength(2);
      });
    });

    describe('url', () => {
      const { signal } = new AbortController();

      it('never logs its token, at any level', async () => {
        const lines: string[] = [];
        CdkInstrumentation.create({
          loggerProvider: Logger.to({ write: (line: string): number => lines.push(line) }, 'trace'),
          logLevel: 'trace',
        });
        try {
          const { compute } = running({
            CreateMicrovmAuthTokenCommand: () => ({ authToken: { 'X-aws-proxy-auth': 'sekrit-token-1' } }),
          });

          const url = await compute.url(undefined, 30, signal);

          expect(url.headers['X-aws-proxy-auth']).toBe('sekrit-token-1');
          expect(lines.join('')).toContain('MicrovmCompute.url Completed');
          expect(lines.join('')).not.toContain('sekrit-token-1');
          // Redacted, not only masked: @Redact is the guarantee.
          expect(lines.join('')).toContain('[redacted]');
        } finally {
          CdkInstrumentation.create({ loggerProvider: 'stderr', logLevel: 'info' });
        }
      });

      it("gives the VM's endpoint and a token for the one port", async () => {
        const { compute, sent } = running();
        const before = Date.now();

        const url = await compute.url(3000, 30, signal);

        expect(input(sent, 'CreateMicrovmAuthTokenCommand')).toEqual({
          microvmIdentifier: 'mvm-1',
          expirationInMinutes: 30,
          allowedPorts: [{ port: 3000 }],
        });
        expect(url).toEqual({
          url: 'https://vm.example',
          headers: { 'X-aws-proxy-auth': 'token', 'X-aws-proxy-port': '3000' },
          expiresAt: expect.any(Date),
        });
        expect(url.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * 60_000);
      });

      it('starts the VM like a command would', async () => {
        const { compute, sent } = running();

        await compute.url(8080, 60, signal);

        expect(sent.map(({ name }) => name)).toContain('RunMicrovmCommand');
      });

      it("is rowdy's own port without one", async () => {
        const { compute, sent } = running();

        const url = await compute.url(undefined, 60, signal);

        expect(input(sent, 'CreateMicrovmAuthTokenCommand')).toMatchObject({ allowedPorts: [{ port: HOOKS_PORT }] });
        expect(url.headers['X-aws-proxy-port']).toBe(`${HOOKS_PORT}`);
      });

      it.each([0, 65536, 80.5])('refuses port %p, before reaching AWS', async (port) => {
        const { compute, sent } = running();

        await expect(compute.url(port, 60, signal)).rejects.toThrow(`Not a port this sandbox can serve: ${port}`);
        expect(sent).toEqual([]);
      });

      it.each([
        [0, 1],
        [-1, 1],
        [-Infinity, 1],
        [0.5, 1],
        [61, 60],
        [1440, 60],
        [Infinity, 60],
        [NaN, 60],
        ['5', 60],
      ])('holds a token asked for %p minutes to %p', async (expiresIn, minutes) => {
        const { compute, sent } = running();

        const url = await compute.url(8080, expiresIn as number, signal);

        expect(input(sent, 'CreateMicrovmAuthTokenCommand')).toMatchObject({ expirationInMinutes: minutes });
        expect(Math.round((url.expiresAt.getTime() - Date.now()) / 60_000)).toBe(minutes);
      });

      it('rounds a token up to a whole minute, and says when it stops working', async () => {
        const { compute, sent } = running();

        const url = await compute.url(3000, 29.5, signal);

        expect(input(sent, 'CreateMicrovmAuthTokenCommand')).toMatchObject({ expirationInMinutes: 30 });
        expect(Math.round((url.expiresAt.getTime() - Date.now()) / 60_000)).toBe(30);
      });
    });

    it('starts one VM for two first commands at once, across handles', async () => {
      const first = running();
      const second = running();

      await Promise.all([run(first.compute), run(second.compute)]);

      const started = [...first.sent, ...second.sent].filter(({ name }) => name === 'RunMicrovmCommand');
      expect(started).toHaveLength(1);
    });

    it('looks again for a VM once a start has settled', async () => {
      const { compute, sent } = running();

      await run(compute);
      await run(compute);

      expect(sent.filter(({ name }) => name === 'ListMicrovmsCommand')).toHaveLength(2);
    });

    it('lets a failed start be tried again', async () => {
      const failing = running({ RunMicrovmCommand: () => Promise.reject(new Error('capacity')) });
      await expect(run(failing.compute)).rejects.toThrow('capacity');

      const { compute, sent } = running();
      await run(compute);

      expect(sent.filter(({ name }) => name === 'RunMicrovmCommand')).toHaveLength(1);
    });

    it('waits for a new VM to run', async () => {
      const states = ['PENDING', 'RUNNING'];
      const { compute, sent } = running({
        GetMicrovmCommand: () => ({
          microvmId: 'mvm-1',
          state: states.shift(),
          endpoint: 'vm.example',
          imageVersion: '1.0',
          startedAt: STARTED,
        }),
      });

      await run(compute);

      expect(names(sent).filter((name) => name === 'GetMicrovmCommand')).toHaveLength(2);
    });

    it('rejects when the VM never runs', async () => {
      const { compute } = running({
        GetMicrovmCommand: () => ({ state: 'TERMINATED', stateReason: 'capacity' }),
      });

      await expect(run(compute)).rejects.toThrow('stopped: capacity');
    });

    it('posts the event to rowdy, with a token for its port only', async () => {
      const { compute, sent, fetch } = running();

      await run(compute);

      expect(input(sent, 'CreateMicrovmAuthTokenCommand')).toMatchObject({ allowedPorts: [{ port: HOOKS_PORT }] });
      expect(fetch).toHaveBeenCalledWith(`https://vm.example${EXEC_PATH}`, {
        method: 'POST',
        headers: { 'X-aws-proxy-auth': 'token', 'X-aws-proxy-port': `${HOOKS_PORT}` },
        body: JSON.stringify({ apiVersion: 'rowdy.run/v1alpha1', kind: 'Exec', spec: EVENT }),
        signal: expect.any(AbortSignal),
      });
    });

    it('rejects when rowdy refuses the command', async () => {
      const { compute, fetch } = running();
      fetch.mockResolvedValue(new Response('', { status: 400 }));

      await expect(run(compute)).rejects.toThrow('Command refused: 400');
    });

    it('hangs up when unsubscribed, leaving the command running', async () => {
      const { compute, fetch } = running({}, [frame(EXEC_STREAM.STDOUT, 'a'), exit()]);

      await run(compute);

      expect((fetch.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(true);
    });

    it('needs a sandbox', async () => {
      await expect(setup().compute.exec(EVENT, new AbortController().signal)).rejects.toThrow('Sandbox has no image');
    });

    describe('status', () => {
      const status = (compute: MicrovmCompute) => compute.metadata();

      it.each([
        [{ state: 'CREATING' }, { status: 'pending' }],
        [{ state: 'UPDATING', latestActiveImageVersion: '1.0' }, { status: 'pending' }],
        [{ state: 'CREATED', latestActiveImageVersion: '1.0' }, { status: 'stopped' }],
        [{ state: 'UPDATED', latestActiveImageVersion: '2.0' }, { status: 'stopped' }],
      ])('makes an image %j with no VM into %j', async (image, expected) => {
        const { compute } = running({ GetMicrovmImageCommand: () => image });

        expect(await status(compute)).toMatchObject(expected);
      });

      it.each([
        ['RUNNING', 'running'],
        ['SUSPENDING', 'suspended'],
        ['SUSPENDED', 'suspended'],
      ])('says a %s VM is %s', async (state, expected) => {
        const { compute } = running({
          GetMicrovmImageCommand: () => ({ state: 'CREATED', latestActiveImageVersion: '1.0' }),
          ListMicrovmsCommand: () => ({
            items: [
              { microvmId: 'old', state: 'TERMINATED', startedAt: new Date(0) },
              { microvmId: 'a', state, startedAt: STARTED },
            ],
          }),
        });

        expect(await status(compute)).toEqual({
          name: 'sandbox-box',
          runtime: 'aws.microvm',
          meta: {},
          status: expected,
          startedAt: STARTED,
          expiresAt: new Date(STARTED.getTime() + 28_800_000),
        });
      });

      it("says its memory and timeout from the image's tags", async () => {
        const { compute } = running({
          GetMicrovmImageCommand: () => ({
            state: 'CREATED',
            latestActiveImageVersion: '1.0',
            tags: { 'run.rowdy.memory': '2048', 'run.rowdy.timeout': '600' },
          }),
        });

        expect(await status(compute)).toMatchObject({ memory: 2048, timeout: 600_000 });
      });

      it('says no memory for an image from before it was tagged', async () => {
        const { compute } = running();

        expect(await status(compute)).toMatchObject({ memory: undefined, timeout: 600_000 });
      });

      it("says its meta from the image's tags", async () => {
        const { compute } = running({
          GetMicrovmImageCommand: () => ({
            state: 'CREATED',
            latestActiveImageVersion: '1.0',
            tags: { 'run.rowdy.meta.sub': 'github:1', 'run.rowdy.timeout': '600' },
          }),
        });

        expect(await status(compute)).toMatchObject({ meta: { sub: 'github:1' } });
      });

      it('says why a build failed', async () => {
        const { compute, sent } = running({
          GetMicrovmImageCommand: () => ({ state: 'CREATE_FAILED', latestFailedImageVersion: '1.0' }),
          GetMicrovmImageVersionCommand: () => ({ state: 'FAILED', stateReason: 'ready hook timed out' }),
        });

        expect(await status(compute)).toMatchObject({ status: 'failed', reason: 'ready hook timed out' });
        expect(input(sent, 'GetMicrovmImageVersionCommand')).toEqual({
          imageIdentifier: IMAGE_ARN,
          imageVersion: '1.0',
        });
      });
    });

    describe('before its build is done', () => {
      it.each([
        ['CREATING', 'still building'],
        ['CREATE_FAILED', 'failed to build'],
      ])('refuses a command on an image that is %s', async (state, message) => {
        const { compute, sent } = running({ GetMicrovmImageCommand: () => ({ state }) });

        await expect(compute.exec(EVENT, new AbortController().signal)).rejects.toThrow(message);
        expect(names(sent)).not.toContain('RunMicrovmCommand');
      });
    });

    describe('delete', () => {
      const ZIP = `s3://rowdy-sandboxes-abc/sandbox-box/${IMAGE_URI}.zip`;
      const ROWDY_ROLE = 'arn:aws:iam::123456789012:role/scaffoldly+sandbox@sandbox-box.rowdy.run';
      const deleting = (handlers: Record<string, Handler> = {}): ReturnType<typeof running> =>
        running({
          ListMicrovmsCommand: () => ({ items: [{ microvmId: 'a', state: 'RUNNING' }] }),
          TerminateMicrovmCommand: () => ({}),
          GetMicrovmCommand: () => ({ state: 'TERMINATED' }),
          GetMicrovmImageVersionCommand: () => ({
            buildRoleArn: ROWDY_ROLE,
            codeArtifact: { uri: ZIP },
            logging: { cloudWatch: { logGroup: '/aws/lambda-microvms/sandbox-box' } },
          }),
          DeleteRolePolicyCommand: () => ({}),
          DeleteRoleCommand: () => ({}),
          DeleteObjectCommand: () => ({}),
          DeleteLogGroupCommand: () => ({}),
          DeleteMicrovmImageCommand: () => ({}),
          ...handlers,
        });
      const remove = (compute: MicrovmCompute): Promise<MicrovmCompute> => compute.delete();
      const deletes = (sent: Sent[]): string[] =>
        names(sent).filter((name) => name.startsWith('Delete') || name === 'TerminateMicrovmCommand');

      it('stops it, then removes its role, zip and log group, and its image last', async () => {
        const { compute, sent } = deleting();

        await expect(remove(compute)).resolves.toBe(compute);

        expect(deletes(sent)).toEqual([
          'TerminateMicrovmCommand',
          'DeleteRolePolicyCommand',
          'DeleteRoleCommand',
          'DeleteObjectCommand',
          'DeleteLogGroupCommand',
          'DeleteMicrovmImageCommand',
        ]);
        expect(input(sent, 'DeleteRolePolicyCommand')).toEqual({
          RoleName: 'scaffoldly+sandbox@sandbox-box.rowdy.run',
          PolicyName: 'RowdyPolicy',
        });
        expect(input(sent, 'DeleteObjectCommand')).toEqual({
          Bucket: 'rowdy-sandboxes-abc',
          Key: `sandbox-box/${IMAGE_URI}.zip`,
        });
        expect(input(sent, 'DeleteLogGroupCommand')).toEqual({ logGroupName: '/aws/lambda-microvms/sandbox-box' });
        expect(input(sent, 'DeleteMicrovmImageCommand')).toEqual({ imageIdentifier: IMAGE_ARN });
      });

      it('removes its env and secrets, while its image is still there to repeat the delete', async () => {
        const { compute, sent } = deleting({
          ListBucketsCommand: () => ({ Buckets: [{ Name: 'rowdy-sandboxes-abc' }] }),
          GetBucketTaggingCommand: () => ({ TagSet: [{ Key: 'rowdy:owner', Value: 'rowdy-sandboxes' }] }),
        });

        await remove(compute);

        const payload = sent.findIndex(
          ({ name, input }) => name === 'DeleteObjectCommand' && input.Key === 'sandbox-box/payload.json'
        );
        expect(sent[payload]?.input).toEqual({ Bucket: 'rowdy-sandboxes-abc', Key: 'sandbox-box/payload.json' });
        expect(payload).toBeGreaterThan(names(sent).indexOf('TerminateMicrovmCommand'));
        expect(payload).toBeLessThan(names(sent).indexOf('DeleteMicrovmImageCommand'));
      });

      it('waits for its VMs to finish terminating before the image goes', async () => {
        const refusals = [
          Object.assign(new Error('Cannot delete microvm image with running microvms.'), {
            name: 'ValidationException',
          }),
        ];
        const { compute, sent } = deleting({
          DeleteMicrovmImageCommand: () => (refusals.length ? Promise.reject(refusals.shift()) : {}),
        });

        await expect(remove(compute)).resolves.toBe(compute);
        expect(names(sent).filter((name) => name === 'DeleteMicrovmImageCommand')).toHaveLength(2);
      });

      it('asks AWS for nothing a create does', async () => {
        const { compute, sent } = deleting();

        await remove(compute);

        [
          'CreateLogGroupCommand',
          'GetCallerIdentityCommand',
          'CreateRoleCommand',
          'ListManagedMicrovmImagesCommand',
        ].forEach((name) => expect(names(sent)).not.toContain(name));
      });

      it("leaves a role, bucket or log group rowdy didn't make", async () => {
        const { compute, sent } = deleting({
          GetMicrovmImageVersionCommand: () => ({
            buildRoleArn: 'arn:aws:iam::123456789012:role/admin',
            codeArtifact: { uri: 's3://someone-elses/key.zip' },
            logging: { cloudWatch: { logGroup: '/aws/lambda/app' } },
          }),
        });

        await remove(compute);

        expect(deletes(sent)).toEqual(['TerminateMicrovmCommand', 'DeleteMicrovmImageCommand']);
      });

      it('goes on past parts that are gone already', async () => {
        const { compute, sent } = deleting({
          DeleteRolePolicyCommand: () => Promise.reject(missing('NoSuchEntityException')),
          DeleteRoleCommand: () => Promise.reject(missing('NoSuchEntityException')),
          DeleteLogGroupCommand: () => Promise.reject(missing('ResourceNotFoundException')),
        });

        await remove(compute);

        expect(deletes(sent)).toContain('DeleteMicrovmImageCommand');
      });

      it('does nothing more for an image that is gone', async () => {
        const { compute, sent } = deleting({
          ListMicrovmsCommand: () => ({ items: [] }),
          GetMicrovmImageCommand: () => Promise.reject(missing('ResourceNotFoundException')),
        });

        await expect(remove(compute)).resolves.toBe(compute);
        expect(deletes(sent)).toEqual([]);
      });

      it.each(['DELETING', 'DELETED'])('does nothing more for an image AWS has %s', async (state) => {
        const { compute, sent } = deleting({
          ListMicrovmsCommand: () => ({ items: [] }),
          GetMicrovmImageCommand: () => ({ state, latestActiveImageVersion: '1.0' }),
        });

        await expect(remove(compute)).resolves.toBe(compute);
        expect(deletes(sent)).toEqual([]);
      });

      it('keeps the image when a part fails, so the delete can be repeated', async () => {
        const { compute, sent } = deleting({ DeleteRoleCommand: () => Promise.reject(missing('AccessDenied')) });

        await expect(remove(compute)).rejects.toMatchObject({ name: 'AccessDenied' });
        expect(deletes(sent)).not.toContain('DeleteMicrovmImageCommand');
      });
    });

    describe('suspend', () => {
      const suspend = (compute: MicrovmCompute): Promise<MicrovmCompute> => compute.suspend();
      const suspended = (sent: Sent[]): unknown[] =>
        sent.filter(({ name }) => name === 'SuspendMicrovmCommand').map(({ input }) => input.microvmIdentifier);

      it('suspends what is live, and waits until it is', async () => {
        const states = ['SUSPENDING', 'SUSPENDED'];
        const { compute, sent } = running({
          GetMicrovmCommand: () => ({ state: states.shift() }),
          ListMicrovmsCommand: () => ({
            items: [
              { microvmId: 'a', state: 'RUNNING' },
              { microvmId: 'c', state: 'TERMINATED' },
            ],
          }),
          SuspendMicrovmCommand: () => ({}),
        });

        await expect(suspend(compute)).resolves.toBe(compute);

        expect(suspended(sent)).toEqual(['a']);
        expect(names(sent).filter((name) => name === 'GetMicrovmCommand')).toHaveLength(2);
      });

      it('does nothing with nothing running', async () => {
        const { compute, sent } = running();

        await expect(suspend(compute)).resolves.toBe(compute);
        expect(suspended(sent)).toEqual([]);
      });

      it.each(['ResourceNotFoundException', 'ConflictException'])(
        'is fine with a VM suspended or ended already: %s',
        async (name) => {
          const { compute } = running({
            GetMicrovmCommand: () => ({ state: 'SUSPENDED' }),
            ListMicrovmsCommand: () => ({ items: [{ microvmId: 'a', state: 'SUSPENDED' }] }),
            SuspendMicrovmCommand: () => Promise.reject(missing(name)),
          });

          await expect(suspend(compute)).resolves.toBe(compute);
        }
      );

      it('rejects on any other failure', async () => {
        const { compute } = running({
          ListMicrovmsCommand: () => ({ items: [{ microvmId: 'a', state: 'RUNNING' }] }),
          SuspendMicrovmCommand: () => Promise.reject(missing('AccessDeniedException')),
        });

        await expect(suspend(compute)).rejects.toThrow('missing');
      });
    });

    describe('resume', () => {
      it('resumes what is suspended, then has its VM', async () => {
        const states = ['SUSPENDED', 'RUNNING'];
        const { compute, sent } = running({
          GetMicrovmCommand: () => ({
            microvmId: 'a',
            state: states.shift() ?? 'RUNNING',
            endpoint: 'vm.example',
            imageVersion: '1.0',
            startedAt: STARTED,
          }),
          ListMicrovmsCommand: () => ({ items: [{ microvmId: 'a', state: 'SUSPENDED' }] }),
          ResumeMicrovmCommand: () => ({}),
        });

        await expect(compute.resume()).resolves.toBe(compute);

        expect(sent.filter(({ name }) => name === 'ResumeMicrovmCommand').map(({ input }) => input)).toEqual([
          { microvmIdentifier: 'a' },
        ]);
        expect(names(sent)).not.toContain('RunMicrovmCommand');
      });

      it('starts a VM when it has none, as a command would', async () => {
        const { compute, sent } = running();

        await compute.resume();

        expect(names(sent)).not.toContain('ResumeMicrovmCommand');
        expect(names(sent)).toContain('RunMicrovmCommand');
      });

      it('is fine with a VM running already', async () => {
        const { compute } = running({
          ListMicrovmsCommand: () => ({ items: [{ microvmId: 'mvm-1', state: 'RUNNING' }] }),
          ResumeMicrovmCommand: () => Promise.reject(missing('ConflictException')),
        });

        await expect(compute.resume()).resolves.toBe(compute);
      });
    });

    describe('stop', () => {
      const stop = (compute: MicrovmCompute): Promise<MicrovmCompute> => compute.stop();
      const stopped = (sent: Sent[]): unknown[] =>
        sent.filter(({ name }) => name === 'TerminateMicrovmCommand').map(({ input }) => input.microvmIdentifier);

      it('terminates what is live, and nothing else', async () => {
        const { compute, sent } = running({
          GetMicrovmCommand: () => ({ state: 'TERMINATED' }),
          ListMicrovmsCommand: () => ({
            items: [
              { microvmId: 'a', state: 'RUNNING' },
              { microvmId: 'b', state: 'SUSPENDED' },
              { microvmId: 'c', state: 'TERMINATED' },
              { microvmId: 'd', state: 'TERMINATING' },
            ],
          }),
          TerminateMicrovmCommand: () => ({}),
        });

        await stop(compute);

        expect(stopped(sent)).toEqual(['a', 'b']);
        expect(input(sent, 'ListMicrovmsCommand')).toEqual({ imageIdentifier: IMAGE_ARN });
      });

      it('does nothing with nothing running', async () => {
        const { compute, sent } = running();

        await expect(stop(compute)).resolves.toBe(compute);
        expect(stopped(sent)).toEqual([]);
      });

      it.each(['ResourceNotFoundException', 'ConflictException'])('is fine with a VM that ended: %s', async (name) => {
        const { compute } = running({
          GetMicrovmCommand: () => Promise.reject(missing('ResourceNotFoundException')),
          ListMicrovmsCommand: () => ({ items: [{ microvmId: 'a', state: 'RUNNING' }] }),
          TerminateMicrovmCommand: () => Promise.reject(missing(name)),
        });

        await expect(stop(compute)).resolves.toBe(compute);
      });

      it('rejects on any other failure', async () => {
        const { compute } = running({
          ListMicrovmsCommand: () => ({ items: [{ microvmId: 'a', state: 'RUNNING' }] }),
          TerminateMicrovmCommand: () => Promise.reject(missing('AccessDeniedException')),
        });

        await expect(stop(compute)).rejects.toThrow('missing');
      });

      it('waits for the VM to be gone', async () => {
        const states = ['RUNNING', 'TERMINATING'];
        const { compute, sent } = running({
          GetMicrovmCommand: () => ({ state: states.shift() }),
          ListMicrovmsCommand: () => ({ items: [{ microvmId: 'a', state: 'RUNNING' }] }),
          TerminateMicrovmCommand: () => ({}),
        });

        await stop(compute);

        expect(names(sent).filter((name) => name === 'GetMicrovmCommand')).toHaveLength(2);
      });

      it('fails a command in progress at once', async () => {
        const { compute, fetch } = running({ ListMicrovmsCommand: () => ({ items: [] }) });
        fetch.mockImplementation(
          async (_, init) =>
            new Response(
              new ReadableStream({
                start: (controller) =>
                  (init as RequestInit).signal?.addEventListener('abort', () =>
                    controller.error((init as RequestInit).signal?.reason)
                  ),
              }),
              { status: 200 }
            )
        );

        const command = run(compute);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await stop(compute);

        await expect(command).rejects.toThrow('Sandbox stopped');
      });

      it('needs a sandbox', async () => {
        await expect(stop(setup().compute)).rejects.toThrow('Sandbox has no image');
      });
    });

    it('records the timeout and memory on the image', async () => {
      const { compute, sent } = setup();

      await create(compute);

      expect(input(sent, 'CreateMicrovmImageCommand').tags).toMatchObject({
        'run.rowdy.timeout': '60',
        'run.rowdy.memory': '1024',
      });
    });

    it('knows its name, meta, memory and timeout from its spec, as its runtime makes it', async () => {
      jest.spyOn(MicrovmCompute.prototype, 'create').mockImplementation(function (this: MicrovmCompute) {
        return Promise.resolve(this);
      });

      const compute = await new MicrovmRuntime().create(SPEC, new SandboxEnvironment(), new AbortController().signal);

      expect([compute.name, compute.meta, compute.memory, compute.timeout]).toEqual(['sandbox-box', {}, 1024, 60_000]);
    });

    it('keeps meta on the image as tags', async () => {
      const { compute, sent } = setup();

      await compute.create({ ...SPEC, meta: { sub: 'github:1' } }, new AbortController().signal);

      expect(input(sent, 'CreateMicrovmImageCommand').tags).toMatchObject({ 'run.rowdy.meta.sub': 'github:1' });
    });
  });
});
