# SDK

`@scaffoldly/rowdy` can be used as a library from Node, for work the CLI and the GitHub Action don't
cover. It is published under the `beta` tag:

```sh
npm install @scaffoldly/rowdy@beta
```

It needs Node 20 or later.

| Import                           | What it does                                             | Docs                                    |
| -------------------------------- | -------------------------------------------------------- | --------------------------------------- |
| `@scaffoldly/rowdy/sandbox`      | Runs commands in a container on AWS, from your own code. | [sdk/sandbox.md](sdk/sandbox.md)        |
| `@scaffoldly/rowdy/sandbox/core` | A sandbox's defaults and errors, with no AWS clients.    | [sdk/sandbox.md](sdk/sandbox.md#errors) |

## AWS credentials

The SDK uses the AWS SDK's usual credential and region chain, so anything that works for the `aws`
CLI works here: `AWS_PROFILE`, `AWS_REGION`, an instance or task role, and so on. It acts as those
credentials, and creates what it needs in that account and region.

For what those credentials need for `aws.microvm`, and a permissions boundary that keeps them from acting
as an administrator, see [sdk/iam.md](sdk/iam.md).

Credentials of your own, like a caller's from `AssumeRoleWithWebIdentity`, go in the `credentials`
option of `Sandbox.create`, `Sandbox.get` and `Sandbox.list`. It takes the same credential providers
as the AWS SDK, so `fromWebToken` and its siblings from `@aws-sdk/credential-providers` work as they are:

```ts
import { fromWebToken } from '@aws-sdk/credential-providers';
import { Sandbox } from '@scaffoldly/rowdy/sandbox';

const credentials = fromWebToken({ roleArn, webIdentityToken: token, roleSessionName: 'caller' });
const sandbox = await Sandbox.create({ image: 'node:24', credentials });
```

- They reach every AWS client that sandbox uses. That covers the image copy, the build, starting the VM,
  and reading command output, and nothing else in the process.
- They're asked for once, when the sandbox is made, and that sandbox's clients all share the result.
  Halfway to their `expiration`, the next client to need them asks again, once for all of them. A failed
  ask fails only the clients waiting on it, and the next one tries again.
- They never reach the sandbox: not its `env`, and not a command's.
- Left out, the AWS SDK's own chain applies, as above. Region still comes from that chain either way.

## Logging

Your program's stdout and stderr stay yours: by default, a sandbox logs nothing. A `logLevel` on `Sandbox.create`,
`get`, `list` or `delete` writes its logs and its traces' lines to stderr at that level. A `loggerProvider` sends them
to an OpenTelemetry logger provider instead, and `null` to rowdy's default logger, on stdout. Both are kept for the
process: later calls that leave them out use them too.

Each call of `Sandbox.create`, `get`, `list` and `delete` logs a `Span Ended` line, at `warn` when it failed. Once a
call has asked for logs, the variables in [Logging](../README.md#logging) set the level a `logLevel` leaves out:
`ROWDY_LOG_LEVEL`, `ROWDY_DEBUG` and `ROWDY_TRACE`.

```ts
await Sandbox.create({ logLevel: 'warn' }); // rowdy's warnings and errors, on stderr
```

Each line's `component` is the class that wrote it.
