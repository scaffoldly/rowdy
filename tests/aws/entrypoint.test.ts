describe('ROWDY_ENTRYPOINT', () => {
  const original = process.env.ROWDY_ENTRYPOINT;
  afterEach(() => {
    if (original === undefined) delete process.env.ROWDY_ENTRYPOINT;
    else process.env.ROWDY_ENTRYPOINT = original;
  });

  // Read once, as the process starts: each case loads it afresh.
  const entrypoint = (value: string | undefined): string[] => {
    if (value === undefined) delete process.env.ROWDY_ENTRYPOINT;
    else process.env.ROWDY_ENTRYPOINT = value;
    let loaded: string[] = [];
    jest.isolateModules(() => {
      loaded = (jest.requireActual('../../src/aws/shared') as typeof import('../../src/aws/shared')).ROWDY_ENTRYPOINT;
    });
    return loaded;
  };

  it("is none, so the image's own ENTRYPOINT stands, if and only if it's the empty string", () => {
    expect(entrypoint('')).toEqual([]);
  });

  it("is rowdy's when it's unset", () => {
    expect(entrypoint(undefined)).toEqual(['/usr/local/bin/rowdy', '--']);
  });

  it('is its words when it has any', () => {
    expect(entrypoint('/usr/local/bin/tunneld -- /tunneld-entrypoint.sh')).toEqual([
      '/usr/local/bin/tunneld',
      '--',
      '/tunneld-entrypoint.sh',
    ]);
  });
});
