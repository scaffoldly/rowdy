import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import {
  BehaviorSubject,
  catchError,
  defer,
  EMPTY,
  fromEvent,
  map,
  merge,
  mergeMap,
  NEVER,
  Observable,
  of,
  race,
  repeat,
  ReplaySubject,
  Subscription,
  switchMap,
  take,
  takeUntil,
  tap,
  timer,
} from 'rxjs';
import { Routes } from './routes';
import { defaultPort, originOf } from './cdn';
import { ILoggable, isLevel, Level, Logger, mask, maskEnv, maskJson, Trace } from './log';
import { runtimeLog as log } from './runtime-log';
import { ExitContext, ShellExit, ShellProxy, ShellRequest } from './proxy/shell';
import { ShellPipeline } from './shell/pipeline';
import { Pipeline, Request, Result } from './pipeline';
import { LambdaPipeline } from './aws/lambda';
import { MicrovmPipeline } from './aws/microvm';
import { MicrovmImage } from './aws/microvm/index';
import { SandboxEnvironment } from './sandbox/internal/environment';
import { DEFAULTS, SANDBOX_MEMORY } from './sandbox/internal/compute';
import packageJson from '../package.json';
import { ABORT } from './abort';
import { Rowdy } from './api';
import { isatty } from 'tty';
import { LambdaFunction } from './aws/lambda/index';
import {
  applyVfs,
  LINUX_ERRNO,
  LocalAdapter,
  P9Server,
  S3Adapter,
  VfsAdapter,
  VFS_BACKING,
  VFS_SOCKET,
  wire,
} from '@scaffoldly/rowdy-vfs';
import { Volume } from './routes';
import { LambdaImageService } from './aws/lambda/image';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { parseSecrets } from './secrets';
import { dirname, join } from 'path';
import { internalIpV4Sync } from 'internal-ip';
import { deployFailedSummary, deploySummary, writeGithubOutput, writeGithubSummary } from './util/github';
import { isStaticElf, programOf } from './util/elf';
import { deploySources, layerSources } from './api/internal/sources';
import { concurrency } from './concurrency';

export type { Secrets } from './secrets';
type Args = yargs.ArgumentsCamelCase<
  {
    debug: boolean;
  } & {
    trace: boolean;
  } & {
    routes: string | undefined;
  } & {
    registry: string | undefined;
  } & {
    port: number | undefined;
  } & {
    workdir: string | undefined;
  } & {
    volumes: string | undefined;
  } & {
    volume: string | Array<string> | undefined;
  }
>;

const entrypoint = <T>(
  argv: yargs.Argv<T>
): yargs.Argv<
  T & {
    routes: string | undefined;
  } & {
    registry: string | undefined;
  } & {
    workdir: string | undefined;
  } & {
    volumes: string | undefined;
  } & {
    volume: string | Array<string> | undefined;
  }
> => {
  const modified = argv
    .option('routes', {
      type: 'string',
      description: 'Path to, or inline YAML/JSON of, a Routes manifest (also accepts file:// and data:).',
      global: false,
      group: 'Entrypoint:',
    })
    .option('registry', {
      type: 'string',
      description: 'Image registry to use for pushing and serving images.',
      global: false,
      group: 'Entrypoint:',
    })
    .option('workdir', {
      type: 'string',
      description: 'Directory to run the command in. Stays in the current directory if it cannot be entered.',
      global: false,
      group: 'Entrypoint:',
    })
    .option('volumes', {
      type: 'string',
      description: 'Volumes to add to the Routes manifest: a YAML list, or one per line',
      global: false,
      group: 'Entrypoint:',
    })
    .option('volume', {
      alias: 'v',
      type: 'string',
      description:
        'A volume, as in docker run -v: <scheme>://<locator>:<mountpoint>[:<flags>], or /host/path:<mountpoint>. Repeatable',
      global: false,
      group: 'Entrypoint:',
    });
  return modified;
};

// More than any one report holds: a report lists at most 256 threads, and each process that crashes adds one.
const FAULT_REPORT_LINES = 4096;

export type ProcessEnv = Record<
  | 'HTTP_HOST'
  | 'HTTP_HOSTNAME'
  | 'HTTP_ORIGIN'
  | 'HTTP_PORT'
  | 'HTTP_PROTO'
  | 'HTTP_UA'
  | 'NET_PRIVATE_IPV4'
  | 'ROWDY_VFS'
  | 'LD_PRELOAD'
  | 'VFS_PREFIX'
  | 'VFS_BACKING'
  | 'VFS_SOCKET'
  | 'VFS_MOUNTS'
  | 'VFS_FAULT_REPORT'
  | 'VFS_FAULT_FILE',
  string | undefined
>;

