import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { PassThrough } from 'stream';
import { Subject } from 'rxjs';
import { EXEC_LOG, EXEC_STREAM, ShellExit, ShellProxy, ShellResponse } from '../src/proxy/shell';

type Line = { cmd: string; seq: number; stream: number; data: string; dropped?: boolean };

describe('exec log', () => {
  const { chunk, limit } = EXEC_LOG;
  let lines: Line[];
  let write: jest.SpiedFunction<typeof process.stdout.write>;
  let flush: () => void;

  const start = (
    spawned: { pid?: number; startedAt?: number } = {}
  ): {
    stdout: PassThrough;
    stderr: PassThrough;
    exit: Subject<ShellExit>;
    chunks: unknown[];
    timings: object[];
    ended: jest.Mock;
  } => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const exit = new Subject<ShellExit>();
    const shell = Object.assign(exit, {
      fds: { stdout, stderr },
      startedAt: performance.now(),
      ...spawned,
    }) as unknown as ShellResponse;
    const chunks: unknown[] = [];
    const timings: object[] = [];
    const ended = jest.fn();
    // Timing frames apart from the command's: they're the host's.
    const response = {
      next: (chunk: { data: Buffer }) =>
        chunk.data.readUInt8(0) === EXEC_STREAM.TIMING
          ? timings.push(JSON.parse(chunk.data.subarray(8).toString()))
          : chunks.push(chunk),
      complete: ended,
      error: () => {},
    };
    ShellProxy.prototype['multiplex'].call({}, 'cmd-1', shell, response as never);
    return { stdout, stderr, exit, chunks, timings, ended };
  };

  const decoded = (stream: number): string =>
    lines
      .filter((line) => line.stream === stream)
      .map(({ data }) => Buffer.from(data, 'base64').toString())
      .join('');

  beforeEach(() => {
    lines = [];
    flush = () => {};
    write = jest.spyOn(process.stdout, 'write').mockImplementation(((text: string, done?: () => void) => {
      if (text) lines.push(JSON.parse(text)[EXEC_LOG.key]);
      flush = done ?? flush;
      return true;
    }) as never);
  });

  afterEach(() => {
    write.mockRestore();
    Object.assign(EXEC_LOG, { chunk, limit });
  });

  it('logs each stream under the command, in order', () => {
    const { stdout, stderr, exit } = start();

    stdout.emit('data', Buffer.from('out'));
    stderr.emit('data', Buffer.from('err'));
    exit.next({ code: 3 });

    expect(lines.map(({ cmd, seq, stream }) => [cmd, seq, stream])).toEqual([
      ['cmd-1', 0, EXEC_STREAM.STDOUT],
      ['cmd-1', 1, EXEC_STREAM.STDERR],
      ['cmd-1', 2, EXEC_STREAM.EXIT],
    ]);
    expect(decoded(EXEC_STREAM.STDOUT)).toBe('out');
    expect(JSON.parse(decoded(EXEC_STREAM.EXIT))).toEqual({ code: 3 });
  });

  it('ends the response only once stdout has drained', () => {
    const { exit, ended } = start();

    exit.next({ code: 0 });
    exit.complete();
    expect(ended).toHaveBeenCalledTimes(0);

    flush();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('tells the caller when the command was spawned, with its pid, then when it first wrote, and logs neither', () => {
    const before = Date.now();
    const { stdout, stderr, timings } = start({ pid: 25, startedAt: performance.now() });

    expect(timings).toEqual([{ spawned: expect.any(Number), pid: 25 }]);
    stdout.emit('data', Buffer.from('out'));
    stderr.emit('data', Buffer.from('err'));

    expect(timings).toEqual([{ spawned: expect.any(Number), pid: 25 }, { output: expect.any(Number) }]);
    const [{ spawned }, { output }] = timings as [{ spawned: number }, { output: number }];
    expect(spawned).toBeGreaterThanOrEqual(before - 1);
    expect(output).toBeGreaterThanOrEqual(spawned);
    expect(lines.map(({ stream }) => stream)).not.toContain(EXEC_STREAM.TIMING);
  });

  it('still sends every frame to the response', () => {
    const { stdout, chunks } = start();

    stdout.emit('data', Buffer.from('out'));

    expect(chunks).toHaveLength(1);
  });

  it('splits a big chunk so a line fits an event', () => {
    EXEC_LOG.chunk = 4;
    const { stdout } = start();

    stdout.emit('data', Buffer.from('0123456789'));

    expect(lines.map(({ data }) => Buffer.from(data, 'base64').toString())).toEqual(['0123', '4567', '89']);
  });

  it('stops logging at the limit, says so once, and still logs the exit', () => {
    EXEC_LOG.limit = 4;
    const { stdout, exit, chunks } = start();

    stdout.emit('data', Buffer.from('12345'));
    stdout.emit('data', Buffer.from('6789'));
    exit.next({ code: 0 });

    expect(lines.filter(({ dropped }) => dropped)).toHaveLength(1);
    expect(decoded(EXEC_STREAM.STDOUT)).toBe('12345');
    expect(decoded(EXEC_STREAM.EXIT)).toBe('{"code":0}');
    expect(chunks).toHaveLength(3);
  });
});
