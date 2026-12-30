import { strFromU8, unzipSync } from 'fflate';
import { lastValueFrom, map, of } from 'rxjs';
import { SandboxEnvironment } from '../../../src/sandbox/internal/environment';
import { MicrovmImage, POLL } from '../../../src/aws/microvm/index';
import { COMPUTE_TAG } from '../../../src/aws/microvm/index';
import { META_TAG, TAG_VALUE_REGEX } from '../../../src/aws/tags';
import type { TPulledImage } from '../../../src/api/types';
import { ImageManifest, Transfer } from '../../../src/api/internal/transfer';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

type Sent = { name: string; input: Record<string, unknown> };
type Handler = (input: Record<string, unknown>) => unknown;
type Client = {
  send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => Promise<unknown>;
};

const IMAGE_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/tunneld-it/ubuntu@sha256:ecr';
const DIGEST = `sha256:${'0d5255be560e2d2ddcfbfda88549e9e815ef29e7'}${'c'.repeat(24)}`;
const ROWDY = { from: 'ghcr.io/scaffoldly/rowdy:beta', digest: `sha256:${'a'.repeat(64)}` };
const TUNNELD = { from: 'ghcr.io/tunneld-it/tunneld:latest', digest: `sha256:${'b'.repeat(64)}` };
const BASE_ARN = 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1';
const VERSION = (architecture: string) => ({
  imageVersion: '7',
  createdAt: new Date(1),
  status: 'AVAILABLE',
  supportedCpuConfigurations: [{ architecture }],
});

const PULLED: TPulledImage = {
  Image: 'ghcr.io/tunneld-it/ubuntu:latest',
  ImageUri: IMAGE_URI,
  Source: {
    registry: 'ghcr.io',
    namespace: 'tunneld-it',
    name: 'ubuntu',
    tag: 'latest',
    digest: DIGEST,
    base: { name: 'mirror.gcr.io/library/ubuntu:latest', digest: `sha256:${'d'.repeat(64)}` },
  },
  Layers: [ROWDY, TUNNELD],
};

const missing = (name: string): Error => Object.assign(new Error('missing'), { name });

