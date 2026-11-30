import type { Sandbox, SandboxPromise } from '..';
import type { SandboxImpl } from './sandbox';

export class SandboxPromiseImpl implements SandboxPromise<string>, Promise<SandboxImpl> {
  readonly [Symbol.toStringTag] = 'SandboxPromise';

  constructor(private created: Promise<SandboxImpl>) {
    // Its methods can be called later, so a failed create isn't an unhandled rejection meanwhile. Awaiting it, or a
    // call, still rejects.
    this.created.catch(() => {});
  }

  // The sandbox's own methods, each once it's there. A failed create is each call's error.
  readonly runCommand = ((...args: unknown[]) =>
    this.created.then((sandbox) =>
      (sandbox.runCommand as (...args: unknown[]) => ReturnType<Sandbox<string>['runCommand']>)(...args)
    )) as Sandbox<string>['runCommand'];
  readonly output: Sandbox<string>['output'] = (...args) => this.created.then((sandbox) => sandbox.output(...args));
  readonly writeFiles: Sandbox<string>['writeFiles'] = (...args) =>
    this.created.then((sandbox) => sandbox.writeFiles(...args));
  readonly readFileToBuffer: Sandbox<string>['readFileToBuffer'] = (...args) =>
    this.created.then((sandbox) => sandbox.readFileToBuffer(...args));
  readonly mkDir: Sandbox<string>['mkDir'] = (...args) => this.created.then((sandbox) => sandbox.mkDir(...args));
  readonly url: Sandbox<string>['url'] = (...args) => this.created.then((sandbox) => sandbox.url(...args));
  readonly refresh: Sandbox<string>['refresh'] = () => this.created.then((sandbox) => sandbox.refresh());
  readonly stop: Sandbox<string>['stop'] = () => this.created.then((sandbox) => sandbox.stop());
  readonly suspend: Sandbox<string>['suspend'] = () => this.created.then((sandbox) => sandbox.suspend());
  readonly resume: Sandbox<string>['resume'] = () => this.created.then((sandbox) => sandbox.resume());
  readonly delete: Sandbox<string>['delete'] = () => this.created.then((sandbox) => sandbox.delete());

  then<Fulfilled = SandboxImpl, Rejected = never>(
    onfulfilled?: ((value: SandboxImpl) => Fulfilled | PromiseLike<Fulfilled>) | null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onrejected?: ((reason: any) => Rejected | PromiseLike<Rejected>) | null
  ): Promise<Fulfilled | Rejected> {
    return this.created.then(onfulfilled, onrejected);
  }

  catch<Rejected = never>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onrejected?: ((reason: any) => Rejected | PromiseLike<Rejected>) | null
  ): Promise<SandboxImpl | Rejected> {
    return this.created.catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<SandboxImpl> {
    return this.created.finally(onfinally);
  }
}