// Logged unmasked: request and network facts, never credentials.
const PLAIN_ENV: ReadonlySet<keyof ProcessEnv> = new Set<keyof ProcessEnv>([
  'HTTP_HOST',
  'HTTP_HOSTNAME',
  'HTTP_ORIGIN',
  'HTTP_PORT',
  'HTTP_PROTO',
  'HTTP_UA',
  'NET_PRIVATE_IPV4',
]);

/** Environment inside a host program: its own arguments, default none, and what aborts it. */
export interface LibraryOptions {
  argv?: string[];
  signal?: AbortSignal;
}

export class Environment implements ILoggable {
  // How long a graceful shutdown gets after the command exits before rowdy exits outright.
  static readonly EXIT_GRACE_MS = 2000;

  static get CONCURRENCY(): number {
    return concurrency();
  }

  public abort: AbortController;
  public readonly signal: AbortSignal;
  public readonly bin = Object.keys(packageJson.bin)[0];

  private _pipelines: Pipeline[] = [new LambdaPipeline(this), new MicrovmPipeline(this)];
  private _subscriptions: Subscription[] = [];
  private _routes: Routes;
  private _command?: string[] | undefined;
  private _commandExit = new ReplaySubject<ShellExit>(1);
  // The last request rowdy took, as its log line shows it: on Lambda, the invocation in flight.
  private _lastRequest = new BehaviorSubject<string>('');
  // Where the shim appends its fault report (VFS_FAULT_FILE), when the report is on.
  private _faultFile?: string;
  private _envVars = new ReplaySubject<{ name: keyof ProcessEnv; value: ProcessEnv[keyof ProcessEnv] }>();
  private _rowdy: Rowdy;
  private _port?: number;
  private _registry: string | undefined;
  private _vfs?: Promise<P9Server>;