describe('aws microvm prebuild', () => {
  const timing = { ...POLL };
  beforeAll(() => Object.assign(POLL, { delay: 1 }));
  afterAll(() => Object.assign(POLL, timing));
  afterEach(() => jest.restoreAllMocks());

  const setup = (
    handlers: Record<string, Handler> = {},
    pulled: TPulledImage = PULLED,
    platform: 'linux/amd64' | 'linux/arm64' = 'linux/amd64'
  ): { image: MicrovmImage; sent: Sent[]; environment: SandboxEnvironment } => {
    const environment = new SandboxEnvironment();
    const image = new MicrovmImage(environment)
      .withImage('ghcr.io/tunneld-it/ubuntu:latest', ['ghcr.io/tunneld-it/tunneld:latest'])
      .withPlatform(platform)
      .withMemory(512)
      .withPrebuild();
    const sent: Sent[] = [];
    const architecture = platform === 'linux/arm64' ? 'ARM_64' : 'X86_64';
    const defaults: Record<string, Handler> = {
      ListManagedMicrovmImagesCommand: () => ({ items: [{ imageArn: BASE_ARN, createdAt: new Date(1) }] }),
      ListManagedMicrovmImageVersionsCommand: () => ({ items: [VERSION(architecture)] }),
      ListBucketsCommand: () => ({ Buckets: [] }),
      CreateBucketCommand: () => ({}),
      HeadObjectCommand: () => Promise.reject(missing('NotFound')),
      PutObjectCommand: () => ({}),
      GetCallerIdentityCommand: () => ({ Account: '123456789012' }),
      CreateLogGroupCommand: () => ({}),
      CreateRoleCommand: () => Promise.reject(missing('EntityAlreadyExistsException')),
      UpdateAssumeRolePolicyCommand: () => ({}),
      GetRoleCommand: () => ({ Role: { Arn: 'arn:aws:iam::123456789012:role/box' } }),
      PutRolePolicyCommand: () => ({}),
      GetMicrovmImageCommand: () => Promise.reject(missing('ResourceNotFoundException')),
      CreateMicrovmImageCommand: () => ({ imageVersion: '1.0' }),
      GetMicrovmImageVersionCommand: () => ({ state: 'SUCCESSFUL' }),
      ListMicrovmImageVersionsCommand: () => ({ items: [] }),
      ListMicrovmsCommand: () => ({ items: [] }),
      DeleteMicrovmImageVersionCommand: () => ({}),
      TagResourceCommand: () => ({}),
      ListTagsCommand: () => ({ Tags: {} }),
      UntagResourceCommand: () => ({}),
    };
    const send: Client['send'] = async (command) => {
      const { name } = command.constructor;
      sent.push({ name, input: command.input });
      const handler = handlers[name] ?? defaults[name];
      if (!handler) throw new Error(`unexpected ${name}`);
      return handler(command.input);
    };
    const clients = image as unknown as Record<'iam' | 'logs' | 'microvms' | 's3' | 'sts' | 'tagging', Client>;
    [clients.iam, clients.logs, clients.microvms, clients.s3, clients.sts, clients.tagging].forEach(
      (client) => (client.send = send)
    );
    jest.spyOn(image['s3'].config, 'region').mockResolvedValue('us-east-1');
    jest.spyOn(environment.images, 'pullImage').mockReturnValue(of(pulled));
    return { image, sent, environment };
  };

  const input = (sent: Sent[], name: string): Record<string, unknown> => sent.find((s) => s.name === name)!.input;
  const names = (sent: Sent[]): string[] => sent.map(({ name }) => name);
  const tags = (sent: Sent[]): Record<string, string> =>
    input(sent, 'CreateMicrovmImageCommand').tags as Record<string, string>;
  const build = async (image: MicrovmImage): Promise<MicrovmImage> => {
    await lastValueFrom(image.observe());
    return image;
  };

  it("is named for its repository and tag, architecture, memory and capabilities, its version for what it's built from", async () => {
    const { image, sent } = setup();

    await build(image);

    const { name, description } = input(sent, 'CreateMicrovmImageCommand') as { name: string; description: string };
    expect(name).toBe('ubuntu-latest-amd64-512-privileged');
    expect(description).toBe(`sha256:${tags(sent).sha256} spec:${tags(sent).spec}`);
    expect(image.State.ImageArn).toBe(`arn:aws:lambda:us-east-1:123456789012:microvm-image:${name}`);
    expect(input(sent, 'CreateLogGroupCommand')).toEqual({ logGroupName: `/aws/lambda-microvms/${name}` });
  });

  it('is named for the name it was given', async () => {
    const { image, sent } = setup();
    image.withPrebuild('sandbox-fedora');

    await build(image);

    expect(input(sent, 'CreateMicrovmImageCommand').name).toBe('sandbox-fedora-amd64-512-privileged');
  });

  it('adds a version to the image of its name when rebuilt from another spec', async () => {
    const { image, sent } = setup({
      GetMicrovmImageCommand: () => ({ state: 'CREATED', latestActiveImageVersion: '1.0' }),
      ListMicrovmImageVersionsCommand: () => ({
        items: [{ imageVersion: '1.0', state: 'SUCCESSFUL', description: 'sha256:old spec:old' }],
      }),
      UpdateMicrovmImageCommand: () => ({ imageVersion: '2.0' }),
    });

    await build(image);

    expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
    expect(input(sent, 'UpdateMicrovmImageCommand')).toMatchObject({
      imageIdentifier: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:ubuntu-latest-amd64-512-privileged',
      description: expect.stringMatching(/^sha256:[0-9a-f]{64} spec:[0-9a-f]{64}$/),
    });
    expect(image.State.Built).toBe(true);
  });

  it("tags the image anew when rebuilt, as its version's", async () => {
    const { image, sent } = setup({
      GetMicrovmImageCommand: () => ({ state: 'CREATED', latestActiveImageVersion: '1.0' }),
      ListMicrovmImageVersionsCommand: () => ({
        items: [{ imageVersion: '1.0', state: 'SUCCESSFUL', description: 'sha256:old spec:old' }],
      }),
      UpdateMicrovmImageCommand: () => ({ imageVersion: '2.0' }),
    });

    await build(image);

    expect(input(sent, 'TagResourceCommand')).toEqual({
      Resource: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:ubuntu-latest-amd64-512-privileged',
      Tags: expect.objectContaining({
        spec: (input(sent, 'UpdateMicrovmImageCommand').description as string).split(' spec:')[1],
        'layer.0': `${ROWDY.from}@${ROWDY.digest}`,
        'layer.1': `${TUNNELD.from}@${TUNNELD.digest}`,
      }),
    });
    expect(names(sent).indexOf('TagResourceCommand')).toBeGreaterThan(names(sent).indexOf('UpdateMicrovmImageCommand'));
  });

  it("removes the tags an older version had that its newest version's lack, never AWS's own", async () => {
    const { image, sent } = setup({
      GetMicrovmImageCommand: () => ({ state: 'CREATED', latestActiveImageVersion: '1.0' }),
      ListMicrovmImageVersionsCommand: () => ({
        items: [{ imageVersion: '1.0', state: 'SUCCESSFUL', description: 'sha256:old spec:old' }],
      }),
      UpdateMicrovmImageCommand: () => ({ imageVersion: '2.0' }),
      ListTagsCommand: () => ({
        Tags: {
          spec: 'old',
          'layer.0': 'old-rowdy',
          'layer.1': 'old-tunneld',
          'layer.2': 'old-third',
          retired: 'a field an older spec had',
          'aws:cloudformation:stack-name': 'theirs',
        },
      }),
    });
    await build(image);

    const untagged = input(sent, 'UntagResourceCommand');
    expect(untagged.Resource).toBe(
      'arn:aws:lambda:us-east-1:123456789012:microvm-image:ubuntu-latest-amd64-512-privileged'
    );
    // layer.0 and layer.1 are this version's too, and stay; the third layer and the retired field go.
    expect([...(untagged.TagKeys as string[])].sort()).toEqual(['layer.2', 'retired']);
    expect(names(sent).indexOf('UntagResourceCommand')).toBeGreaterThan(names(sent).indexOf('TagResourceCommand'));
  });

  it('removes nothing when its newest version has every tag the image has', async () => {
    const { image, sent } = setup({
      GetMicrovmImageCommand: () => ({ state: 'CREATED', latestActiveImageVersion: '1.0' }),
      ListMicrovmImageVersionsCommand: () => ({
        items: [{ imageVersion: '1.0', state: 'SUCCESSFUL', description: 'sha256:old spec:old' }],
      }),
      UpdateMicrovmImageCommand: () => ({ imageVersion: '2.0' }),
      ListTagsCommand: () => ({ Tags: { spec: 'old', 'layer.0': 'old-rowdy' } }),
    });

    await build(image);

    expect(names(sent)).toContain('TagResourceCommand');
    expect(names(sent)).not.toContain('UntagResourceCommand');
  });

  it('tags a new image only as it creates it', async () => {
    const { image, sent } = setup();

    await build(image);

    expect(names(sent)).not.toContain('TagResourceCommand');
  });

  it('copies its image for the platform, with rowdy first', async () => {
    const { image, environment } = setup({}, PULLED, 'linux/arm64');

    await build(image);

    expect(environment.images.pullImage).toHaveBeenCalledWith('ghcr.io/tunneld-it/ubuntu:latest', {
      layersFrom: ['ghcr.io/scaffoldly/rowdy:beta', 'ghcr.io/tunneld-it/tunneld:latest'],
      platform: 'linux/arm64',
      upload: true,
    });
  });

  it('builds ARM_64 for linux/arm64, on a base for it', async () => {
    const { image, sent } = setup({}, PULLED, 'linux/arm64');

    await build(image);

    expect(input(sent, 'CreateMicrovmImageCommand')).toMatchObject({
      cpuConfigurations: [{ architecture: 'ARM_64' }],
      baseImageArn: BASE_ARN,
      baseImageVersion: '7',
    });
    expect(tags(sent)).toMatchObject({ platform: 'linux/arm64', architecture: 'ARM_64' });
  });

  it('tags what it was built from, every layer with its digest', async () => {
    const { image, sent } = setup();

    await build(image);

    expect(tags(sent)).toMatchObject({
      registry: 'ghcr.io',
      namespace: 'tunneld-it',
      name: 'ubuntu',
      tag: 'latest',
      sha256: DIGEST.replace('sha256:', ''),
      platform: 'linux/amd64',
      'layer.0': `${ROWDY.from}@${ROWDY.digest}`,
      'layer.1': `${TUNNELD.from}@${TUNNELD.digest}`,
      baseImageArn: BASE_ARN,
      baseImageVersion: '7',
      minimumMemoryInMiB: '512',
      memory: '512',
      rowdy: expect.any(String),
    });
  });

  describe('built from a Dockerfile', () => {
    const BASE = `sha256:${'9'.repeat(64)}`;
    const dockerfile = (text: string): string => {
      const dir = mkdtempSync(join(tmpdir(), 'rowdy-dockerfile-'));
      writeFileSync(join(dir, 'Dockerfile'), text);
      return join(dir, 'Dockerfile');
    };
    // What a registry answers for the base, by platform.
    const collected = (): jest.SpyInstance =>
      jest
        .spyOn(Transfer, 'collect')
        .mockImplementation(() =>
          map(() => ({ index: { manifests: [{ digest: BASE }] } }) as unknown as ImageManifest)
        );
    const unannotated: TPulledImage = { ...PULLED, Source: { ...PULLED.Source!, base: undefined } };

    it("tags its last stage's FROM, ARGs and all, with its digest for the platform", async () => {
      const collect = collected();
      const { image, sent } = setup({}, unannotated, 'linux/arm64');

      await build(
        image.withDockerfile(
          dockerfile(
            'ARG BASE=mirror.gcr.io/library/ubuntu\nARG TAG=noble\nFROM golang:1 AS build\nFROM ${BASE}:${TAG}\n'
          )
        )
      );

      expect(tags(sent)).toMatchObject({ from: 'mirror.gcr.io/library/ubuntu:noble', 'from.sha256': '9'.repeat(64) });
      expect(collect).toHaveBeenCalledWith(expect.anything(), expect.anything(), [], 'linux/arm64');
    });

    it.each([
      ['an earlier stage', 'FROM alpine:3 AS Base\nFROM base\n'],
      ['scratch', 'FROM alpine:3 AS x\nFROM scratch\n'],
      ['an ARG with no default', 'ARG BASE\nFROM $BASE\n'],
    ])("tags no FROM that's %s", async (_, text) => {
      const collect = collected();
      const { image, sent } = setup({}, unannotated);

      await build(image.withDockerfile(dockerfile(text)));

      expect(tags(sent)).not.toHaveProperty('from');
      expect(collect).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), [], expect.anything());
    });

    it("still builds when its Dockerfile can't be read", async () => {
      const { image, sent } = setup({}, unannotated);

      await build(image.withDockerfile('/nowhere/Dockerfile'));

      expect(names(sent)).toContain('CreateMicrovmImageCommand');
      expect(tags(sent)).not.toHaveProperty('from');
    });

    it('takes its FROM over the annotations, and keeps it out of the hash', async () => {
      collected();
      const annotated = setup();
      const fromDockerfile = setup();

      await build(annotated.image);
      await build(fromDockerfile.image.withDockerfile(dockerfile('FROM mirror.gcr.io/library/debian:12\n')));

      expect(tags(fromDockerfile.sent).from).toBe('mirror.gcr.io/library/debian:12');
      expect(tags(fromDockerfile.sent).spec).toBe(tags(annotated.sent).spec);
    });
  });

  it('tags when it was built and the FROM its build annotated, outside the hash', async () => {
    const { image, sent } = setup();
    const { image: other, sent: otherSent } = setup({}, { ...PULLED, Source: { ...PULLED.Source!, base: undefined } });

    await build(image);
    await build(other);

    expect(tags(sent)).toMatchObject({
      built: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      from: 'mirror.gcr.io/library/ubuntu:latest',
      'from.sha256': 'd'.repeat(64),
    });
    expect(tags(otherSent)).not.toHaveProperty('from');
    expect(tags(otherSent).spec).toBe(tags(sent).spec);
  });

  it('has every tag as AWS takes it', async () => {
    const { image, sent } = setup();

    await build(image);

    Object.entries(tags(sent)).forEach(([key, value]) => {
      expect(key.length).toBeLessThanOrEqual(128);
      expect(value).toMatch(TAG_VALUE_REGEX);
    });
  });

  it("carries none of a sandbox's tags", async () => {
    const { image, sent } = setup();

    await build(image.withMeta({ owner: 'someone' }).withTimeout(60_000));

    expect(tags(sent)).not.toHaveProperty(COMPUTE_TAG);
    expect(tags(sent)).not.toHaveProperty('run.rowdy.timeout');
    expect(Object.keys(tags(sent)).filter((key) => key.startsWith(META_TAG))).toEqual([]);
  });

  it('hashes its environment, never tags its values', async () => {
    const { image, sent } = setup();

    await build(image.withEnvironment({ TOKEN: 'secret-value' }));

    expect(Object.values(tags(sent)).join(' ')).not.toContain('secret-value');
  });

  it('describes the same spec the same, whatever rowdy builds it', async () => {
    const first = setup();
    const later = setup();
    Object.assign(later.environment, { version: '9.9.9' });

    await Promise.all([build(first.image), build(later.image)]);

    const named = (sent: Sent[]) => input(sent, 'CreateMicrovmImageCommand');
    expect(named(later.sent).name).toBe(named(first.sent).name);
    expect(named(later.sent).description).toBe(named(first.sent).description);
    expect(tags(later.sent)).toMatchObject({ rowdy: '9.9.9' });
  });

  it.each([
    ['rowdy', 0],
    ['another layer', 1],
  ])('describes an image anew, under the same name, once %s is pushed', async (_, index) => {
    const first = setup();
    const layers = [ROWDY, TUNNELD];
    layers[index] = { ...layers[index]!, digest: `sha256:${'f'.repeat(64)}` };
    const pushed = setup(
      {},
      { ...PULLED, ImageUri: IMAGE_URI.replace('sha256:ecr', 'sha256:recopied'), Layers: layers }
    );

    await Promise.all([build(first.image), build(pushed.image)]);

    const named = (sent: Sent[]) => input(sent, 'CreateMicrovmImageCommand');
    expect(named(pushed.sent).name).toBe(named(first.sent).name);
    expect(named(pushed.sent).description).not.toBe(named(first.sent).description);
    expect(tags(pushed.sent)[`layer.${index}`]).toBe(`${layers[index]!.from}@sha256:${'f'.repeat(64)}`);
  });

  it('builds the same version by any tag, or by its digest alone, names it by the tag, and tags only a tag that was asked for', async () => {
    const latest = setup();
    const pinned = setup({}, { ...PULLED, Source: { ...PULLED.Source!, tag: 'untagged-0d5255be' } });
    const other = setup({}, { ...PULLED, Source: { ...PULLED.Source!, tag: 'noble' } });

    await Promise.all([build(latest.image), build(pinned.image), build(other.image)]);

    const named = (sent: Sent[]) => input(sent, 'CreateMicrovmImageCommand');
    expect(named(pinned.sent).description).toBe(named(latest.sent).description);
    expect(named(other.sent).description).toBe(named(latest.sent).description);
    expect([named(latest.sent).name, named(pinned.sent).name, named(other.sent).name]).toEqual([
      'ubuntu-latest-amd64-512-privileged',
      'ubuntu-amd64-512-privileged',
      'ubuntu-noble-amd64-512-privileged',
    ]);
    expect(tags(latest.sent).tag).toBe('latest');
    expect(tags(pinned.sent)).not.toHaveProperty('tag');
  });

  it('describes an image of other layers anew, under the same name', async () => {
    const first = setup();
    const other = setup(
      {},
      { ...PULLED, Layers: [ROWDY, { from: 'ghcr.io/acme/tools:latest', digest: TUNNELD.digest }] }
    );

    await Promise.all([build(first.image), build(other.image)]);

    const named = (sent: Sent[]) => input(sent, 'CreateMicrovmImageCommand');
    expect(named(other.sent).name).toBe(named(first.sent).name);
    expect(named(other.sent).description).not.toBe(named(first.sent).description);
  });

  describe("with the image's own entrypoint, rowdy never runs in it", () => {
    const pushed = { ...ROWDY, digest: `sha256:${'f'.repeat(64)}` };
    const own = (image: MicrovmImage): MicrovmImage =>
      image.withImage('ghcr.io/tunneld-it/ubuntu:latest', ['ghcr.io/tunneld-it/tunneld:latest'], []);

    it('describes the same spec the same, whatever rowdy layer it has', async () => {
      const first = setup();
      const other = setup({}, { ...PULLED, Layers: [pushed, TUNNELD] });

      await Promise.all([build(own(first.image)), build(own(other.image))]);

      const described = (sent: Sent[]) => input(sent, 'CreateMicrovmImageCommand').description;
      expect(described(other.sent)).toBe(described(first.sent));
    });

    it('describes it anew for any other layer pushed since', async () => {
      const first = setup();
      const other = setup({}, { ...PULLED, Layers: [ROWDY, { ...TUNNELD, digest: `sha256:${'e'.repeat(64)}` }] });

      await Promise.all([build(own(first.image)), build(own(other.image))]);

      const described = (sent: Sent[]) => input(sent, 'CreateMicrovmImageCommand').description;
      expect(described(other.sent)).not.toBe(described(first.sent));
    });

    it("copies its image alone without rowdy's layer, for the same spec", async () => {
      const withLayer = setup({}, { ...PULLED, Layers: [ROWDY] });
      const withoutLayer = setup({}, { ...PULLED, Layers: [] });
      withLayer.image.withImage('ghcr.io/tunneld-it/ubuntu:latest', [], []);
      withoutLayer.image.withImage('ghcr.io/tunneld-it/ubuntu:latest', [], []).withoutRowdyLayer();

      await Promise.all([build(withLayer.image), build(withoutLayer.image)]);

      expect(withoutLayer.environment.images.pullImage).toHaveBeenCalledWith(
        'ghcr.io/tunneld-it/ubuntu:latest',
        expect.objectContaining({ layersFrom: [] })
      );
      const described = (sent: Sent[]) => input(sent, 'CreateMicrovmImageCommand').description;
      expect(described(withoutLayer.sent)).toBe(described(withLayer.sent));
      expect(Object.keys(tags(withoutLayer.sent)).filter((key) => key.startsWith('layer.'))).toEqual([]);
    });

    it("refuses to leave out rowdy's layer with rowdy its entrypoint", () => {
      const { image } = setup();

      expect(() => image.withoutRowdyLayer()).toThrow("needs rowdy's layer");
    });

    it('still tags every layer it was built with, rowdy first', async () => {
      const { image, sent } = setup();

      await build(own(image));

      const { name } = input(sent, 'CreateMicrovmImageCommand') as { name: string };
      const spec = sent.find((s) => s.name === 'PutObjectCommand' && s.input.Key === `${name}/spec.json`)!.input;
      expect(JSON.parse(spec.Body as string)).toMatchObject({
        layers: [`${TUNNELD.from}@${TUNNELD.digest}`],
        entrypoint: [],
        tags: { 'layer.0': `${ROWDY.from}@${ROWDY.digest}`, 'layer.1': `${TUNNELD.from}@${TUNNELD.digest}` },
      });
    });
  });

  it('describes it anew for a rowdy layer pushed since, with rowdy its entrypoint', async () => {
    const first = setup();
    const other = setup({}, { ...PULLED, Layers: [{ ...ROWDY, digest: `sha256:${'f'.repeat(64)}` }, TUNNELD] });

    await Promise.all([build(first.image), build(other.image)]);

    const described = (sent: Sent[]) => input(sent, 'CreateMicrovmImageCommand').description;
    expect(described(other.sent)).not.toBe(described(first.sent));
  });

  it('enables every hook, each for as long as AWS allows', async () => {
    const { image, sent } = setup();

    await build(image);

    expect(input(sent, 'CreateMicrovmImageCommand').hooks).toEqual({
      port: 32768,
      microvmImageHooks: {
        ready: 'ENABLED',
        readyTimeoutInSeconds: 3600,
        validate: 'ENABLED',
        validateTimeoutInSeconds: 3600,
      },
      microvmHooks: {
        run: 'ENABLED',
        runTimeoutInSeconds: 60,
        suspend: 'ENABLED',
        suspendTimeoutInSeconds: 60,
        resume: 'ENABLED',
        resumeTimeoutInSeconds: 60,
        terminate: 'ENABLED',
        terminateTimeoutInSeconds: 60,
      },
    });
  });

  it('keeps its whole spec beside its zip', async () => {
    const { image, sent } = setup();

    await build(image);

    const { name } = input(sent, 'CreateMicrovmImageCommand') as { name: string };
    const spec = sent.find((s) => s.name === 'PutObjectCommand' && s.input.Key === `${name}/spec.json`)!.input;
    expect(JSON.parse(spec.Body as string)).toMatchObject({
      layers: [`${ROWDY.from}@${ROWDY.digest}`, `${TUNNELD.from}@${TUNNELD.digest}`],
      entrypoint: ['/usr/local/bin/rowdy', '--'],
      spec: tags(sent).spec,
      tags: { 'layer.0': `${ROWDY.from}@${ROWDY.digest}`, rowdy: expect.any(String) },
    });
  });

  it('builds FROM its image in ECR', async () => {
    const { image, sent } = setup();

    await build(image);

    const zip = sent.find((s) => s.name === 'PutObjectCommand' && `${s.input.Key}`.endsWith('.zip'))!.input;
    expect(strFromU8(unzipSync(zip.Body as Uint8Array).Dockerfile!)).toMatch(new RegExp(`^FROM ${IMAGE_URI}\n`));
    expect(image.State.Built).toBe(true);
  });

  it('reuses the version built from its spec already, building nothing', async () => {
    const probe = setup();
    await build(probe.image);
    const { description } = input(probe.sent, 'CreateMicrovmImageCommand') as { description: string };
    const { image, sent } = setup({
      GetMicrovmImageCommand: () => ({ state: 'CREATED', latestActiveImageVersion: '3.0' }),
      ListMicrovmImageVersionsCommand: () => ({
        items: [
          { imageVersion: '3.0', state: 'SUCCESSFUL', description: 'sha256:other spec:other' },
          { imageVersion: '2.0', state: 'SUCCESSFUL', description },
        ],
      }),
    });

    await build(image);

    expect(names(sent)).not.toContain('CreateMicrovmImageCommand');
    expect(names(sent)).not.toContain('UpdateMicrovmImageCommand');
    expect(image.State.Built).toBe(false);
  });

  it("rebuilds when its spec's version failed, rather than reusing it", async () => {
    const probe = setup();
    await build(probe.image);
    const { description } = input(probe.sent, 'CreateMicrovmImageCommand') as { description: string };
    const { image, sent } = setup({
      GetMicrovmImageCommand: () => ({ state: 'UPDATE_FAILED', latestActiveImageVersion: '1.0' }),
      ListMicrovmImageVersionsCommand: () => ({ items: [{ imageVersion: '2.0', state: 'FAILED', description }] }),
      UpdateMicrovmImageCommand: () => ({ imageVersion: '3.0' }),
    });

    await build(image);

    expect(names(sent)).toContain('UpdateMicrovmImageCommand');
  });

  describe('its old versions', () => {
    const versions = (count: number): object[] =>
      Array.from({ length: count }, (_, i) => ({
        imageVersion: `${i + 1}.0`,
        state: 'SUCCESSFUL',
        description: `sha256:old${i} spec:old${i}`,
      }));
    const deleted = (sent: Sent[]): unknown[] =>
      sent.filter((s) => s.name === 'DeleteMicrovmImageVersionCommand').map((s) => s.input.imageVersion);

    it('keeps the newest 10 once a version is built, deleting the rest', async () => {
      const { image, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: 'UPDATED', latestActiveImageVersion: '12.0' }),
        ListMicrovmImageVersionsCommand: () => ({ items: versions(13) }),
        UpdateMicrovmImageCommand: () => ({ imageVersion: '13.0' }),
      });

      await build(image);

      expect(deleted(sent).sort()).toEqual(['1.0', '2.0', '3.0']);
      expect(input(sent, 'DeleteMicrovmImageVersionCommand')).toMatchObject({
        imageIdentifier: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:ubuntu-latest-amd64-512-privileged',
      });
    });

    it('orders versions as numbers, not text', async () => {
      const { image, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: 'UPDATED', latestActiveImageVersion: '10.0' }),
        ListMicrovmImageVersionsCommand: () => ({ items: versions(11) }),
        UpdateMicrovmImageCommand: () => ({ imageVersion: '11.0' }),
      });

      await build(image);

      expect(deleted(sent)).toEqual(['1.0']);
    });

    it('keeps one a live VM runs, and says so, for a later build to delete', async () => {
      const warned = jest.fn();
      const { image, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: 'UPDATED', latestActiveImageVersion: '11.0' }),
        ListMicrovmImageVersionsCommand: () => ({ items: versions(12) }),
        ListMicrovmsCommand: () => ({
          items: [
            { microvmId: 'up', imageVersion: '1.0', state: 'SUSPENDED' },
            { microvmId: 'gone', imageVersion: '2.0', state: 'TERMINATED' },
          ],
        }),
        UpdateMicrovmImageCommand: () => ({ imageVersion: '12.0' }),
      });
      jest.spyOn(image['log'], 'warn').mockImplementation(warned);

      await build(image);

      expect(deleted(sent)).toEqual(['2.0']);
      expect(warned).toHaveBeenCalledWith('Image Version In Use', { version: '1.0' });
    });

    it('leaves a build built when deleting fails', async () => {
      const { image, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: 'UPDATED', latestActiveImageVersion: '11.0' }),
        ListMicrovmImageVersionsCommand: () => ({ items: versions(12) }),
        UpdateMicrovmImageCommand: () => ({ imageVersion: '12.0' }),
        DeleteMicrovmImageVersionCommand: () =>
          Promise.reject(Object.assign(new Error('nope'), { name: 'AccessDeniedException' })),
      });

      await expect(build(image)).resolves.toBe(image);

      expect(names(sent)).toContain('DeleteMicrovmImageVersionCommand');
      expect(image.State.Built).toBe(true);
    });

    it('deletes nothing with 10 or fewer', async () => {
      const { image, sent } = setup({
        GetMicrovmImageCommand: () => ({ state: 'UPDATED', latestActiveImageVersion: '9.0' }),
        ListMicrovmImageVersionsCommand: () => ({ items: versions(10) }),
        UpdateMicrovmImageCommand: () => ({ imageVersion: '10.0' }),
      });

      await build(image);

      expect(deleted(sent)).toEqual([]);
    });
  });

  it('refuses an image with no platform digest to name it by', async () => {
    const { image } = setup({}, { ...PULLED, Source: undefined });

    await expect(build(image)).rejects.toThrow('has no linux/amd64 digest');
  });
});
