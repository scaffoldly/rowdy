import { MicrovmRuntime } from '../../src/aws/microvm/compute';
import * as shared from '../../src/aws/shared';
import { ComputeSpec } from '../../src/sandbox/internal/compute';
import { SandboxImpl } from '../../src/sandbox/internal/sandbox';
import { Runtime } from '../../src/sandbox';

describe('ROWDY_PLATFORM', () => {
  const original = process.env.ROWDY_PLATFORM;
  afterEach(() => {
    jest.restoreAllMocks();
    if (original === undefined) delete process.env.ROWDY_PLATFORM;
    else process.env.ROWDY_PLATFORM = original;
  });

  // Read once, as the process starts: each case loads it afresh.
  const platform = (value: string | undefined): string => {
    if (value === undefined) delete process.env.ROWDY_PLATFORM;
    else process.env.ROWDY_PLATFORM = value;
    let loaded = '';
    jest.isolateModules(() => {
      loaded = (jest.requireActual('../../src/aws/shared') as typeof shared).ROWDY_PLATFORM;
    });
    return loaded;
  };

  it.each([undefined, ''])('is linux/amd64 when it is %j', (value) => {
    expect(platform(value)).toBe('linux/amd64');
  });

  it('is what it says', () => {
    expect(platform('linux/arm64')).toBe('linux/arm64');
  });

  it('is refused before anything reaches AWS when it is no platform of a microVM', () => {
    jest.replaceProperty(shared, 'ROWDY_PLATFORM', 'linux/riscv64' as never);

    expect(() => new MicrovmRuntime().assert({})).toThrow('ROWDY_PLATFORM must be linux/amd64 or linux/arm64');
  });

  describe("in a sandbox's name", () => {
    const named = async (runtime: Runtime, value: typeof shared.ROWDY_PLATFORM): Promise<string> => {
      jest.replaceProperty(shared, 'ROWDY_PLATFORM', value);
      let name = '';
      jest.spyOn(MicrovmRuntime.prototype, 'create').mockImplementation(async (spec: ComputeSpec) => {
        name = spec.name;
        throw new Error('not made');
      });
      const { LambdaFunction } =
        jest.requireActual<typeof import('../../src/aws/lambda/index')>('../../src/aws/lambda/index');
      jest.spyOn(LambdaFunction.prototype, 'withName').mockImplementation((given) => {
        name = `${given}`;
        throw new Error('not made');
      });
      await expect(SandboxImpl.create({ runtime })).rejects.toThrow('not made');
      jest.restoreAllMocks();
      return name;
    };

    it('leaves linux/amd64 the name it had', async () => {
      expect(await named('aws.microvm', 'linux/amd64')).toBe('sandbox-55fbc7466f');
    });

    it('sets a microVM of another platform apart', async () => {
      expect(await named('aws.microvm', 'linux/arm64')).not.toBe(await named('aws.microvm', 'linux/amd64'));
    });

    it("isn't in a function's, which runs linux/amd64 alone", async () => {
      expect(await named('aws.lambda', 'linux/arm64')).toBe(await named('aws.lambda', 'linux/amd64'));
    });
  });
});
