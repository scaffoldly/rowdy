import { prebuiltName } from '../../../src/aws/microvm/index';
import { SANDBOX_MEMORY } from '../../../src/sandbox/internal/compute';

describe('prebuiltName', () => {
  const DIGEST = 'a'.repeat(64);
  const HASH = 'b'.repeat(64);
  const base = {
    repository: 'tunneld-it/sandbox-images/sandbox',
    tag: 'fedora',
    platform: 'linux/amd64' as const,
    memory: 1024,
    capabilities: 'privileged' as const,
    digest: DIGEST,
    hash: HASH,
  };
  const named = (given: Partial<Parameters<typeof prebuiltName>[0]>): string =>
    prebuiltName({ ...base, ...given }).name;
  // What AWS is given, as rowdy keeps it: lowercase letters and digits, single dashes between, 64 at most.
  const SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

  describe('its parts', () => {
    it('is the name given, then the architecture, memory and capabilities', () => {
      expect(named({ name: 'sandbox-fedora' })).toBe('sandbox-fedora-amd64-1024-privileged');
    });

    it.each([
      ['linux/amd64', 'amd64'],
      ['linux/arm64', 'arm64'],
    ] as const)('says %s as %s', (platform, arch) => {
      expect(named({ name: 'box', platform })).toBe(`box-${arch}-1024-privileged`);
    });

    it.each(SANDBOX_MEMORY)('says %d MB as its number', (memory) => {
      expect(named({ name: 'box', memory })).toBe(`box-amd64-${memory}-privileged`);
    });

    it.each(['privileged', 'standard'] as const)('says %s capabilities as the word', (capabilities) => {
      expect(named({ name: 'box', capabilities })).toBe(`box-amd64-1024-${capabilities}`);
    });

    it('takes no tag into a name given', () => {
      expect(named({ name: 'box', tag: 'latest' })).toBe('box-amd64-1024-privileged');
    });

    it('is a different name for each architecture, memory and capabilities, and the same for the same', () => {
      const all = (['linux/amd64', 'linux/arm64'] as const).flatMap((platform) =>
        SANDBOX_MEMORY.flatMap((memory) =>
          (['privileged', 'standard'] as const).map((capabilities) => named({ platform, memory, capabilities }))
        )
      );

      expect(new Set(all).size).toBe(2 * SANDBOX_MEMORY.length * 2);
      expect(named({})).toBe(named({}));
    });
  });

  describe('without a name', () => {
    it("is the repository's last part and its tag", () => {
      expect(named({})).toBe('sandbox-fedora-amd64-1024-privileged');
    });

    it.each([
      ['library/ubuntu', 'latest', 'ubuntu-latest'],
      ['ubuntu', '24.04', 'ubuntu-24-04'],
      ['a/b/c/d', 'v1', 'd-v1'],
    ])('names %s:%s %s', (repository, tag, first) => {
      expect(named({ repository, tag })).toBe(`${first}-amd64-1024-privileged`);
    });

    it('leaves out a tag rowdy made up for an image asked for by digest', () => {
      expect(named({ tag: `untagged-${'c'.repeat(12)}` })).toBe('sandbox-amd64-1024-privileged');
    });

    it('keeps a tag that only starts like one rowdy made up', () => {
      expect(named({ tag: 'untaggedish' })).toBe('sandbox-untaggedish-amd64-1024-privileged');
    });

    it.each([undefined, ''])('is the repository alone with a tag of %p', (tag) => {
      expect(named({ tag })).toBe('sandbox-amd64-1024-privileged');
    });

    it.each(['', '   ', '___', '---', '..', 'ü', '🙂'])(
      'falls back from a name of %p, which leaves nothing',
      (name) => {
        expect(named({ name })).toBe('sandbox-fedora-amd64-1024-privileged');
      }
    );

    it('is `image` when neither a name nor the repository leaves anything', () => {
      expect(named({ name: '__', repository: 'org/___', tag: '..' })).toBe('image-amd64-1024-privileged');
    });
  });

  describe('as AWS takes it', () => {
    it.each([
      ['Sandbox-Fedora', 'sandbox-fedora'],
      ['sandbox_fedora', 'sandbox-fedora'],
      ['sandbox.fedora', 'sandbox-fedora'],
      ['sandbox fedora', 'sandbox-fedora'],
      ['sandbox:fedora', 'sandbox-fedora'],
      ['ghcr.io/org/sandbox', 'ghcr-io-org-sandbox'],
      ['sandbox@sha256', 'sandbox-sha256'],
      ['a--__..b', 'a-b'],
      ['--sandbox--', 'sandbox'],
      ['sändbox', 's-ndbox'],
      ['sandbox🙂fedora', 'sandbox-fedora'],
      ['SANDBOX', 'sandbox'],
      ['123', '123'],
    ])('makes %p %p', (name, first) => {
      expect(named({ name })).toBe(`${first}-amd64-1024-privileged`);
    });

    it('takes a name of exactly 64', () => {
      const name = named({ name: 'x'.repeat(41), platform: 'linux/arm64', memory: 16384 });

      expect(name).toHaveLength(64);
      expect(name).toBe(`${'x'.repeat(41)}-arm64-16384-privileged`);
    });

    it('refuses a name past 64, never cutting it', () => {
      expect(() => named({ name: 'x'.repeat(42), platform: 'linux/arm64', memory: 16384 })).toThrow(
        new RangeError(
          `A prebuilt image's name is at most 64 characters, not 65: ${'x'.repeat(42)}-arm64-16384-privileged`
        )
      );
    });

    it('counts the name as it comes out, not as it was given', () => {
      // 60 given, 41 once its runs of dashes are one.
      const given = `${'x'.repeat(20)}${'-'.repeat(20)}${'x'.repeat(20)}`;

      expect(named({ name: given, platform: 'linux/arm64', memory: 16384 })).toBe(
        `${'x'.repeat(20)}-${'x'.repeat(20)}-arm64-16384-privileged`
      );
    });

    it('refuses a fallback past 64 too', () => {
      expect(() => named({ repository: `org/${'r'.repeat(40)}`, tag: 't'.repeat(40) })).toThrow(RangeError);
    });

    it('is always a name AWS takes, whatever it is given', () => {
      // A fixed sequence, so a failure is the same every run.
      let seed = 7;
      const next = (): number => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
      const CHARS = 'aZ09-_./:@ ü🙂\t';
      const text = (): string =>
        Array.from({ length: next() % 120 }, () => [...CHARS][next() % [...CHARS].length]).join('');

      let names = 0;
      let refused = 0;
      for (let i = 0; i < 500; i++) {
        const given = {
          name: next() % 3 ? text() : undefined,
          repository: text(),
          tag: next() % 2 ? text() : undefined,
          platform: next() % 2 ? ('linux/amd64' as const) : ('linux/arm64' as const),
          memory: SANDBOX_MEMORY[next() % SANDBOX_MEMORY.length]!,
          capabilities: next() % 2 ? ('privileged' as const) : ('standard' as const),
        };
        // A name or a RangeError, never a name AWS wouldn't take.
        let name: string | undefined;
        try {
          name = named(given);
        } catch (error) {
          expect(error).toBeInstanceOf(RangeError);
          refused++;
          continue;
        }

        expect(name.length).toBeLessThanOrEqual(64);
        expect(name).toMatch(SHAPE);
        names++;
      }
      // Both ways, many times over.
      expect(names).toBeGreaterThan(50);
      expect(refused).toBeGreaterThan(50);
    });
  });

  describe('its description', () => {
    it('says the digest and the spec hash', () => {
      expect(prebuiltName(base).description).toBe(`sha256:${DIGEST} spec:${HASH}`);
    });

    it('is the same whatever the image is named', () => {
      expect(prebuiltName({ ...base, name: 'one' }).description).toBe(
        prebuiltName({ ...base, name: 'two' }).description
      );
    });

    it('differs with the digest or the hash', () => {
      const { description } = prebuiltName(base);

      expect(prebuiltName({ ...base, digest: 'c'.repeat(64) }).description).not.toBe(description);
      expect(prebuiltName({ ...base, hash: 'c'.repeat(64) }).description).not.toBe(description);
    });
  });
});
