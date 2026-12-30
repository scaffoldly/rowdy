import { IAMClient } from '@aws-sdk/client-iam';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';
import { S3Client } from '@aws-sdk/client-s3';
import { STSClient } from '@aws-sdk/client-sts';
import { strFromU8, unzipSync } from 'fflate';
import { of } from 'rxjs';
import { ImageApi } from '../../src/api/image';
import { MicrovmRuntime } from '../../src/aws/microvm/compute';
import { Sandbox } from '../../src/sandbox';

type AwsClient = { config: { credentials: () => Promise<{ accessKeyId: string }> } };
type SentCommand = { constructor: { name: string }; input: Record<string, unknown> };

const IMAGE = 'ghcr.io/example/machine:latest';
const IMAGE_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/example/machine@sha256:ecr';
const IMAGE_ARN = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:machine-arm64-1024-privileged';

const failure = (name: string, message = name): Promise<never> =>
  Promise.reject(Object.assign(new Error(message), { name }));

describe('Sandbox.build', () => {
  const region = process.env.AWS_REGION;
  beforeAll(() => (process.env.AWS_REGION = 'us-east-1'));
  afterAll(() => {
    if (region === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = region;
  });
  afterEach(() => jest.restoreAllMocks());

  const setup = (responses: Record<string, () => unknown> = {}) => {
    const sent: SentCommand[] = [];
    const clients = new Set<AwsClient>();
    const defaults: Record<string, () => unknown> = {
      ListManagedMicrovmImagesCommand: () => ({
        items: [{ imageArn: 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1' }],
      }),
      ListManagedMicrovmImageVersionsCommand: () => ({
        items: ['ARM_64', 'X86_64'].map((architecture) => ({
          imageVersion: '7',
          status: 'AVAILABLE',
          supportedCpuConfigurations: [{ architecture }],
        })),
      }),
      GetCallerIdentityCommand: () => ({ Account: '123456789012' }),
      GetRoleCommand: () => ({ Role: { Arn: 'arn:aws:iam::123456789012:role/machine' } }),
      HeadObjectCommand: () => failure('NotFound'),
      GetMicrovmImageCommand: () => failure('ResourceNotFoundException'),
      CreateMicrovmImageCommand: () => ({ imageVersion: '1.0' }),
      GetMicrovmImageVersionCommand: () => ({ state: 'SUCCESSFUL' }),
    };
    [IAMClient, CloudWatchLogsClient, LambdaMicrovmsClient, S3Client, STSClient].forEach((client) =>
      jest.spyOn(client.prototype, 'send').mockImplementation(async function (this: AwsClient, command: SentCommand) {
        clients.add(this);
        sent.push(command);
        const { name } = command.constructor;
        return (responses[name] ?? defaults[name] ?? (() => ({})))();
      } as never)
    );
    const pullImage = jest.spyOn(ImageApi.prototype, 'pullImage').mockReturnValue(
      of({
        Image: IMAGE,
        ImageUri: IMAGE_URI,
        Source: {
          registry: 'ghcr.io',
          namespace: 'example',
          name: 'machine',
          tag: 'latest',
          digest: `sha256:${'a'.repeat(64)}`,
        },
        Layers: [],
      })
    );
    const inputs = (name: string) =>
      sent.filter((command) => command.constructor.name === name).map((command) => command.input);
    return { inputs, sent, clients, pullImage };
  };

  it('copies the image alone into ECR and builds a microVM image from it', async () => {
    const { inputs, pullImage } = setup();

    const image = await Sandbox.build({ image: IMAGE, name: 'machine', memory: 1024, platform: 'linux/arm64' });

    expect(image).toEqual({
      name: 'machine-arm64-1024-privileged',
      arn: IMAGE_ARN,
      version: '1.0',
    });
    expect(pullImage).toHaveBeenCalledTimes(1);
    expect(pullImage).toHaveBeenCalledWith(IMAGE, { layersFrom: [], platform: 'linux/arm64', upload: true });
    const zip = inputs('PutObjectCommand').find(({ Key }) => `${Key}`.endsWith('.zip'))!;
    expect(strFromU8(unzipSync(zip.Body as Uint8Array).Dockerfile!)).toBe(`FROM ${IMAGE_URI}\n`);
    expect(inputs('CreateMicrovmImageCommand')).toEqual([
      expect.objectContaining({
        cpuConfigurations: [{ architecture: 'ARM_64' }],
        resources: [{ minimumMemoryInMiB: 1024 }],
        environmentVariables: {},
      }),
    ]);
  });

  it('acts as its credentials with every AWS client, asked for once', async () => {
    const { inputs, clients } = setup();
    const credentials = jest.fn(async () => ({ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret' }));

    await Sandbox.build({ image: IMAGE, credentials });

    expect(inputs('CreateMicrovmImageCommand')).toHaveLength(1);
    const accessKeyIds = await Promise.all(
      [...clients].map(async (client) => (await client.config.credentials()).accessKeyId)
    );
    expect(accessKeyIds).toEqual(Array(5).fill('AKIAEXAMPLE'));
    expect(credentials).toHaveBeenCalledTimes(1);
  });

  it('starts no microVM', async () => {
    const { inputs } = setup();

    await Sandbox.build({ image: IMAGE });

    expect(inputs('RunMicrovmCommand')).toEqual([]);
  });

  it('is linux/amd64 with 512 MB, named for its repository and tag, unless it is told', async () => {
    setup();

    expect((await Sandbox.build({ image: IMAGE })).name).toBe('machine-latest-amd64-512-privileged');
  });

  it('reuses the version built from the same image', async () => {
    const first = setup();
    await Sandbox.build({ image: IMAGE });
    const { description } = first.inputs('CreateMicrovmImageCommand')[0]!;
    jest.restoreAllMocks();
    const { inputs } = setup({
      GetMicrovmImageCommand: () => ({ state: 'CREATED', latestActiveImageVersion: '4.0' }),
      ListMicrovmImageVersionsCommand: () => ({
        items: [{ imageVersion: '3.0', state: 'SUCCESSFUL', description }],
      }),
    });

    expect(await Sandbox.build({ image: IMAGE })).toMatchObject({ version: '3.0' });
    expect(inputs('CreateMicrovmImageCommand')).toEqual([]);
    expect(inputs('UpdateMicrovmImageCommand')).toEqual([]);
  });

  it('rejects with why the build failed', async () => {
    setup({
      GetMicrovmImageVersionCommand: () => ({ state: 'FAILED', stateReason: 'The container image build failed.' }),
    });

    await expect(Sandbox.build({ image: IMAGE })).rejects.toThrow('The container image build failed.');
  });

  it.each([
    [{ memory: 600 as 512 }, 'memory must be one of'],
    [{ platform: 'linux/riscv64' as 'linux/arm64' }, 'platform must be linux/amd64 or linux/arm64'],
  ])('refuses %j before anything reaches AWS', async (options, message) => {
    const { sent, pullImage } = setup();

    await expect(Sandbox.build({ image: IMAGE, ...options })).rejects.toThrow(message);
    expect(sent).toEqual([]);
    expect(pullImage).not.toHaveBeenCalled();
  });

  it("rejects with its signal's reason", async () => {
    setup();

    await expect(
      Sandbox.build({ image: IMAGE, signal: AbortSignal.abort(new Error('no longer needed')) })
    ).rejects.toThrow('no longer needed');
  });

  it("rejects with its signal's reason while AWS is building", async () => {
    const abort = new AbortController();
    setup({
      GetMicrovmImageVersionCommand: () => {
        abort.abort(new Error('no longer needed'));
        return { state: 'IN_PROGRESS' };
      },
    });

    await expect(Sandbox.build({ image: IMAGE, signal: abort.signal, pollInterval: 1 })).rejects.toThrow(
      'no longer needed'
    );
  });
});

describe("Sandbox.create from a microVM image's ARN", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [{ memory: 1024 as const }, 'memory'],
    [{ layersFrom: ['ghcr.io/example/layer:latest'] }, 'layersFrom'],
    [{ runtime: 'aws.lambda' as const }, 'aws.lambda'],
  ])('refuses %j, which its image has set already', async (options, message) => {
    const create = jest.spyOn(MicrovmRuntime.prototype, 'create');

    await expect(Sandbox.create({ image: IMAGE_ARN, ...options })).rejects.toThrow(message);
    expect(create).not.toHaveBeenCalled();
  });

  it('hands its runtime the ARN as its image', async () => {
    const create = jest.spyOn(MicrovmRuntime.prototype, 'create').mockRejectedValue(new Error('not made'));

    await expect(Sandbox.create({ image: IMAGE_ARN })).rejects.toThrow('not made');
    expect(create.mock.calls[0]![0]).toMatchObject({ image: IMAGE_ARN });
  });
});