  /**
   * Without `library`, this is rowdy's own process: it reads the process's arguments and ROWDY_ variables,
   * announces itself, and shares ABORT. With `library`, it is inside a host program and takes none of that from
   * the host: it aborts alone, or when `library.signal` does.
   */
  constructor(
    public readonly log: Logger,
    library?: LibraryOptions
  ) {
    this.abort = library ? new AbortController() : ABORT;
    this.signal = this.abort.signal;

    this.signal.addEventListener('abort', () => {
      this.log.debug(`Aborting environment: ${this.signal.reason}`);
      this._subscriptions.forEach((s) => s.unsubscribe());
      this._pipelines = [];
    });
    const signal = library?.signal;
    if (signal?.aborted) {
      this.abort.abort(signal.reason);
    }
    signal?.addEventListener('abort', () => this.abort.abort(signal.reason), { once: true });

    this._rowdy = new Rowdy(this.log, this.signal);
    this._routes = Routes.default();
    this.withEnv('HTTP_HOST', 'localhost')
      .withEnv('HTTP_HOSTNAME', 'localhost')
      .withEnv('HTTP_PORT', defaultPort('http'))
      .withEnv('HTTP_PROTO', 'http')
      .withEnv('HTTP_UA', `${packageJson.name}/${packageJson.version}`)
      .withEnv('NET_PRIVATE_IPV4', internalIpV4Sync());

    const cli = yargs(library ? (library.argv ?? []) : hideBin(process.argv))
      .parserConfiguration({ 'populate--': true, 'boolean-negation': true })
      .scriptName(this.bin!);

    const parsed = (library ? cli.env(false) : cli.env(this.bin!.toUpperCase()))
      .version(packageJson.version)
      // DEVNOTE: No `choices`: this also arrives as ROWDY_LOG_LEVEL, and a bad value in a deployed
      // function's environment must fall back to the default rather than fail startup.
      .option('log-level', {
        type: 'string',
        description: 'Log verbosity: error, warn, info, debug or trace (default: info)',
        group: 'Logging:',
      })
      .option('debug', {
        type: 'boolean',
        default: false,
        description: 'Alias for --log-level debug',
        group: 'Logging:',
      })
      .option('trace', {
        type: 'boolean',
        default: false,
        description: 'Alias for --log-level trace',
        group: 'Logging:',
      })
      .command({
        command: '$0',
        describe: 'Start Rowdy as a Docker Entrypoint',
        builder: (yargs) => entrypoint(yargs).usage('$0 [options] -- <command> [args...]'),
        handler: (argv: Partial<Args>) => this.setup(argv),
      })
      .command({
        command: 'serve',
        describe: 'Start Rowdy as a Docker Entrypoint and the Rowdy gRPC server',
        builder: (yargs) =>
          entrypoint(
            yargs
              .option('port', {
                type: 'number',
                default: 7939,
                description: 'Port to listen on',
                global: false,
                group: 'Server:',
              })
              .usage('$0 serve [options] -- <command> [args...]')
          ),
        handler: (argv: Partial<Args>) => this.setup(argv),
      })
      .command({
        command: 'secrets <dir>',
        describe: "Write each secret to a file of its own in <dir>, named for it, as a docker build's secrets",
        builder: (yargs) =>
          yargs
            .positional('dir', { type: 'string', demandOption: true, describe: 'The directory to write them to' })
            .option('secrets', {
              type: 'string',
              description: 'Secrets: NAME=value lines and JSON objects, in any mix; NAME=value lines win',
            }),
        handler: (argv) => {
          const secrets = parseSecrets(argv.secrets ?? '', {
            onEmpty: (name) => this.log.warn('Secret Empty', { name }),
          });
          // Only the directory's owner, the build, reads them.
          mkdirSync(argv.dir, { recursive: true, mode: 0o700 });
          const written = Object.entries(secrets).filter(([name, value]) => {
            // A name is a file's name and a build secret's id: one a JSON key can't make a path of.
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
              this.log.warn('Secret Skipped', { reason: 'Not a NAME of letters, digits and _' });
              return false;
            }
            writeFileSync(join(argv.dir, name), value, { mode: 0o600 });
            return true;
          });
          this.log.info('Secrets Written', { count: written.length });
        },
      })
      // TODO: Re-add 'install' command
      .command({
        command: 'create [options]',
        describe: 'Create a new Rowdy container',
        handler: (_argv: Partial<Args>) => {},
        builder: (yargs) =>
          yargs
            .option('name', {
              describe: 'The name of the container',
              type: 'string',
              group: 'Runtime:',
            })
            .option('memory', {
              describe: 'Memory limit in megabytes',
              default: 256,
              type: 'number',
              group: 'Runtime:',
            })
            .option('cri', {
              type: 'boolean',
              description: 'Enable the CRI service',
              default: false,
              group: 'Runtime:',
            })
            .option('layers-from', {
              type: 'string',
              description:
                "An image whose layers are added to the deployed image, as rowdy's are (public; no Env but PATH). Repeatable",
              group: 'Runtime:',
            })
            .option('routes', {
              type: 'string',
              description: 'Path to, or inline YAML/JSON of, a Routes manifest (also accepts file:// and data:)',
              group: 'Runtime:',
            })
            .option('secrets', {
              type: 'string',
              description: 'Secrets: NAME=value lines and JSON objects, in any mix; NAME=value lines win',
              group: 'Runtime:',
            })
            .option('volumes', {
              type: 'string',
              description: 'Volumes to add to the Routes manifest: a YAML list, or one per line',
              group: 'Runtime:',
            })
            .option('volume', {
              alias: 'v',
              type: 'string',
              description:
                'A volume, as in docker run -v: <scheme>://<locator>:<mountpoint>[:<flags>], or /host/path:<mountpoint>. Repeatable',
              group: 'Runtime:',
            })
            .demandCommand(1, 'Please specify a subcommand')
            .command({
              command: 'aws',
              describe: 'Create a new Rowdy container in AWS',
              handler: (_argv: Partial<Args>) => {},
              builder: (yargs) =>
                yargs
                  .demandCommand(1, 'Please specify a subcommand')
                  .command({
                    command: 'lambda <image> [command...]',
                    describe: 'Create a new Rowdy container in AWS Lambda',
                    builder: (yargs) =>
                      yargs
                        .parserConfiguration({ 'unknown-options-as-args': true })
                        .positional('image', {
                          describe: 'Container image to deploy',
                          type: 'string',
                          demandOption: true,
                        })
                        .positional('command', {
                          describe: 'Command to run in the container',
                          type: 'string',
                          array: true,
                        }),
                    handler: (argv) => {
                      // TODO: Fix logging ability in these early handlers
                      let lambda = new LambdaFunction(
                        'Container',
                        new LambdaImageService(this).withLayersFrom(deploySources(argv['layers-from']))
                      ).withImage(argv.image);

                      // DEVNOTE: The function's environment is merged on update, so the legacy flags
                      // are written explicitly: a function once deployed at debug must not stay there.
                      const level = Environment.levelOf(argv);
                      lambda = lambda
                        .withEnvironment('ROWDY_LOG_LEVEL', level)
                        .withEnvironment('ROWDY_DEBUG', `${level === 'debug' || level === 'trace'}`)
                        .withEnvironment('ROWDY_TRACE', `${level === 'trace'}`);
                      if (argv.command) {
                        lambda = lambda.withCommand(argv.command);
                      }
                      if (argv.name) {
                        lambda = lambda.withName(argv.name);
                      }
                      if (argv.memory) {
                        lambda = lambda.withMemory(argv.memory);
                      }
                      if (argv.cri) {
                        lambda = lambda.withCRI();
                      }
                      if (argv.routes) {
                        lambda = lambda.withRoutes(Routes.fromURL(argv.routes, this.log));
                      }
                      const volumes = Volume.fromArgs(argv);
                      if (volumes.length) {
                        lambda = lambda.withRoutes(Routes.empty().withVolumes(volumes));
                      }
                      if (argv.secrets) {
                        lambda = lambda.withSecrets(argv.secrets);
                      }

                      // TODO: URL True/False
                      // TODO: Stdin/Stdout/Stderr

                      this._subscriptions.push(
                        lambda.observe().subscribe({
                          next: (fn) => this.log.info('State Updated', Environment.flat(fn.State)),
                          error: (error: Error) => {
                            this.log.error('Lambda Function Installation Failed', {
                              name: error.name,
                              error: error.message,
                            });
                            writeGithubSummary(deployFailedSummary(argv.image, error));
                            process.exitCode = 1;
                            this.abort.abort('Installation failed');
                          },
                          complete: () => {
                            this.log.info('Lambda Function Installation Complete');
                            writeGithubOutput('url', lambda.State.FunctionUrl);
                            if (lambda.State.Bucket) {
                              writeGithubOutput('bucket', lambda.State.Bucket);
                            }
                            writeGithubSummary(
                              deploySummary({
                                url: lambda.State.FunctionUrl,
                                image: argv.image,
                                functionArn: lambda.State.FunctionArn,
                                alias: lambda.State.Qualifier,
                                memory: lambda.Status.Configuration?.MemorySize,
                                volumes: lambda.volumes,
                                bucket: lambda.State.Bucket,
                              })
                            );
                          },
                        })
                      );
                    },
                  })
                  .command({
                    command: 'microvm <image>',
                    describe: 'Prebuild a Lambda MicroVMs image for any sandbox to start from',
                    builder: (yargs) =>
                      yargs
                        .positional('image', {
                          describe: 'Container image to build from',
                          type: 'string',
                          demandOption: true,
                        })
                        .option('build', {
                          type: 'boolean',
                          description: 'Build the image only, named and tagged for what it is built from',
                          demandOption: 'Only --build is supported: a sandbox on a MicroVM starts from the SDK',
                        })
                        // An image's memory is fixed when it's built, and a sandbox's default is a microVM's.
                        .option('memory', {
                          describe: 'Memory in megabytes, as a sandbox asks for it',
                          type: 'number',
                          choices: SANDBOX_MEMORY,
                          default: DEFAULTS.memory,
                        })
                        .option('dockerfile', {
                          type: 'string',
                          description:
                            "The Dockerfile the image was built from: its last stage's FROM is tagged on the build",
                        })
                        // The Action's `name` input, as ROWDY_NAME: empty is none.
                        .option('name', {
                          type: 'string',
                          description:
                            "The image's name, before its architecture, memory and capabilities. Defaults to its repository's last part and its tag",
                        })
                        .option('platform', {
                          type: 'string',
                          description: 'The platform to build for, from a multi-platform image',
                          choices: ['linux/amd64', 'linux/arm64'] as const,
                          default: 'linux/amd64' as const,
                        }),
                    handler: (argv) => {
                      const environment = new SandboxEnvironment({
                        signal: this.signal,
                        loggerProvider: { getLogger: () => this.log },
                        logLevel: this.log.level,
                      });
                      const image = new MicrovmImage(environment)
                        .withImage(argv.image, layerSources(argv['layers-from']))
                        .withPlatform(argv.platform)
                        .withMemory(argv.memory)
                        .withPrebuild(argv.name || undefined);
                      if (argv.dockerfile) image.withDockerfile(argv.dockerfile);

                      this._subscriptions.push(
                        image.observe().subscribe({
                          error: (error: Error) => {
                            this.log.error('MicroVM Image Build Failed', { name: error.name, error: error.message });
                            writeGithubSummary(deployFailedSummary(argv.image, error));
                            process.exitCode = 1;
                            this.abort.abort('Build failed');
                          },
                          complete: () => {
                            const status = image.State.Built ? 'built' : 'reused';
                            this.log.info(`MicroVM Image ${status}: ${image.State.ImageArn}`);
                            writeGithubOutput('arn', image.State.ImageArn);
                            writeGithubOutput('status', status);
                          },
                        })
                      );
                    },
                  }),
            }),
      })
      // .command({
      //   command: 'aws',
      //   describe: 'AWS utilities',
      //   handler: (_argv: Partial<Args>) => {},
      //   builder: (yargs) =>
      //     yargs.demandCommand(1, 'Please specify a subcommand').command({
      //       command: 'lambda',
      //       describe: 'AWS Lambda utilities',
      //       handler: (_argv: Partial<Args>) => {},
      //       builder: (yargs) =>
      //         yargs
      //           .demandCommand(1, 'Please specify a subcommand')
      //           .command({
      //             command: 'create <image> [command...]',
      //             describe: 'Create a new container in AWS Lambda',
      //             builder: (yargs) =>
      //               yargs
      //                 .parserConfiguration({ 'unknown-options-as-args': true })
      //                 .positional('image', {
      //                   describe: 'Container image to deploy',
      //                   type: 'string',
      //                   demandOption: true,
      //                 })
      //                 .positional('command', {
      //                   describe: 'Command and arguments to run in the container',
      //                   type: 'string',
      //                   array: true,
      //                 })
      //                 .option('name', {
      //                   describe: 'Assign a name to the Lambda function',
      //                   type: 'string',
      //                   group: 'Lambda:',
      //                 })
      //                 .option('memory', {
      //                   describe: 'Memory limit in megabytes',
      //                   default: 256,
      //                   type: 'number',
      //                   group: 'Container:',
      //                 })
      //                 .option('publish', {
      //                   alias: 'p',
      //                   description: "Publish a container's port(s) to the host",
      //                   type: 'number',
      //                   group: 'Container:',
      //                 }),
      //             handler: (argv) => {},
      //           })
      //           .command({
      //             command: 'install',
      //             describe: 'Install Rowdy to AWS Lambda',
      //             builder: (yargs) =>
      //               yargs
      //                 .option('name', {
      //                   type: 'string',
      //                   global: false,
      //                   description: 'Name of the Lambda function',
      //                   group: 'Lambda:',
      //                 })
      //                 .option('cri', {
      //                   type: 'boolean',
      //                   global: false,
      //                   description: 'Enable the CRI service',
      //                   default: true,
      //                   group: 'Lambda:',
      //                 })
      //                 .usage('$0 aws lambda install [options]'),
      //             handler: (argv) => {
      //               let lambda = new LambdaFunction('Container', new LambdaImageService(this))
      //                 .withMemory(1024)
      //                 .withCommand('sleep infinity')
      //                 .withEnvironment('ROWDY_DEBUG', `${argv.debug}`)
      //                 .withEnvironment('ROWDY_TRACE', `${argv.trace}`);

