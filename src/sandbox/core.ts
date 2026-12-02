/**
 * What a host needs of rowdy's sandboxes without their runtimes: the defaults and sizes a sandbox takes, rowdy's own
 * port in a microVM, and its errors, said for a person. It loads no AWS client, so a host like a Cloudflare Worker can
 * import it for little.
 *
 * @module
 */
import type { SandboxLookup } from '.';
import { HOOKS_PORT } from '../aws/microvm/hooks';
import { SandboxUrlImpl } from './internal/url';
export { DEFAULTS, SANDBOX_MEMORY, SandboxError } from './internal/compute';
/** rowdy's own port in a microVM. A `url()` token for it can run any command, so never hand one out. */
export { HOOKS_PORT };
export { describeError, humanize, OUT_OF_REQUESTS, type ErrorDescription } from '../aws/errors';
/** What a frame's `stream` says: a runtime's `exec` builds its frames with these. */
export { EXEC_STREAM } from '../proxy/frames';

/** Where to reach a port in the sandbox, and what to send with each request. */
export interface SandboxUrl<T extends Date | string = Date> {
  /** The VM's endpoint, `https://…`. */
  url: string;
  /** Send both with every request: `X-aws-proxy-auth`, a token for this port only, and `X-aws-proxy-port`. */
  headers: Record<string, string>;
  /** When the token stops working. AWS takes it for about a minute longer, so a clock a little behind is fine. */
  expiresAt: T;
  /**
   * `request` forwarded to `url` with `headers`, for a client that can't set them, like a browser, and the response
   * streamed back: renewed past its half-life where it has its sandbox, 410 once expired where it hasn't, and 403 for
   * rowdy's own port, without asking; never the headers in a response.
   */
  proxy(request: Request, options?: { signal?: AbortSignal }): Promise<Response>;
  /**
   * Its fields as JSON keeps them, `expiresAt` an ISO string, with its sandbox's `name`, `runtime` and `meta` when it came
   * from one: all `SandboxUrl.from` needs to make it again, but the `get` that finds its sandbox.
   */
  toJSON(): Omit<SandboxUrl<string>, 'proxy' | 'toJSON'> & {
    /** When its headers were made: it renews them past halfway to `expiresAt`. */
    issuedAt?: string;
    name?: string;
    runtime?: string;
    meta?: Record<string, string>;
  };
}

/** A `SandboxUrl` made again. */
export const SandboxUrl = {
  /**
   * A `SandboxUrl` kept as `json`, its `toJSON()`, made again with what `get` gives for the name, runtime and meta kept
   * with it: its sandbox, or anything with its `url()`, like a host's relay to where its credentials are. It renews its
   * headers through that past their half-life, and comes back already renewed when they're past it. Kept without a name
   * and runtime, or with `get` giving nothing, it's made again with nothing to renew through. Never renewed for rowdy's own port,
   * or none, which is url()'s default and that port: a stash mustn't mint a token that runs any command as root.
   */
  from: async ({
    json,
    get,
  }: {
    /** What it was kept as: its `toJSON()`. */
    json: ReturnType<SandboxUrl['toJSON']>;
    /**
     * What finds its sandbox, or anything that gives a fresh URL for its port, like a relay: `url()` may give its fields
     * alone, `{ url, headers, expiresAt }`, as a relay's JSON has them.
     */
    get: (lookup: SandboxLookup<string>) => Promise<
      | {
          url(
            port: number,
            options?: { signal?: AbortSignal }
          ): Promise<Omit<SandboxUrl<Date | string>, 'proxy' | 'toJSON'>>;
        }
      | undefined
    >;
  }): Promise<SandboxUrl> => {
    const { name, runtime, meta, headers, expiresAt, issuedAt } = json;
    const sandbox = name && runtime ? await get({ name, runtime, meta }) : undefined;
    const port = Number(Object.entries(headers).find(([key]) => key.toLowerCase() === 'x-aws-proxy-port')?.[1]);
    // Without when it was made, at its end.
    const issued = new Date(issuedAt ?? expiresAt).getTime();
    const renewAt = issued + (new Date(expiresAt).getTime() - issued) / 2;
    // One it can't renew now is as kept, with what it renews through: its proxy tries again, and forwards with its
    // headers while they last.
    const renewed =
      sandbox && !(Date.now() < renewAt) && port > 0 && port !== HOOKS_PORT
        ? await sandbox.url(port).catch(() => undefined)
        : undefined;
    // What it renews to renews through the same, and is kept as the same sandbox's.
    return renewed
      ? new SandboxUrlImpl({ name, runtime, meta, ...renewed }, sandbox)
      : new SandboxUrlImpl(json, sandbox);
  },
};
