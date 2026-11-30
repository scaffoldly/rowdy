import { execFile } from 'child_process';
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

// What the SDK can reach, as a host bundling it would.
const graph = async (entry: string): Promise<string[]> => {
  const { metafile } = await build({
    entryPoints: [join(__dirname, '..', entry)],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    packages: 'external',
    logLevel: 'silent',
  });
  return Object.keys(metafile.inputs).filter((file) => file.startsWith('src/'));
};

describe("the SDK's logging", () => {
  it.each(['src/sandbox/index.ts', 'src/sandbox/core.ts'])(
    '%s never reaches the process-wide logger, so a sandbox logs only where its host asked',
    async (entry) => {
      const files = await graph(entry);

      expect(files.length).toBeGreaterThan(0);
      expect(files).not.toContain('src/runtime-log.ts');
      const shared = files.filter((file) =>
        /\bimport\s*\{[^}]*\blog\b[^}]*\}\s*from\s*'@scaffoldly\/rowdy-cdk'|@Trace\(\)/.test(
          readFileSync(join(__dirname, '..', file), 'utf8')
        )
      );
      expect(shared).toEqual([]);
    },
    60_000
  );

  // Its own process: the instrumentation is one per process, and its options stick.
  const host = async (options: string): Promise<{ stdout: string; stderr: string }> => {
    const dir = mkdtempSync(join(tmpdir(), 'rowdy-logs-'));
    try {
      const outfile = join(dir, 'host.cjs');
      await build({
        stdin: {
          contents: `import { Sandbox } from './src/sandbox/index';
            Sandbox.get({ name: 'not:a-sandbox' ${options} }).catch(() => undefined);`,
          resolveDir: join(__dirname, '..'),
          loader: 'ts',
        },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outfile,
        logLevel: 'silent',
      });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AWS_|ROWDY_)/.test(key)));
      return await promisify(execFile)(process.execPath, [outfile], { env, timeout: 60_000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('writes nothing to stdout or stderr when a call gives neither logLevel nor loggerProvider', async () => {
    await expect(host('')).resolves.toEqual({ stdout: '', stderr: '' });
  }, 90_000);

  it('writes to stderr once a call gives a logLevel', async () => {
    const { stdout, stderr } = await host(", logLevel: 'warn'");

    expect(stdout).toBe('');
    expect(stderr).toMatch(/Span Ended/);
  }, 90_000);

  it("doesn't export the process-wide logger from rowdy's own log module", async () => {
    const log = await import('../src/log');

    expect('log' in log).toBe(false);
  });
});