      //               if (argv.name) {
      //                 lambda = lambda.withName(argv.name);
      //               }

      //               if (argv.cri) {
      //                 lambda = lambda.withCRI();
      //               }

      //               this._subscriptions.push(
      //                 lambda.observe(this.abort.signal).subscribe({
      //                   next: (fn) => this.log.info(`State Updated: ${inspect(fn.State)}`),
      //                   complete: () => this.log.info('Lambda Function Installation Complete'),
      //                 })
      //               );
      //             },
      //           }),
      //     }),
      // })
      .help()
      .parseSync();

    // An explicit level wins; the boolean flags only ever raise verbosity.
    if (isLevel(parsed.logLevel?.toLowerCase())) {
      this.log.withLevel(parsed.logLevel.toLowerCase() as Level);
    } else if (parsed.trace) {
      this.log.withTracing();
    } else if (parsed.debug) {
      this.log.withDebugging();
    }

    log.debug(`Arguments parsed`, { parsed: maskJson(parsed), env: maskEnv(process.env) });

    if (!library) {
      log.info('Rowdy Started', { version: packageJson.version });
      if (isatty(process.stdout.fd)) {
        log.info('Press Ctrl+C to exit.');
      }
    }
  }

  private setup(argv: Partial<Args>): void {
    if (argv.workdir) {
      this.chdir(argv.workdir);
    }
    if (argv['--']) {
      this._command = argv['--'] as string[];
    }
    if (argv.port) {
      this._port = argv.port;
    }
    if (argv.registry) {
      this._registry = argv.registry;
    }
    if (argv.routes) {
      this._routes = Routes.fromURL(argv.routes, this.log);
    }
    this._routes.withVolumes(Volume.fromArgs(argv));
  }

  private chdir(workdir: string): void {
    try {
      process.chdir(workdir);
    } catch (error) {
      this.log.warn('Working Directory Unavailable', {
        workdir,
        cwd: process.cwd(),
        uid: process.getuid?.(),
        error: (error as { code?: string }).code ?? `${error}`,
        reason: 'not enterable by this user; Lambda does not run as the image USER',
      });
    }
  }

  get name(): string {
    return packageJson.name;
  }

  get version(): string {
    return packageJson.version;
  }

  get userAgent(): string {
    return `${this.name}/${this.version}`;
  }

  get rowdy(): Rowdy {
    return this._rowdy;
  }

  get registry(): string | undefined {
    return this._registry;
  }

  get routes(): Routes {
    return this._routes;
  }

  get command(): string[] | undefined {
    return this._command;
  }

  get debug(): boolean {
    return this.log.isDebugging;
  }

  public init(): this {
    const shell = new ShellPipeline(this);
    this._pipelines.push(shell);

    this._subscriptions.push(
      race(this._pipelines.map((p) => p.router.pipe(map((router) => ({ name: p.name, router })))))
        .pipe(
          switchMap(({ name, router }) => {
            if (!this._port) {
              return of({ name, router });
            }

            const { start, stop } = router.server(this._port);
            this.abort.signal.addEventListener('abort', () => {
              this.log.info('RPC server stopping', { port: this._port });
              stop();
            });
            this.log.info('gRPC server starting', { port: this._port });
            return start();
          })
        )
        .subscribe(({ name, router }) => {
          this._pipelines.forEach((p) => p.withRouter(router));
          this.log.info('gRPC Server Initialized', { by: name });
        })
    );

    if (this.command && this.command.length) {
      log.info('Starting Command', { argv: this.command });

      this._subscriptions.push(
        new ShellProxy(shell, new ShellRequest(shell, this.command).withInput(process.stdin))
          .background()
          .invoke()
          .subscribe({
            next: (response) => {
              let status: ShellExit = { code: 0 };
              this._subscriptions.push(
                response.subscribe({
                  next: (exit) => (status = exit),
                  complete: () => {
                    log.info('Command Completed', { bin: response.bin, response });
                    response.fds.end();
                    this.commandExited(response.bin, status, response.context());
                  },
                })
              );
            },
            error: (error: unknown) =>
              this.commandExited(this.command?.[0] ?? '', {
                code: 1,
                message: error instanceof Error ? error.message : String(error),
              }),
          })
      );
    }

    return this;
  }

  /** How the command ended, once it has. */
  get commandExit(): Observable<ShellExit> {
    return this._commandExit.asObservable();
  }

  // DEVNOTE: Without its command rowdy has nothing to serve: poll() takes no new requests, lets the
  // ones in flight answer, then completes, and rowdy shuts down; on Lambda the next request gets a
  // fresh sandbox. Lambda freezes a sandbox only when the runtime asks for the next invocation,
  // which a draining rowdy never does, so the backstop exit fires within this lifecycle and never on
  // a later invocation. With a gRPC port rowdy keeps serving.
  private get drain$(): Observable<ShellExit> {
    return this._port ? NEVER : this._commandExit;
  }

  // The shim's fault reports from every process of the command that crashed, read once: the file is
  // removed so a later exit cannot log them again.
  private faultReport(): string[] {
    const file = this._faultFile;
    if (!file) {
      return [];
    }
    let lines: string[];
    try {
      lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
    rmSync(file, { force: true });
    if (lines.length > FAULT_REPORT_LINES) {
      log.warn('Command Fault Report Truncated', { file, lines: lines.length, kept: FAULT_REPORT_LINES });
      return lines.slice(0, FAULT_REPORT_LINES);
    }
    return lines;
  }

  private commandExited(bin: string, exit: ShellExit, context?: ExitContext): void {
    const { code, signal, message } = exit;
    if (code !== 0) {
      const { uptimeMs, sample, recent = [] } = context ?? {};
      const report = this.faultReport();
      const mb = (kb?: number): string => (kb === undefined ? '' : `${Math.round(kb / 1024)} MB`);
      log.error('Command Exited', {
        bin,
        code,
        signal: signal ?? '',
        message: message ?? '',
        uptime: uptimeMs === undefined ? '' : `${(uptimeMs / 1000).toFixed(1)} s`,
        rss: mb(sample?.rssKb),
        peakRss: mb(sample?.hwmKb),
        vsz: mb(sample?.sizeKb),
        threads: sample?.threads ?? '',
        fds: sample?.fds ?? '',
        sampled: sample ? `${((performance.now() - sample.at) / 1000).toFixed(1)} s ago` : '',
        lastRequest: this._lastRequest.getValue(),
      });
      report.forEach((line, i) => log.error('Command Fault Report', { n: i + 1, line }));
      // Repeated here: the relayed lines can be far above, interleaved with other requests, or
      // filtered out by level (stdout is info).
      recent.forEach((line, i) => log.error('Command Output', { n: i + 1 - recent.length, line }));
      if (!this._port) {
        process.exitCode = code;
      }
    }
    this._commandExit.next(exit);
  }

  private shutdown(): void {
    this.drain$.pipe(take(1)).subscribe(({ code }) => {
      log.info('Drained', { code });
      this.abort.abort('Command complete');
      if (code !== 0) {
        setTimeout(() => process.exit(code), Environment.EXIT_GRACE_MS);
      }
    });
  }

  @Trace
  public poll(): Observable<Result<Pipeline>> {
    let delay = 0;

    const pipeline = defer(() =>
      race(this._pipelines.map((p) => p.into())).pipe(
        tap(() => (delay = 0)),
        catchError((err) => {
          delay = delay ? Math.min(delay * 2, 1000) : 100;
          log.warn('Pipeline Error', { error: `${err}`, retryIn: `${delay} ms` });
          return EMPTY;
        })
      )
    );

    const stop$ = merge(fromEvent(this.signal, 'abort'), this.drain$);

    const results$ = pipeline.pipe(
      takeUntil(stop$),
      tap((request) => {
        log.info('Request', request.brief());
        this._lastRequest.next(
          Object.entries(request.brief())
            .map(([key, value]) => `${key}=${value}`)
            .join(' ')
        );
        log.debug('Request Detail', { request, routes: this.routes });
      }),
      mergeMap((request) => this.serve(request), Environment.CONCURRENCY),
      tap((result) => log.info('Result', result.brief())),
      // A stopped poll fetches no next request; it completes once the requests in flight answer.
      repeat({ delay: () => timer(delay).pipe(takeUntil(stop$)) })
    );

    return results$.pipe(tap({ complete: () => this.shutdown() }));
  }

  @Trace
  private serve(request: Request<Pipeline>): Observable<Result<Pipeline>> {
    return request.into().pipe(
      tap(() => this._envVars.complete()),
      tap((proxy) => log.debug('Proxy', { proxy })),
      mergeMap((proxy) => proxy.into(), Environment.CONCURRENCY),
      tap((response) => log.debug('Respond', { response })),
      mergeMap((response) => response.into(), Environment.CONCURRENCY)
    );
  }

  repr(): string {
    return `Environment(routes=${Logger.asPrimitive(this._routes)})`;
  }

  /** The level a set of CLI flags asks for: `--log-level`, else the `--trace` / `--debug` aliases. */
  static levelOf(argv: { logLevel?: string; debug?: boolean; trace?: boolean }): Level {
    const explicit = argv.logLevel?.toLowerCase();
    if (isLevel(explicit)) {
      return explicit;
    }
    return argv.trace ? 'trace' : argv.debug ? 'debug' : 'info';
  }

  withEnv(name: keyof ProcessEnv, value: ProcessEnv[keyof ProcessEnv]): this {
    this.log.debug(`Received environment variable`, { name, value: PLAIN_ENV.has(name) ? value : mask(value) });
    this._envVars.next({ name, value });
    return this;
  }

  // Log fields from a plain object: primitives as they are, bigints as digits, anything else as
  // JSON (with bigints inside it as digits too). Logging must never throw.
  private static flat(fields: Record<string, unknown> = {}): Record<string, string | number | boolean> {
    const json = (value: unknown): string => {
      try {
        return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)) ?? '';
      } catch (e) {
        return `<unloggable: ${e instanceof Error ? e.message : String(e)}>`;
      }
    };
    return Object.fromEntries(
      Object.entries(fields)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [
          key,
          typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
            ? value
            : typeof value === 'bigint'
              ? value.toString()
              : json(value),
        ])
    );
  }

  /** The store behind a volume: a local directory is the whole store; a bucket is synced into it. */
  private vfsAdapter(volume: Volume, backing: string): VfsAdapter {
    if (volume.scheme === 's3') {
      const bucket = volume.bucket ?? process.env.ROWDY_BUCKET;
      if (!bucket) {
        throw new Error(
          `Volume '${volume.spec}' uses the managed bucket (s3:///), but ROWDY_BUCKET is not set: deploy with rowdy create, or set ROWDY_BUCKET`
        );
      }
      return new S3Adapter({
        bucket,
        prefix: volume.prefix,
        mountpoint: volume.mountpoint,
        lockOnOpen: volume.options.lock,
        localOnly: volume.options.local,
        owner: process.env.AWS_LAMBDA_LOG_STREAM_NAME,
        backing,
        log: (message, params) => this.log.child('vfs').debug(message, Environment.flat(params)),
        trace: (message, params) => this.log.child('vfs').trace(message, Environment.flat(params)),
      });
    }
    return new LocalAdapter();
  }

  /**
   * The VFS supervisor the preloaded shim reports to over a unix-domain socket
   * (protocol: @scaffoldly/rowdy-vfs DISCLOSURE). Started once per process on
   * first use, for the first declared volume, and closed on abort.
   */
  private vfsServer(mounts: Array<{ volume: Volume; backing: string }>): Promise<P9Server> {
    if (!this._vfs) {
      const names = Object.fromEntries(Object.entries(wire.T).map(([name, type]) => [type, name]));
      const server = new P9Server(
        mounts.map(({ volume, backing }) => ({
          mountpoint: volume.mountpoint,
          backing,
          adapter: this.vfsAdapter(volume, backing),
        })),
        {
          socket: VFS_SOCKET,
          // A miss before a create and a contended lock are how the protocol says "not yet".
          onRequest: ({ type, tag: _tag, ...request }, mount, ecode) => {
            const expected = ecode === undefined || ecode === LINUX_ERRNO.ENOENT || ecode === LINUX_ERRNO.EAGAIN;
            this.log.child('vfs')[expected ? 'debug' : 'warn'](names[type] ?? `T${type}`, {
              ...(mount ? { mount } : {}),
              ...Environment.flat({ ...request, ...('names' in request ? { names: request.names.join('/') } : {}) }),
              ...(ecode === undefined ? {} : { ecode }),
            });
          },
        }
      );
      this.signal.addEventListener('abort', () => {
        // Give leases back before the socket goes away so other instances are not held up until TTL.
        const released = Promise.all(
          server.mounts.map(({ adapter }) => (adapter instanceof S3Adapter ? adapter.releaseAll() : Promise.resolve()))
        );
        released
          .catch((err) => this.log.debug(`VFS lease release failed`, { error: `${err}` }))
          .then(() => server.close())
          .catch((err) => this.log.debug(`VFS supervisor close failed`, { error: `${err}` }));
      });
      this._vfs = server.listen().then((s) => {
        this.log.debug(`VFS supervisor listening`, { socket: s.socket });
        return s;
      });
    }
    return this._vfs;
  }

  get Env(): Observable<ProcessEnv> {
    return new Observable<ProcessEnv>((subscriber) => {
      const env: ProcessEnv = { ...process.env } as ProcessEnv;
      const subscription = this._envVars.subscribe({
        next: ({ name, value }) => {
          env[name] = value;
        },
        error: (err) => subscriber.error(err),
        complete: async () => {
          env.HTTP_ORIGIN = originOf(env.HTTP_PROTO ?? 'http', env.HTTP_HOSTNAME ?? 'localhost', env.HTTP_PORT);
          // Userspace VFS, opted into by declaring `volumes:` in the Routes manifest: the shim
          // is materialized and prepended to the child's LD_PRELOAD, and the supervisor socket
          // it reports to is started here. Child env only; rowdy's own process is never
          // preloaded. ROWDY_VFS is the shim's own switch, set here, not an operator knob.
          try {
            const volumes = this._routes.intoVolumes();
            if (volumes.length) {
              // file:// is served straight from its directory; anything else is materialized
              // into a directory of its own on the function's /tmp (siblings, never nested).
              const mounts = volumes.map((volume, i) => ({
                volume,
                backing: volume.scheme === 'file' ? volume.locator : i ? `${VFS_BACKING}.${i}` : VFS_BACKING,
              }));
              env.ROWDY_VFS = '1';
              // The shim's fault report interposes signal handling and thread creation in the child,
              // so it is on only while rowdy is debugging; an operator's own VFS_FAULT_REPORT wins.
              if (env.VFS_FAULT_REPORT === undefined && this.log.isDebugging) {
                env.VFS_FAULT_REPORT = '1';
              }
              if (env.VFS_FAULT_REPORT === '1') {
                env.VFS_FAULT_FILE ??= join(dirname(VFS_SOCKET), 'fault-report');
                // A report left from an earlier process in this sandbox is not this command's.
                rmSync(env.VFS_FAULT_FILE, { force: true });
                this._faultFile = env.VFS_FAULT_FILE;
              }
              const { socket } = await this.vfsServer(mounts);
              const vfs = applyVfs(env, {
                socket,
                mounts: mounts.map(({ volume, backing }) => ({ prefix: volume.mountpoint, backing })),
              });
              this.log.child('vfs').debug('Enabled For Child', {
                volumes: volumes.map((v) => v.spec).join(', '),
                mounts: env.VFS_MOUNTS,
                preload: vfs?.preload,
                socket: vfs?.socket,
                faultReport: env.VFS_FAULT_REPORT ?? '',
                faultFile: env.VFS_FAULT_FILE ?? '',
              });
              const program = this._command?.[0] && programOf(this._command[0], process.env.PATH);
              if (program && isStaticElf(program)) {
                this.log.child('vfs').warn('Static Program', {
                  program,
                  reason: 'statically linked: LD_PRELOAD never loads, so it cannot see the volumes',
                });
              }
            }
          } catch (err) {
            subscriber.error(err);
            return;
          }
          this.log.debug(`Environment variables finalized`, { env: maskEnv(env, PLAIN_ENV) });
          subscriber.next({ ...env });
          subscriber.complete();
        },
      });

      return () => {
        subscription.unsubscribe();
      };
    });
  }
}
