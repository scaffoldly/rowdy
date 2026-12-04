import type { Sandbox, SandboxPromise } from '..';
import type { SandboxImpl } from './sandbox';

export class SandboxPromiseImpl<R extends string = string> implements SandboxPromise<R>, Promise<SandboxImpl<R>> {
  readonly [Symbol.toStringTag] = 'SandboxPromise';

  constructor(private created: Promise<SandboxImpl<R>>) {
    // Its methods can be called later, so a failed create isn't an unhandled rejection meanwhile. Awaiting it, or a
    // call, still rejects.
    this.created.catch(() => {});
  }

  // The sandbox's own methods, each once it's there. A failed create is each call's error.
  readonly runCommand = ((...args: unknown[]) =>
    this.created.then((sandbox) =>
      (sandbox.runCommand as (...args: unknown[]) => ReturnType<Sandbox<R>['runCommand']>)(...args)
    )) as Sandbox<R>['runCommand'];
  readonly output: Sandbox<R>['output'] = (...args) => this.created.then((sandbox) => sandbox.output(...args));
  readonly writeFiles: Sandbox<R>['writeFiles'] = (...args) =>
    this.created.then((sandbox) => sandbox.writeFiles(...args));
  readonly readFileToBuffer: Sandbox<R>['readFileToBuffer'] = (...args) =>
    this.created.then((sandbox) => sandbox.readFileToBuffer(...args));
  readonly mkDir: Sandbox<R>['mkDir'] = (...args) => this.created.then((sandbox) => sandbox.mkDir(...args));
  readonly url: Sandbox<R>['url'] = (...args) => this.created.then((sandbox) => sandbox.url(...args));
  readonly putSecret: Sandbox<R>['putSecret'] = (...args) => this.created.then((sandbox) => sandbox.putSecret(...args));
  // Once it's created; called off before then, it's never subscribed.
  readonly onPayload: Sandbox<R>['onPayload'] = (options, callback) => {
    let off: (() => void) | undefined;
    let done = false;
    this.created.then(
      (sandbox) => {
        if (!done) off = sandbox.onPayload(options, callback);
      },
      // A failed create is every call's error, the awaited sandbox's included.
      () => undefined
    );
    return () => {
      done = true;
      off?.();
    };
  };
  readonly listSecrets: Sandbox<R>['listSecrets'] = (...args) =>
    this.created.then((sandbox) => sandbox.listSecrets(...args));
  readonly refresh: Sandbox<R>['refresh'] = () => this.created.then((sandbox) => sandbox.refresh());
  readonly stop: Sandbox<R>['stop'] = () => this.created.then((sandbox) => sandbox.stop());
  readonly suspend: Sandbox<R>['suspend'] = () => this.created.then((sandbox) => sandbox.suspend());
  readonly resume: Sandbox<R>['resume'] = () => this.created.then((sandbox) => sandbox.resume());
  readonly delete: Sandbox<R>['delete'] = () => this.created.then((sandbox) => sandbox.delete());

  then<Fulfilled = SandboxImpl<R>, Rejected = never>(
    onfulfilled?: ((value: SandboxImpl<R>) => Fulfilled | PromiseLike<Fulfilled>) | null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onrejected?: ((reason: any) => Rejected | PromiseLike<Rejected>) | null
  ): Promise<Fulfilled | Rejected> {
    return this.created.then(onfulfilled, onrejected);
  }

  catch<Rejected = never>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onrejected?: ((reason: any) => Rejected | PromiseLike<Rejected>) | null
  ): Promise<SandboxImpl<R> | Rejected> {
    return this.created.catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<SandboxImpl<R>> {
    return this.created.finally(onfinally);
  }
}
