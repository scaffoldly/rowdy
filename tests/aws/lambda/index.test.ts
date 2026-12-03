import { Logger, Environment, Routes } from '@scaffoldly/rowdy';
import { LambdaImageService } from '../../../src/aws/lambda/image';
import {
  fit,
  isNotFound,
  isPropagating,
  isTransient,
  LambdaFunction,
  CONFLICT,
  PROPAGATION,
  ROWDY_ENTRYPOINT,
  waitForSuccess,
} from '../../../src/aws/lambda/index';
import { inspect } from 'util';
import { readFileSync } from 'fs';
import { join } from 'path';
import { finalize, lastValueFrom, NEVER, Observable, of, toArray } from 'rxjs';
import { CdnStore, Written } from '../../../src/cdn';
import { Statement } from 'aws-lambda';

describe('aws lambda', () => {
  const logger = new Logger();
  const aws = process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY ? it : it.skip;
  const environment = new Environment(logger);
  const imageService = new LambdaImageService(environment);
  // const runtimeService = new LambdaRuntimeService(environment, imageService);

  describe('lambda function', () => {
    describe('sandbox delete', () => {
      const FUNCTION = 'arn:aws:lambda:us-east-1:123456789012:function:sandbox-bcdf2';
      const deleting = (respond: Record<string, () => Promise<unknown>> = {}) => {
        const fn = new LambdaFunction('Sandbox', imageService);
        fn['FunctionArn'].next(FUNCTION);
        const sent: string[] = [];
        const send = (command: { constructor: { name: string } }): Promise<unknown> => {
          const { name } = command.constructor;
          sent.push(name);
          if (respond[name]) return respond[name]!();
          if (name === 'GetFunctionConfigurationCommand') {
            return Promise.resolve({
              FunctionName: FUNCTION,
              Role: 'arn:aws:iam::123456789012:role/sandbox.rowdy.run',
            });
          }
          return Promise.resolve({});
        };
        (['lambda', 'iam', 'logs'] as const).forEach((client) => {
          (fn[client] as unknown as { send: typeof send }).send = send;
        });
        return { fn, sent };
      };

      it('removes its log group, function, role policy and role, in that order', async () => {
        const { fn, sent } = deleting();

        await lastValueFrom(fn.delete());

        expect(sent).toEqual([
          'DeleteLogGroupCommand',
          'GetFunctionConfigurationCommand',
          'DeleteFunctionCommand',
          'DeleteRolePolicyCommand',
          'DeleteRoleCommand',
        ]);
      });

      it('goes on past a log group that is gone', async () => {
        const { fn, sent } = deleting({
          DeleteLogGroupCommand: () =>
            Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' })),
        });

        await lastValueFrom(fn.delete());

        expect(sent).toContain('DeleteRoleCommand');
      });
    });

    // TODO: scaffoldly/scratch:latest for default image
    describe('sandbox lifecycle', () => {
      aws(
        'should create and delete a minimal sandbox',
        async () => {
          let fn = new LambdaFunction('Sandbox', imageService);

          fn = await new Promise<LambdaFunction>((resolve, reject) => {
            logger.info('Creating function...');
            fn.observe().subscribe({
              next: ({ State }) => logger.info(`State updated: ${inspect(State)}`),
              error: reject,
              complete: () => {
                logger.info('Function created');
                return resolve(fn);
              },
            });
          });

          expect(fn.State).toBeDefined();
          expect(fn.State.RoleName).toBe('scaffoldly+rowdy@rowdy.run');
          expect(fn.State.RoleArn).toMatch(/^arn:aws:iam::[0-9]{12}:role\/scaffoldly\+rowdy@rowdy\.run$/);
          expect(fn.State.RoleId).toMatch(/^ARO[A-Z0-9]{18}$/);
          expect(fn.State.Qualifier).toBe('$LATEST');
          expect(fn.State.FunctionArn).toMatch(/^arn:aws:lambda:[a-z0-9-]+:[0-9]{12}:function:ARO[A-Z0-9]{18}$/);
          expect(fn.State.ImageUri).toMatch(
            /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/scaffoldly\/rowdy@sha256:[a-f0-9]{64}$/
          );
          expect(fn.State.AliasArn).toBeUndefined();
          expect(fn.State.FunctionUrl).toBeUndefined();
          expect(fn.State.FunctionVersion).toBeUndefined();

          fn = await new Promise<LambdaFunction>((resolve, reject) => {
            logger.info('Deleting function...');
            fn.delete().subscribe({
              next: ({ State }) => logger.info(`State updated: ${inspect(State)}`),
              error: reject,
              complete: () => resolve(fn),
            });
          });

          expect(fn.State).toEqual({});
        },
        60_000
      );
    });

    describe('container lifecycle', () => {
      // TODO: withName() option on LambdaFunction to manage function name
      aws('should change memory', async () => {}); // TODO
      aws('should update image', async () => {}); // TODO
      aws('should update environment', async () => {}); // TODO
      aws('idempotent updates', async () => {}); // TODO
      aws(
        'should create and delete a ubuntu container',
        async () => {
          let fn = new LambdaFunction('Container', imageService).withImage('ubuntu:noble-20251001');

          fn = await new Promise<LambdaFunction>((resolve, reject) => {
            logger.info('Creating function...');
            fn.observe().subscribe({
              next: ({ State }) => logger.info(`State updated: ${inspect(State)}`),
              error: reject,
              complete: () => {
                logger.info('Function created');
                return resolve(fn);
              },
            });
          });

          expect(fn.State).toBeDefined();
          expect(fn.State.RoleName).toBe('library+ubuntu@rowdy.run');
          expect(fn.State.RoleArn).toMatch(/^arn:aws:iam::[0-9]{12}:role\/library\+ubuntu@rowdy\.run$/);
          expect(fn.State.RoleId).toMatch(/^ARO[A-Z0-9]{18}$/);
          expect(fn.State.Qualifier).toBe('noble-20251001');
          expect(fn.State.FunctionArn).toMatch(/^arn:aws:lambda:[a-z0-9-]+:[0-9]{12}:function:ARO[A-Z0-9]{18}$/);
          expect(fn.State.ImageUri).toMatch(
            /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/library\/ubuntu@sha256:[a-f0-9]{64}$/
          );
          expect(fn.State.AliasArn).toMatch(
            /^arn:aws:lambda:[a-z0-9-]+:[0-9]{12}:function:ARO[A-Z0-9]{18}:noble-20251001$/
          );
          expect(fn.State.FunctionUrl).toMatch(/^https:\/\/[a-z0-9-]+\.lambda-url\.[a-z0-9-]+\.on\.aws\/$/);
          expect(fn.State.FunctionVersion).not.toBe('$LATEST');

          fn = await new Promise<LambdaFunction>((resolve, reject) => {
            logger.info('Deleting function...');
            fn.delete().subscribe({
              next: ({ State }) => logger.info(`State updated: ${inspect(State)}`),
              error: reject,
              complete: () => resolve(fn),
            });
          });

          expect(fn.State).toEqual({});
        },
        120_000
      );

      aws(
        'should change container memory',
        async () => {
          // Create with 256
          let fn = new LambdaFunction('Container', imageService).withMemory(256).withName('custom-memory');
          fn = await lastValueFrom(fn.observe());
          expect(fn.Status.Configuration?.MemorySize).toBe(256);

          // Update to 128
          fn = await lastValueFrom(fn.withMemory(128).observe());
          expect(fn.Status.Configuration?.MemorySize).toBe(128);

          // Update to 256
          fn = await lastValueFrom(fn.withMemory(256).observe());
          expect(fn.Status.Configuration?.MemorySize).toBe(256);

          // Cleanup
          fn = await lastValueFrom(fn.delete());
          expect(fn.Status?.Configuration?.MemorySize).toBeUndefined();
        },
        120_000
      );

      aws(
        'should serve python3 http server',
        async () => {
          let fn = new LambdaFunction('Container', imageService)
            .withName('python3-http')
            .withImage('python:3-slim')
            .withMemory(256)
            .withCommand('python3 -m http.server 8080')
            .withRoute('{/*path}', 'http://localhost:8080/*path');

          fn = await lastValueFrom(fn.observe());

          // State
          expect(fn.State.RoleName).toBe('library+python@python3-http.rowdy.run');
          expect(fn.State.ImageUri).toMatch(
            /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/library\/python@sha256:[a-f0-9]{64}$/
          );
          expect(fn.State.Qualifier).toBe('3-slim');
          expect(fn.State.FunctionUrl).toMatch(/^https:\/\/[a-z0-9-]+\.lambda-url\.[a-z0-9-]+\.on\.aws\/$/);

          // Status
          expect(fn.Status.Configuration?.MemorySize).toBe(256);
          expect(fn.Status.Configuration?.ImageConfigResponse?.ImageConfig?.EntryPoint).toEqual([
            '/usr/local/bin/rowdy',
            '--',
          ]);
          expect(fn.Status.Configuration?.ImageConfigResponse?.ImageConfig?.Command).toEqual([
            'python3',
            '-m',
            'http.server',
            '8080',
          ]);
        },
        120_000
      );
    });
  });
});

describe('aws lambda schedules', () => {
  const logger = new Logger();
  const environment = new Environment(logger);
  const imageService = new LambdaImageService(environment);

  const CRON_LINE = '*/15 * * * * POST https://localhost:3000/tunnel/gc';
  const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:AROAEXAMPLEEXAMPLE12';
  const ALIAS_ARN = `${FUNCTION_ARN}:latest`;
  const ROLE_ARN = 'arn:aws:iam::123456789012:role/library+ubuntu@rowdy.run';

  type SentCommand = { name: string; input: Record<string, unknown> };

  const withCrontab = (...lines: string[]): LambdaFunction => {
    const fn = new LambdaFunction('Container', imageService).withImage('ubuntu:noble-20251001');
    if (lines.length) {
      fn.withRoutes(Routes.empty().withCrontab(lines));
    }
    return fn;
  };

  const mockScheduler = (fn: LambdaFunction, existing: { Name?: string }[] = []): SentCommand[] => {
    const sent: SentCommand[] = [];
    const send = (command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown> => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === 'ListSchedulesCommand') {
        return Promise.resolve({ Schedules: existing, $metadata: {} });
      }
      return Promise.resolve({ $metadata: {} });
    };
    (fn['scheduler'] as unknown as { send: typeof send }).send = send;
    return sent;
  };

  const reconcile = async (fn: LambdaFunction, existing: { Name?: string }[] = []): Promise<SentCommand[]> => {
    const sent = mockScheduler(fn, existing);
    await lastValueFrom(fn['reconcileSchedules'](FUNCTION_ARN, ALIAS_ARN, ROLE_ARN, {}), { defaultValue: null });
    return sent;
  };

  describe('reconciliation', () => {
    it('should create the group and one schedule per line', async () => {
      const sent = await reconcile(withCrontab(CRON_LINE));

      expect(sent.map(({ name }) => name)).toEqual([
        'CreateScheduleGroupCommand',
        'ListSchedulesCommand',
        'UpdateScheduleCommand',
      ]);

      const group = sent[0]!.input;
      expect(group.Name).toBe('AROAEXAMPLEEXAMPLE12');

      const schedule = sent[2]!.input;
      expect(schedule.GroupName).toBe('AROAEXAMPLEEXAMPLE12');
      expect(schedule.Name).toMatch(/^[a-f0-9]{16}$/);
      expect(schedule.Description).toBe(CRON_LINE);
      expect(schedule.ScheduleExpression).toBe('cron(*/15 * * * ? *)');
      expect(schedule.ScheduleExpressionTimezone).toBe('UTC');
      expect(schedule.FlexibleTimeWindow).toEqual({ Mode: 'OFF' });
      expect(schedule.Target).toEqual({
        Arn: ALIAS_ARN,
        RoleArn: ROLE_ARN,
        Input: JSON.stringify({
          apiVersion: 'rowdy.run/v1alpha1',
          kind: 'Cron',
          spec: { line: CRON_LINE },
        }),
        RetryPolicy: { MaximumRetryAttempts: 0 },
      });
    });

    it('should name schedules by content so an edited line replaces the old one', async () => {
      const before = await reconcile(withCrontab(CRON_LINE));
      const stale = before[2]!.input.Name as string;

      const after = await reconcile(withCrontab('*/30 * * * * POST https://localhost:3000/tunnel/gc'), [
        { Name: stale },
      ]);

      expect(after.map(({ name }) => name)).toEqual([
        'CreateScheduleGroupCommand',
        'ListSchedulesCommand',
        'DeleteScheduleCommand',
        'UpdateScheduleCommand',
      ]);
      expect(after[2]!.input.Name).toBe(stale);
      expect(after[3]!.input.Name).not.toBe(stale);
    });

    it('should leave a declared schedule in place', async () => {
      const before = await reconcile(withCrontab(CRON_LINE));
      const existing = before[2]!.input.Name as string;

      const after = await reconcile(withCrontab(CRON_LINE), [{ Name: existing }]);

      expect(after.map(({ name }) => name)).toEqual([
        'CreateScheduleGroupCommand',
        'ListSchedulesCommand',
        'UpdateScheduleCommand',
      ]);
    });

    it('should delete the group when the crontab is empty', async () => {
      const sent = await reconcile(withCrontab());

      expect(sent.map(({ name }) => name)).toEqual(['DeleteScheduleGroupCommand']);
      expect(sent[0]!.input.Name).toBe('AROAEXAMPLEEXAMPLE12');
    });
  });

  describe('iam', () => {
    const statements = (document: { Statement: Statement[] }): Record<string, unknown>[] =>
      document.Statement as unknown as Record<string, unknown>[];

    it('should trust the scheduler only when the crontab is non-empty', () => {
      expect(statements(withCrontab()['AssumeRolePolicyDocument'])).toEqual([
        { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
      ]);

      expect(statements(withCrontab(CRON_LINE)['AssumeRolePolicyDocument'])).toEqual([
        { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        { Effect: 'Allow', Principal: { Service: 'scheduler.amazonaws.com' }, Action: 'sts:AssumeRole' },
      ]);
    });

    it('should allow self-invocation only when the crontab is non-empty', () => {
      const without = withCrontab();
      without.State.FunctionArn = FUNCTION_ARN;
      without.State.Qualifier = 'latest';
      expect(
        statements(without['RolePolicyDocument']).find((s) => s.Action === 'lambda:InvokeFunction')
      ).toBeUndefined();

      const fn = withCrontab(CRON_LINE);
      fn.State.FunctionArn = FUNCTION_ARN;
      fn.State.Qualifier = 'latest';
      expect(statements(fn['RolePolicyDocument']).find((s) => s.Action === 'lambda:InvokeFunction')).toEqual({
        Effect: 'Allow',
        Action: 'lambda:InvokeFunction',
        Resource: [FUNCTION_ARN, ALIAS_ARN],
      });
    });

    it('writes logs only to its own log group, and makes none', () => {
      const fn = withCrontab();
      fn.State.FunctionArn = FUNCTION_ARN;
      const document = statements(fn['RolePolicyDocument']);

      expect(document.flatMap((s) => s.Action)).not.toContain('logs:CreateLogGroup');
      expect(document.find((s) => `${s.Action}`.includes('logs:PutLogEvents'))).toEqual({
        Effect: 'Allow',
        Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        Resource: ['arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/AROAEXAMPLEEXAMPLE12:*'],
      });
    });
  });

  describe('log group', () => {
    type Sent = { name: string; input: Record<string, unknown> };
    const make = async (respond: () => Promise<unknown> = () => Promise.resolve({})): Promise<Sent[]> => {
      const fn = withCrontab();
      fn['FunctionArn'].next(FUNCTION_ARN);
      const sent: Sent[] = [];
      (fn['logs'] as unknown as { send: (command: Sent & { constructor: { name: string } }) => unknown }).send = (
        command
      ) => {
        sent.push({ name: command.constructor.name, input: command.input });
        return respond();
      };
      await lastValueFrom(fn['prepare']().updates[1]!, { defaultValue: undefined });
      return sent;
    };

    it("makes the function's log group before its code", async () => {
      expect(await make()).toEqual([
        { name: 'CreateLogGroupCommand', input: { logGroupName: '/aws/lambda/AROAEXAMPLEEXAMPLE12' } },
      ]);
    });

    it('is fine with one that is there', async () => {
      await expect(
        make(() => Promise.reject(Object.assign(new Error('exists'), { name: 'ResourceAlreadyExistsException' })))
      ).resolves.toHaveLength(1);
    });

    it("fails the deploy when it can't make one", async () => {
      await expect(
        make(() => Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })))
      ).rejects.toThrow('denied');
    });
  });

  describe('validation', () => {
    it('should fail the deploy with the offending line quoted', () => {
      expect(() => withCrontab('0 3 1 * 1 https://localhost:3000/gc')['prepare']()).toThrow(
        "'0 3 1 * 1 https://localhost:3000/gc'"
      );
      expect(() => withCrontab('every 15 minutes https://localhost:3000/gc')['prepare']()).toThrow(
        "'every 15 minutes https://localhost:3000/gc'"
      );
      expect(() => withCrontab(CRON_LINE)['prepare']()).not.toThrow();
    });
  });
});

describe('aws lambda volumes', () => {
  const environment = new Environment(new Logger());
  const imageService = new LambdaImageService(environment);
  const statements = (fn: LambdaFunction): Statement[] => fn['RoleStatements'].getValue();

  it('grants the execution role access to each s3 volume and nothing for file volumes', () => {
    const fn = new LambdaFunction('Container', imageService)
      .withImage('ubuntu:noble-20251001')
      .withRoutes(Routes.empty().withVolumes(['file:///tmp/vfsstore:/vfs', 's3://example-bucket:/data']));
    expect(statements(fn)).toEqual([
      { Effect: 'Allow', Action: ['s3:ListBucket', 's3:GetBucketLocation'], Resource: 'arn:aws:s3:::example-bucket' },
      {
        Effect: 'Allow',
        Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        Resource: 'arn:aws:s3:::example-bucket/*',
      },
    ]);
  });

  it('scopes object access to the key prefix', () => {
    const fn = new LambdaFunction('Container', imageService)
      .withImage('ubuntu:noble-20251001')
      .withRoutes(Routes.empty().withVolumes(['s3://example-bucket/data/42:/data']));
    expect(statements(fn).map((s) => (s as { Resource?: string }).Resource)).toEqual([
      'arn:aws:s3:::example-bucket',
      'arn:aws:s3:::example-bucket/data/42/*',
    ]);
  });

  it('does not repeat a grant when the same volume is merged twice', () => {
    const fn = new LambdaFunction('Container', imageService)
      .withImage('ubuntu:noble-20251001')
      .withRoutes(Routes.empty().withVolumes(['s3://example-bucket:/data']))
      .withRoutes(Routes.empty().withVolumes(['s3://example-bucket:/data']));
    expect(statements(fn)).toHaveLength(2);
  });

  describe('managed bucket', () => {
    type Sent = { name: string; input: Record<string, unknown> };
    type Send = (command: { constructor: { name: string }; input: Record<string, unknown> }) => Promise<unknown>;

    const awsError = (name: string): Error => Object.assign(new Error(name), { name, $metadata: {} });

    const mockS3 = (fn: LambdaFunction, region: string, respond: (name: string) => unknown): Sent[] => {
      const sent: Sent[] = [];
      const send: Send = (command) => {
        sent.push({ name: command.constructor.name, input: command.input });
        try {
          return Promise.resolve(respond(command.constructor.name));
        } catch (error) {
          return Promise.reject(error);
        }
      };
      (fn['s3'] as unknown as { send: Send }).send = send;
      fn['s3'].config.region = async () => region;
      return sent;
    };

    const managedFn = (): LambdaFunction =>
      new LambdaFunction('Container', imageService)
        .withImage('ubuntu:noble-20251001')
        .withRoutes(
          Routes.empty().withVolumes([
            's3:///headscale:/var/lib/headscale:local=*-{journal,wal,shm}',
            's3:///headplane:/var/lib/headplane',
          ])
        );

    it('is named from the execution role', () => {
      expect(LambdaFunction.bucketName('AROAEXAMPLE0123456789')).toBe('rowdy-aroaexample0123456789');
    });

    it('grants nothing until the bucket is named', () => {
      const fn = managedFn();
      expect(statements(fn)).toEqual([]);
      expect(fn.managedVolumes.map((v) => v.prefix)).toEqual(['headscale', 'headplane']);
    });

    it('creates a missing bucket in the region, then grants each prefix and passes ROWDY_BUCKET', async () => {
      const fn = managedFn();
      const sent = mockS3(fn, 'us-east-2', (name) => {
        if (name === 'HeadBucketCommand') throw awsError('NotFound');
        return { $metadata: {} };
      });
      fn['RoleId'].next('AROAEXAMPLE');
      const { updates } = fn['prepare']();
      await lastValueFrom(updates[0]!);

      expect(sent).toEqual([
        { name: 'HeadBucketCommand', input: { Bucket: 'rowdy-aroaexample' } },
        {
          name: 'CreateBucketCommand',
          input: { Bucket: 'rowdy-aroaexample', CreateBucketConfiguration: { LocationConstraint: 'us-east-2' } },
        },
      ]);
      expect(fn.State.Bucket).toBe('rowdy-aroaexample');
      expect(fn['Environment'].getValue().ROWDY_BUCKET).toBe('rowdy-aroaexample');
      expect(statements(fn).map((s) => (s as { Resource?: string }).Resource)).toEqual([
        'arn:aws:s3:::rowdy-aroaexample',
        'arn:aws:s3:::rowdy-aroaexample/headscale/*',
        'arn:aws:s3:::rowdy-aroaexample',
        'arn:aws:s3:::rowdy-aroaexample/headplane/*',
      ]);
    });

    it('leaves an existing bucket as it is', async () => {
      const fn = managedFn();
      const sent = mockS3(fn, 'us-east-2', () => ({ $metadata: {} }));
      fn['RoleId'].next('AROAEXAMPLE');
      await lastValueFrom(fn['prepare']().updates[0]!);
      expect(sent.map((c) => c.name)).toEqual(['HeadBucketCommand']);
    });

    it('creates in us-east-1 without a location constraint', async () => {
      const fn = managedFn();
      const sent = mockS3(fn, 'us-east-1', (name) => {
        if (name === 'HeadBucketCommand') throw awsError('NotFound');
        return { $metadata: {} };
      });
      fn['RoleId'].next('AROAEXAMPLE');
      await lastValueFrom(fn['prepare']().updates[0]!);
      expect(sent[1]).toEqual({ name: 'CreateBucketCommand', input: { Bucket: 'rowdy-aroaexample' } });
    });

    it('accepts a bucket created between the check and the create', async () => {
      const fn = managedFn();
      mockS3(fn, 'us-east-2', (name) => {
        throw awsError(name === 'HeadBucketCommand' ? 'NotFound' : 'BucketAlreadyOwnedByYou');
      });
      fn['RoleId'].next('AROAEXAMPLE');
      await lastValueFrom(fn['prepare']().updates[0]!);
      expect(fn.State.Bucket).toBe('rowdy-aroaexample');
    });

    it('fails the deploy on a bucket it cannot reach', async () => {
      const fn = managedFn();
      mockS3(fn, 'us-east-2', () => {
        throw awsError('Forbidden');
      });
      fn['RoleId'].next('AROAEXAMPLE');
      await expect(lastValueFrom(fn['prepare']().updates[0]!)).rejects.toThrow('Forbidden');
      expect(fn.State.Bucket).toBeUndefined();
    });

    it('adds no bucket step without a managed volume', () => {
      const fn = new LambdaFunction('Container', imageService)
        .withImage('ubuntu:noble-20251001')
        .withRoutes(Routes.empty().withVolumes(['s3://example-bucket:/data']));
      const sent = mockS3(fn, 'us-east-2', () => ({ $metadata: {} }));
      expect(fn.managedVolumes).toEqual([]);
      fn['prepare']();
      expect(sent).toEqual([]);
    });
  });
});

describe('aws lambda function url permissions', () => {
  const environment = new Environment(new Logger());
  const imageService = new LambdaImageService(environment);
  const ALIAS = 'arn:aws:lambda:us-east-1:123456789012:function:acme:rowdy';

  type Send = (command: { constructor: { name: string }; input: Record<string, unknown> }) => Promise<unknown>;

  // A Lambda that answers each call a tick later and counts how many are in flight at once.
  const mockLambda = (fn: LambdaFunction, respond: (name: string, input: Record<string, unknown>) => unknown) => {
    const sent: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const send: Send = (command) => {
      sent.push(`${command.constructor.name}${command.input.StatementId ? `:${command.input.StatementId}` : ''}`);
      peak = Math.max(peak, ++inFlight);
      return new Promise((resolve, reject) =>
        setTimeout(() => {
          inFlight--;
          try {
            resolve(respond(command.constructor.name, command.input));
          } catch (error) {
            reject(error);
          }
        }, 5)
      );
    };
    (fn['lambda'] as unknown as { send: Send }).send = send;
    return { sent, peak: () => peak };
  };

  const conflict = (): Error =>
    Object.assign(new Error('The function could not be updated due to a concurrent update operation.'), {
      name: 'ResourceConflictException',
      $metadata: {},
    });

  it('adds the two public permissions one at a time', async () => {
    const fn = new LambdaFunction('Container', imageService);
    const lambda = mockLambda(fn, (name) => {
      if (name === 'GetPolicyCommand') throw Object.assign(new Error('none'), { name: 'ResourceNotFoundException' });
      return { $metadata: {} };
    });
    await lastValueFrom(fn['functionUrlPermissions'](ALIAS).pipe(toArray()));
    expect(lambda.sent).toEqual([
      'GetPolicyCommand',
      'AddPermissionCommand:FunctionURLAllowPublicAccess',
      'AddPermissionCommand:FunctionURLInvokeAllowPublicAccess',
    ]);
    expect(lambda.peak()).toBe(1);
  });

  it('fails the deploy on a refused permission, without sending the next or leaving it unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fn = new LambdaFunction('Container', imageService);
      const lambda = mockLambda(fn, (name) => {
        if (name === 'GetPolicyCommand') return { Policy: '{}', $metadata: {} };
        throw conflict();
      });
      await expect(lastValueFrom(fn['functionUrlPermissions'](ALIAS))).rejects.toThrow('concurrent update operation');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lambda.sent).toEqual(['GetPolicyCommand', 'AddPermissionCommand:FunctionURLAllowPublicAccess']);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('adds nothing when both permissions are already there', async () => {
    const fn = new LambdaFunction('Container', imageService);
    const Policy = JSON.stringify({
      Statement: [{ Sid: 'FunctionURLAllowPublicAccess' }, { Sid: 'FunctionURLInvokeAllowPublicAccess' }],
    });
    const lambda = mockLambda(fn, () => ({ Policy, $metadata: {} }));
    await lastValueFrom(fn['functionUrlPermissions'](ALIAS));
    expect(lambda.sent).toEqual(['GetPolicyCommand', 'GetPolicyCommand']);
  });
});

describe('aws lambda names', () => {
  // DEVNOTE: Exact strings on purpose. Role and function names identify existing deployments, so any
  // change to these outputs is a breaking change.
  const image = { namespace: 'acme', name: 'score' } as Parameters<typeof LambdaFunction.roleName>[0];
  const LONG = 'acme-org/a-very-long-repository-name-for-the-secure-development-ctf';

  it("puts a sandbox's role under the sandbox path, and an app's at the root", async () => {
    const created = async (kind: 'Sandbox' | 'Container'): Promise<Record<string, unknown>> => {
      let input: Record<string, unknown> = {};
      const fn = new LambdaFunction(kind, new LambdaImageService(new Environment(new Logger())))
        .withImage('acme/score')
        .withName('sandbox-bcdf2');
      (
        fn['iam'] as unknown as {
          send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => Promise<unknown>;
        }
      ).send = (command) => {
        if (command.constructor.name === 'CreateRoleCommand') input = command.input;
        return Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchEntityException' }));
      };
      await lastValueFrom(fn['prepare']().creates[0]!).catch(() => undefined);
      return input;
    };

    expect(await created('Sandbox')).toMatchObject({
      RoleName: 'acme+score@sandbox-bcdf2.rowdy.run',
      Path: '/rowdy/sandbox/',
    });
    expect(await created('Container')).not.toHaveProperty('Path');
  });

  it("makes a sandbox's role before it changes it, and an app's only when it's missing", async () => {
    const order = async (kind: 'Sandbox' | 'Container'): Promise<string[]> => {
      const sent: string[] = [];
      const fn = new LambdaFunction(kind, new LambdaImageService(new Environment(new Logger())))
        .withImage('acme/score')
        .withName('sandbox-bcdf2');
      (fn['iam'] as unknown as { send: (command: { constructor: { name: string } }) => Promise<unknown> }).send = (
        command
      ) => {
        sent.push(command.constructor.name);
        return command.constructor.name === 'GetRoleCommand'
          ? Promise.resolve({ Role: { Arn: 'arn:aws:iam::123456789012:role/x', RoleId: 'AROAEXAMPLE' } })
          : Promise.resolve({});
      };
      await lastValueFrom(fn['prepare']().creates[0]!);
      return sent;
    };

    expect(await order('Sandbox')).toEqual([
      'CreateRoleCommand',
      'UpdateRoleCommand',
      'UpdateAssumeRolePolicyCommand',
      'GetRoleCommand',
    ]);
    expect(await order('Container')).toEqual(['UpdateRoleCommand', 'UpdateAssumeRolePolicyCommand', 'GetRoleCommand']);
  });

  it('keeps names that fit unchanged', () => {
    expect(LambdaFunction.roleName(image)).toBe('acme+score@rowdy.run');
    expect(LambdaFunction.roleName(image, 'acme/app')).toBe('acme+score@acme.app.rowdy.run');
    expect(LambdaFunction.functionName('AROAEXAMPLEEXAMPLE12')).toBe('AROAEXAMPLEEXAMPLE12');
    expect(LambdaFunction.functionName('AROAEXAMPLEEXAMPLE12', 'acme/app')).toBe('acme_app');
  });

  it('shortens role names over 64 characters', () => {
    expect(LambdaFunction.roleName(image, LONG)).toBe(
      'acme+score@acme-org.a-very-long-repository-na-3f032919.rowdy.run'
    );
    expect(LambdaFunction.roleName(image, `${LONG}-a`)).toBe(
      'acme+score@acme-org.a-very-long-repository-na-b65aa1d8.rowdy.run'
    );
    expect(LambdaFunction.roleName(image, `${LONG}-b`)).toBe(
      'acme+score@acme-org.a-very-long-repository-na-29249bf5.rowdy.run'
    );
  });

  it('shortens function names over 64 characters', () => {
    expect(LambdaFunction.functionName('AROAEXAMPLEEXAMPLE12', `${LONG}-and-then-some-more`)).toBe(
      'acme-org_a-very-long-repository-name-for-the-secure-dev-ca1a9df8'
    );
  });

  it('fits within the limit including the suffix', () => {
    expect(fit('short', '.suffix')).toBe('short.suffix');
    expect(fit('x'.repeat(100), '.suffix')).toBe('xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-09ecb6eb.suffix');
  });
});

describe('aws lambda errors', () => {
  const environment = new Environment(new Logger());
  const imageService = new LambdaImageService(environment);

  const awsError = (name: string, $fault: 'client' | 'server', message = name): Error =>
    Object.assign(new Error(message), { name, $fault, $metadata: {} });

  type Send = (command: { constructor: { name: string } }) => Promise<unknown>;

  const mockIam = (fn: LambdaFunction, respond: (name: string, calls: number) => unknown): string[] => {
    const sent: string[] = [];
    const send: Send = (command) => {
      const name = command.constructor.name;
      sent.push(name);
      try {
        return Promise.resolve(respond(name, sent.filter((n) => n === name).length));
      } catch (error) {
        return Promise.reject(error);
      }
    };
    (fn['iam'] as unknown as { send: Send }).send = send;
    return sent;
  };

  const ROLE = { Role: { Arn: 'arn:aws:iam::123456789012:role/acme+score@rowdy.run', RoleId: 'AROAEXAMPLE' } };

  const timing = { ...PROPAGATION };
  beforeAll(() => Object.assign(PROPAGATION, { minTimeout: 1, maxTimeout: 1 }));
  afterAll(() => Object.assign(PROPAGATION, timing));

  it('classifies errors', () => {
    expect(isNotFound(awsError('NoSuchEntityException', 'client'))).toBe(true);
    expect(isNotFound(awsError('ResourceNotFoundException', 'client'))).toBe(true);
    expect(isNotFound(awsError('AccessDenied', 'client'))).toBe(false);

    expect(isTransient(awsError('AccessDenied', 'client'))).toBe(false);
    expect(isTransient(awsError('ValidationError', 'client'))).toBe(false);
    expect(isTransient(awsError('ServiceException', 'server'))).toBe(true);
    expect(isTransient(awsError('TooManyRequestsException', 'client'))).toBe(true);

    expect(isPropagating(awsError('AccessDenied', 'client'))).toBe(true);
    expect(isPropagating(awsError('AccessDeniedException', 'client'))).toBe(true);
    expect(
      isPropagating(
        awsError(
          'InvalidParameterValueException',
          'client',
          'The role defined for the function cannot be assumed by Lambda.'
        )
      )
    ).toBe(true);
    expect(isPropagating(awsError('InvalidParameterValueException', 'client', 'Bad memory'))).toBe(false);
    expect(isPropagating(awsError('ValidationError', 'client'))).toBe(false);
  });

  it('retries AccessDenied until it flips', async () => {
    const fn = new LambdaFunction('Container', imageService);
    const sent = mockIam(fn, (name, calls) => {
      if (name === 'UpdateRoleCommand' && calls <= 2) throw awsError('AccessDenied', 'client');
      return name === 'GetRoleCommand' ? ROLE : {};
    });

    await expect(lastValueFrom(fn['prepare']().creates[0]!)).resolves.toEqual(ROLE);
    expect(sent).toEqual([
      'UpdateRoleCommand',
      'UpdateRoleCommand',
      'UpdateRoleCommand',
      'UpdateAssumeRolePolicyCommand',
      'GetRoleCommand',
    ]);
  });

  it('fails the deploy when AccessDenied outlasts the propagation window', async () => {
    const fn = new LambdaFunction('Container', imageService);
    const sent = mockIam(fn, () => {
      throw awsError('AccessDenied', 'client');
    });

    await expect(lastValueFrom(fn['prepare']().creates[0]!)).rejects.toMatchObject({ name: 'AccessDenied' });
    expect(sent).toEqual(Array(PROPAGATION.retries + 1).fill('UpdateRoleCommand'));
  });

  it('fails the deploy on ValidationError without retrying', async () => {
    const fn = new LambdaFunction('Container', imageService);
    const sent = mockIam(fn, () => {
      throw awsError('ValidationError', 'client');
    });

    await expect(lastValueFrom(fn['prepare']().creates[0]!)).rejects.toMatchObject({ name: 'ValidationError' });
    expect(sent).toEqual(['UpdateRoleCommand']);
  });

  it('creates the role only when it does not exist', async () => {
    const fn = new LambdaFunction('Container', imageService);
    const sent = mockIam(fn, (name, calls) => {
      if (name === 'UpdateRoleCommand' && calls === 1) throw awsError('NoSuchEntityException', 'client');
      return name === 'GetRoleCommand' ? ROLE : {};
    });

    await expect(lastValueFrom(fn['prepare']().creates[0]!)).resolves.toEqual(ROLE);
    expect(sent).toEqual([
      'UpdateRoleCommand',
      'CreateRoleCommand',
      'UpdateRoleCommand',
      'UpdateAssumeRolePolicyCommand',
      'GetRoleCommand',
    ]);
  });

  it('stops waiting when the function fails', async () => {
    const lambda = { send: jest.fn() } as unknown as Parameters<typeof waitForSuccess>[0];
    await expect(
      waitForSuccess(lambda)({ $metadata: {}, FunctionName: 'f', State: 'Failed', StateReason: 'permission denied' })
    ).rejects.toThrow('Function f failed: permission denied');
    await expect(
      waitForSuccess(lambda)({
        $metadata: {},
        FunctionName: 'f',
        State: 'Active',
        LastUpdateStatus: 'Failed',
        LastUpdateStatusReason: 'bad image',
      })
    ).rejects.toThrow('Function f failed: bad image');
  });
});

describe('aws lambda secrets', () => {
  const imageService = new LambdaImageService(new Environment(new Logger()));
  const environment = (fn: LambdaFunction): Record<string, string> => fn['Environment'].getValue();

  it('sets each secret as an environment variable, without the github_token Actions adds', () => {
    const fn = new LambdaFunction('Container', imageService).withSecrets(`
SENTRY_DSN=https://key@sentry.example.com/1
{
  "github_token": "ghs_example",
  "API_KEY": "abc123"
}
`);
    expect(environment(fn)).toMatchObject({ SENTRY_DSN: 'https://key@sentry.example.com/1', API_KEY: 'abc123' });
    expect(environment(fn)).not.toHaveProperty('github_token');
  });

  it('warns with the name, never a value, when a line expands to nothing', () => {
    const fn = new LambdaFunction('Container', imageService);
    const warn = jest.spyOn(fn['log'], 'warn');
    fn.withSecrets('DB_PASSWORD=\n{"DB_PASSWORD": "from-repo"}');

    expect(environment(fn).DB_PASSWORD).toBe('from-repo');
    expect(warn).toHaveBeenCalledWith('Secret Skipped', expect.objectContaining({ name: 'DB_PASSWORD' }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('from-repo');
  });
});

describe('aws lambda working directory', () => {
  const imageService = new LambdaImageService(new Environment(new Logger()));
  const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:acme_app';
  const IMAGE_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/acme/app@sha256:abc';

  type Sent = { name: string; input: Record<string, unknown> };

  const deployConfiguration = async (workingDirectory?: string): Promise<Record<string, unknown>> => {
    const fn = new LambdaFunction('Container', imageService);
    fn['FunctionArn'].next(FUNCTION_ARN);
    fn['Qualifier'].next('sha256-abc');
    fn['ImageUri'].next(IMAGE_URI);
    fn['Command'].next(['/app-binary']);
    fn['WorkingDirectory'].next(workingDirectory);

    const configuration = {
      FunctionName: 'acme_app',
      Version: '1',
      State: 'Active',
      LastUpdateStatus: 'Successful',
      MemorySize: 128,
      ImageConfigResponse: { ImageConfig: { EntryPoint: ROWDY_ENTRYPOINT, Command: ['/app-binary'] } },
      Environment: { Variables: {} },
    };
    const sent: Sent[] = [];
    const send = (command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown> => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === 'GetFunctionCommand') {
        return Promise.resolve({ Code: { ImageUri: IMAGE_URI }, Configuration: { ...configuration } });
      }
      return Promise.resolve({ ...configuration, Version: '2' });
    };
    (fn['lambda'] as unknown as { send: typeof send }).send = send;

    await lastValueFrom(fn['prepare']().updates[2]!);
    return sent.find(({ name }) => name === 'UpdateFunctionConfigurationCommand')!.input;
  };

  it("starts Lambda in / and hands the image's WORKDIR to rowdy", async () => {
    const input = await deployConfiguration('/home/nonroot');
    expect((input.ImageConfig as Record<string, unknown>).WorkingDirectory).toBe('/');
    expect((input.Environment as { Variables: Record<string, string> }).Variables.ROWDY_WORKDIR).toBe('/home/nonroot');
  });

  it('hands / to rowdy when the image has no WORKDIR', async () => {
    const input = await deployConfiguration(undefined);
    expect((input.ImageConfig as Record<string, unknown>).WorkingDirectory).toBe('/');
    expect((input.Environment as { Variables: Record<string, string> }).Variables.ROWDY_WORKDIR).toBe('/');
  });
});

describe('aws lambda image pull', () => {
  it('stops pulling when its environment aborts', async () => {
    const environment = new Environment(new Logger(), {});
    const service = new LambdaImageService(environment);
    const stopped = jest.fn();
    jest.spyOn(environment.rowdy.images, 'pullImage').mockReturnValue(NEVER.pipe(finalize(stopped)));

    const pull = service.pullImage({
      $typeName: 'runtime.v1.PullImageRequest',
      image: {
        $typeName: 'runtime.v1.ImageSpec',
        image: 'busybox',
        annotations: {},
        runtimeHandler: '',
        userSpecifiedImage: '',
      },
    });
    environment.abort.abort(new Error('Region is missing'));

    await expect(pull).rejects.toThrow();
    expect(stopped).toHaveBeenCalled();
  });
});

describe('aws lambda sandbox', () => {
  const imageService = new LambdaImageService(new Environment(new Logger(), {}));
  const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:acme_app';

  it('hydrates a sandbox without a function url', async () => {
    const fn = new LambdaFunction('Sandbox', imageService);
    const lambda: string[] = [];
    const send = (command: { constructor: { name: string } }): Promise<unknown> => {
      lambda.push(command.constructor.name);
      return Promise.resolve({
        Code: { ImageUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/acme/app@sha256:abc' },
        Configuration: {
          FunctionArn: FUNCTION_ARN,
          Role: 'arn:aws:iam::123456789012:role/acme+app',
          Environment: { Variables: { ROWDY_SANDBOX: 'true' } },
        },
      });
    };
    (fn['lambda'] as unknown as { send: typeof send }).send = send;
    (fn['iam'] as unknown as { send: () => Promise<unknown> }).send = () => Promise.resolve({ Role: {} });

    await lastValueFrom(fn.withArn(FUNCTION_ARN));

    expect(fn.State.FunctionArn).toBe(FUNCTION_ARN);
    expect(lambda).not.toContain('GetFunctionUrlConfigCommand');
  });

  it('refuses to exec outside a sandbox', async () => {
    const fn = new LambdaFunction('Container', imageService);
    fn.State.FunctionArn = FUNCTION_ARN;

    await expect(
      lastValueFrom(fn.exec({ apiVersion: 'rowdy.run/v1alpha1', kind: 'Exec', spec: { cmd: 'ls' }, status: undefined }))
    ).rejects.toThrow('Exec needs a deployed sandbox');
  });

  it('marks only a sandbox', () => {
    expect(new LambdaFunction('Sandbox', imageService)['Environment'].value.ROWDY_SANDBOX).toBe('true');
    expect(new LambdaFunction('Container', imageService)['Environment'].value.ROWDY_SANDBOX).toBeUndefined();
  });

  it('takes an empty command only on a sandbox', () => {
    expect(new LambdaFunction('Sandbox', imageService).withCommand([])['Command'].value).toEqual([]);
    expect(new LambdaFunction('Container', imageService).withCommand([])['Command'].value).toBeUndefined();
  });

  it('configures a sandbox without an alias, url or schedules', () => {
    const fn = new LambdaFunction('Sandbox', imageService);

    expect(fn['prepare']().updates).toHaveLength(3);
  });

  it('applies its configuration at $LATEST without publishing', async () => {
    const fn = new LambdaFunction('Sandbox', imageService).withMemory(512).withTimeout(60).withCommand([]);
    fn['FunctionArn'].next(FUNCTION_ARN);
    fn['Qualifier'].next('$LATEST');
    fn['ImageUri'].next('123456789012.dkr.ecr.us-east-1.amazonaws.com/acme/app@sha256:abc');
    fn['WorkingDirectory'].next(undefined);

    const configuration = {
      FunctionName: 'acme_app',
      Version: '$LATEST',
      State: 'Active',
      LastUpdateStatus: 'Successful',
      Environment: { Variables: {} },
    };
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const send = (command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown> => {
      sent.push({ name: command.constructor.name, input: command.input });
      return Promise.resolve(
        command.constructor.name === 'GetFunctionCommand'
          ? { Code: {}, Configuration: { ...configuration } }
          : configuration
      );
    };
    (fn['lambda'] as unknown as { send: typeof send }).send = send;

    await lastValueFrom(fn['prepare']().updates[2]!);

    const update = sent.find(({ name }) => name === 'UpdateFunctionConfigurationCommand')!.input;
    expect(update).toMatchObject({ MemorySize: 512, Timeout: 60, ImageConfig: { Command: [] } });
    expect((update.Environment as { Variables: Record<string, string> }).Variables.ROWDY_SANDBOX).toBe('true');
    expect(sent.map(({ name }) => name)).not.toContain('PublishVersionCommand');
  });
});

describe('aws lambda timeout', () => {
  const imageService = new LambdaImageService(new Environment(new Logger()));
  const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:acme_app';
  const IMAGE_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/acme/app@sha256:abc';

  type Sent = { name: string; input: Record<string, unknown> };
  type Send = (command: { constructor: { name: string }; input: Record<string, unknown> }) => Promise<unknown>;

  afterEach(() => jest.restoreAllMocks());

  const created = async (fn: LambdaFunction): Promise<Record<string, unknown>> => {
    fn['RoleArn'].next('arn:aws:iam::123456789012:role/acme+app@rowdy.run');
    fn['RoleId'].next('AROAEXAMPLE');
    fn['Qualifier'].next('sha256-abc');
    jest
      .spyOn(imageService, 'pullImage')
      .mockResolvedValue({ $typeName: 'runtime.v1.PullImageResponse', imageRef: IMAGE_URI });
    jest.spyOn(imageService, 'pulledImage').mockReturnValue({ Image: 'acme/app', ImageUri: IMAGE_URI });

    const configuration = { FunctionName: 'acme_app', Version: '1', State: 'Active', LastUpdateStatus: 'Successful' };
    const sent: Sent[] = [];
    const send: Send = (command) => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name !== 'GetFunctionCommand') return Promise.resolve(configuration);
      return sent.some(({ name }) => name === 'CreateFunctionCommand')
        ? Promise.resolve({ Configuration: configuration })
        : Promise.reject(Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' }));
    };
    (fn['lambda'] as unknown as { send: Send }).send = send;

    await lastValueFrom(fn['prepare']().creates[1]!);
    return sent.find(({ name }) => name === 'CreateFunctionCommand')!.input;
  };

  const updated = async (fn: LambdaFunction): Promise<Record<string, unknown>> => {
    fn['FunctionArn'].next(FUNCTION_ARN);
    fn['Qualifier'].next('sha256-abc');
    fn['ImageUri'].next(IMAGE_URI);
    fn['Command'].next(['/app-binary']);
    fn['WorkingDirectory'].next(undefined);

    const configuration = {
      FunctionName: 'acme_app',
      Version: '1',
      State: 'Active',
      LastUpdateStatus: 'Successful',
      MemorySize: 128,
      Timeout: 300,
      ImageConfigResponse: {
        ImageConfig: { EntryPoint: ROWDY_ENTRYPOINT, Command: ['/app-binary'], WorkingDirectory: '/' },
      },
      Environment: { Variables: { ROWDY_WORKDIR: '/' } },
    };
    const sent: Sent[] = [];
    const send: Send = (command) => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === 'GetFunctionCommand') {
        return Promise.resolve({ Code: { ImageUri: IMAGE_URI }, Configuration: { ...configuration } });
      }
      return Promise.resolve({ ...configuration, Version: '2' });
    };
    (fn['lambda'] as unknown as { send: Send }).send = send;

    await lastValueFrom(fn['prepare']().updates[2]!);
    return sent.find(({ name }) => name === 'UpdateFunctionConfigurationCommand')!.input;
  };

  it('creates with 900 seconds by default', async () => {
    const input = await created(new LambdaFunction('Container', imageService));

    expect(input.Timeout).toBe(900);
  });

  it('creates with the given timeout', async () => {
    const input = await created(new LambdaFunction('Container', imageService).withTimeout(60));

    expect(input.Timeout).toBe(60);
  });

  it('updates an existing function to the given timeout', async () => {
    const input = await updated(new LambdaFunction('Container', imageService).withTimeout(60));

    expect(input.Timeout).toBe(60);
  });

  it('keeps an existing timeout when none is given', async () => {
    const input = await updated(new LambdaFunction('Container', imageService));

    expect(input.Timeout).toBe(300);
  });

  it('keeps a matching timeout', async () => {
    const input = await updated(new LambdaFunction('Container', imageService).withTimeout(300));

    expect(input.Timeout).toBe(300);
  });
});

describe('aws lambda update conflict', () => {
  const imageService = new LambdaImageService(new Environment(new Logger()));
  const IMAGE_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/acme/app@sha256:abc';

  const timing = { ...CONFLICT };
  beforeAll(() => Object.assign(CONFLICT, { minTimeout: 1, maxTimeout: 1 }));
  afterAll(() => Object.assign(CONFLICT, timing));

  type Send = (command: { constructor: { name: string } }) => Promise<unknown>;

  const conflict = (): Error => Object.assign(new Error('Pending'), { name: 'ResourceConflictException' });

  const deploy = async (failing: string, failures: number, error: Error = conflict()): Promise<string[]> => {
    const fn = new LambdaFunction('Sandbox', imageService);
    fn['FunctionArn'].next('arn:aws:lambda:us-east-1:123456789012:function:acme_app');
    fn['Qualifier'].next('sha256-abc');
    fn['ImageUri'].next(IMAGE_URI);
    fn['Command'].next([]);
    fn['WorkingDirectory'].next(undefined);

    const configuration = { FunctionName: 'acme_app', State: 'Active', LastUpdateStatus: 'Successful' };
    const sent: string[] = [];
    const send: Send = (command) => {
      const { name } = command.constructor;
      sent.push(name);
      if (name === 'GetFunctionCommand') {
        return Promise.resolve({
          Code: { ImageUri: `${IMAGE_URI}-previous` },
          Configuration: { ...configuration, Version: '$LATEST' },
        });
      }
      return name === failing && sent.filter((s) => s === name).length <= failures
        ? Promise.reject(error)
        : Promise.resolve({ ...configuration, Version: '$LATEST' });
    };
    (fn['lambda'] as unknown as { send: Send }).send = send;

    await lastValueFrom(fn['prepare']().updates[2]!);
    return sent;
  };

  it.each(['UpdateFunctionConfigurationCommand', 'UpdateFunctionCodeCommand'])(
    'retries %s while the function is busy',
    async (name) => {
      const sent = await deploy(name, 2);

      expect(sent.filter((s) => s === name)).toHaveLength(3);
    }
  );

  it('gives up on a function that stays busy', async () => {
    await expect(deploy('UpdateFunctionConfigurationCommand', Infinity)).rejects.toThrow('Pending');
  });

  it('does not retry any other error', async () => {
    const error = Object.assign(new Error('nope'), { name: 'InvalidParameterValueException' });

    await expect(deploy('UpdateFunctionCodeCommand', 1, error)).rejects.toThrow('nope');
  });
});

describe('aws lambda change logs', () => {
  const fn = new LambdaFunction('Sandbox', new LambdaImageService(new Environment(new Logger())));

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['CreateFunctionCommand', { FunctionName: 'acme' }, 'CreateFunction: acme'],
    ['UpdateFunctionCodeCommand', { FunctionName: 'acme' }, 'UpdateFunctionCode: acme'],
    ['DeleteRoleCommand', { RoleName: 'role' }, 'DeleteRole: role'],
    ['PutRolePolicyCommand', { RoleName: 'role' }, 'PutRolePolicy: role'],
    ['PublishVersionCommand', { FunctionName: 'acme' }, 'PublishVersion: acme'],
    ['CreateScheduleGroupCommand', { Name: 'group' }, 'CreateScheduleGroup: group'],
    ['PutObjectCommand', { Bucket: 'bucket', Key: 'key' }, 'PutObject: key'],
    ['CreateBucketCommand', { Bucket: 'bucket' }, 'CreateBucket: bucket'],
    ['CreateMicrovmImageCommand', { name: 'box' }, 'CreateMicrovmImage: box'],
    ['UpdateMicrovmImageCommand', { imageIdentifier: 'arn' }, 'UpdateMicrovmImage: arn'],
    ['RunMicrovmCommand', { imageIdentifier: 'arn', runHookPayload: 'secret' }, 'RunMicrovm: arn'],
    ['TerminateMicrovmCommand', { microvmIdentifier: 'mvm-1' }, 'TerminateMicrovm: mvm-1'],
    ['TagResourceCommand', { FunctionName: 'acme' }, 'TagResource: acme'],
    ['CreateRepositoryCommand', { repositoryName: 'acme' }, 'CreateRepository: acme'],
  ])('logs %s at info', (commandName, input, message) => {
    const info = jest.spyOn(fn['log'], 'info');

    fn.info({ clientName: 'LambdaClient', commandName, input });

    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(message);
  });

  it.each(['GetFunctionCommand', 'ListAliasesCommand', 'CreateMicrovmAuthTokenCommand'])(
    'leaves %s out of info',
    (commandName) => {
      const info = jest.spyOn(fn['log'], 'info');

      fn.info({ clientName: 'LambdaClient', commandName, input: { FunctionName: 'acme' } });

      expect(info).not.toHaveBeenCalled();
    }
  );

  it('never logs the input', () => {
    const info = jest.spyOn(fn['log'], 'info');
    const Environment = { Variables: { SECRET: 'hunter2' } };

    fn.info({ commandName: 'UpdateFunctionConfigurationCommand', input: { FunctionName: 'acme', Environment } });

    expect(info.mock.calls.flat()).toEqual(['UpdateFunctionConfiguration: acme']);
  });
});

describe('aws lambda function url', () => {
  const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:acme_app';

  type Sent = { name: string; input: Record<string, unknown> };

  const deployUrl = async (exists: boolean): Promise<Sent[]> => {
    const fn = new LambdaFunction('Container', new LambdaImageService(new Environment(new Logger())));
    fn['FunctionArn'].next(FUNCTION_ARN);
    fn['AliasArn'].next(`${FUNCTION_ARN}:sha256-abc`);

    const sent: Sent[] = [];
    const send = (command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown> => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === 'UpdateFunctionUrlConfigCommand' && !exists) {
        return Promise.reject(new Error('ResourceNotFoundException'));
      }
      return Promise.resolve({ FunctionUrl: 'https://abc.lambda-url.us-east-1.on.aws/' });
    };
    (fn['lambda'] as unknown as { send: typeof send }).send = send;

    await lastValueFrom(fn['prepare']().updates[4]!);
    return sent;
  };

  it('clears the CORS config on an existing function url, leaving CORS to the routes', async () => {
    const sent = await deployUrl(true);
    const update = sent.find(({ name }) => name === 'UpdateFunctionUrlConfigCommand')!;
    expect(update.input.Qualifier).toBe('sha256-abc');
    expect(update.input.Cors).toEqual({});
  });

  it('creates a function url without a CORS config', async () => {
    const sent = await deployUrl(false);
    const create = sent.find(({ name }) => name === 'CreateFunctionUrlConfigCommand')!;
    expect(create.input.Qualifier).toBe('sha256-abc');
    expect(create.input).not.toHaveProperty('Cors');
  });
});

describe('aws lambda alias pruning', () => {
  const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:acme_app';

  type Sent = { name: string; input: Record<string, unknown> };

  const prune = async (
    current: string,
    pages: string[][],
    fail: Record<string, Error> = {}
  ): Promise<{ sent: Sent[]; deleted: string[] }> => {
    const fn = new LambdaFunction('Container', new LambdaImageService(new Environment(new Logger())));
    const sent: Sent[] = [];
    const send = (command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown> => {
      const { name } = command.constructor;
      sent.push({ name, input: command.input });
      if (fail[name]) {
        return Promise.reject(fail[name]);
      }
      if (name === 'ListAliasesCommand') {
        const page = command.input.Marker ? Number(command.input.Marker) : 0;
        return Promise.resolve({
          Aliases: pages[page]!.map((Name) => ({ Name, AliasArn: `${FUNCTION_ARN}:${Name}` })),
          NextMarker: page + 1 < pages.length ? String(page + 1) : undefined,
        });
      }
      return Promise.resolve({});
    };
    (fn['lambda'] as unknown as { send: typeof send }).send = send;

    await lastValueFrom(fn['pruneAliases'](FUNCTION_ARN, `${FUNCTION_ARN}:${current}`));
    const deleted = sent.filter(({ name }) => name === 'DeleteAliasCommand').map(({ input }) => input.Name as string);
    return { sent, deleted };
  };

  it('deletes superseded untagged aliases and their function urls, across pages', async () => {
    const { sent, deleted } = await prune('rowdy', [
      ['rowdy', 'untagged-aaaaaaaa'],
      ['staging', 'untagged-bbbbbbbb'],
    ]);
    expect(deleted).toEqual(['untagged-aaaaaaaa', 'untagged-bbbbbbbb']);
    const urls = sent.filter(({ name }) => name === 'DeleteFunctionUrlConfigCommand').map(({ input }) => input);
    expect(urls).toEqual([
      { FunctionName: FUNCTION_ARN, Qualifier: 'untagged-aaaaaaaa' },
      { FunctionName: FUNCTION_ARN, Qualifier: 'untagged-bbbbbbbb' },
    ]);
  });

  it('keeps the alias being deployed even when it is untagged', async () => {
    const { deleted } = await prune('untagged-cccccccc', [['untagged-aaaaaaaa', 'untagged-cccccccc']]);
    expect(deleted).toEqual(['untagged-aaaaaaaa']);
  });

  it('never touches tagged aliases', async () => {
    const { deleted } = await prune('rowdy', [['rowdy', 'latest', 'staging', 'untagged']]);
    expect(deleted).toEqual([]);
  });

  it('deletes the alias when it has no function url', async () => {
    const notFound = Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
    const { deleted } = await prune('rowdy', [['rowdy', 'untagged-aaaaaaaa']], {
      DeleteFunctionUrlConfigCommand: notFound,
    });
    expect(deleted).toEqual(['untagged-aaaaaaaa']);
  });

  it('does not fail the deploy when pruning is denied', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    await expect(prune('rowdy', [['rowdy', 'untagged-aaaaaaaa']], { ListAliasesCommand: denied })).resolves.toEqual({
      sent: [expect.objectContaining({ name: 'ListAliasesCommand' })],
      deleted: [],
    });
    const { deleted } = await prune('rowdy', [['rowdy', 'untagged-aaaaaaaa', 'untagged-bbbbbbbb']], {
      DeleteAliasCommand: denied,
    });
    expect(deleted).toEqual(['untagged-aaaaaaaa', 'untagged-bbbbbbbb']);
  });

  it('runs as the last deploy update, against the alias just deployed', async () => {
    const fn = new LambdaFunction('Container', new LambdaImageService(new Environment(new Logger())));
    fn['FunctionArn'].next(FUNCTION_ARN);
    fn['AliasArn'].next(`${FUNCTION_ARN}:rowdy`);
    const pruned: string[][] = [];
    (fn as unknown as { pruneAliases: (f: string, a: string) => unknown }).pruneAliases = (f, a) => {
      pruned.push([f, a]);
      return of({ $metadata: {} });
    };
    const { updates } = fn['prepare']();
    await lastValueFrom(updates[updates.length - 1]!);
    expect(pruned).toEqual([[FUNCTION_ARN, `${FUNCTION_ARN}:rowdy`]]);
  });
});

describe('aws lambda entrypoint', () => {
  it('starts the binary by the absolute path the Dockerfile copies it to', () => {
    const dockerfile = readFileSync(join(__dirname, '../../../Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(new RegExp(`^COPY --from=build /work/bin/rowdy ${ROWDY_ENTRYPOINT[0]}$`, 'm'));
    expect(dockerfile).toMatch(new RegExp(`^ENTRYPOINT \\[ "${ROWDY_ENTRYPOINT[0]}" \\]$`, 'm'));

    const fn = new LambdaFunction('Container', new LambdaImageService(new Environment(new Logger())));
    expect(fn['EntryPoint'].getValue()).toEqual(ROWDY_ENTRYPOINT);
  });

  describe('host stores', () => {
    class FakeStore extends CdnStore {
      readonly writes: Record<string, string>[] = [];
      constructor() {
        super('fake');
      }
      get name(): string {
        return 'fake';
      }
      write(values: Record<string, string>): Observable<Written> {
        this.writes.push(values);
        return of({ store: this.name, target: this.target, written: Object.keys(values), skipped: [] });
      }
    }

    it("writes the deployment's state, not its environment", async () => {
      const imageService = new LambdaImageService(new Environment(new Logger()));
      const ALIAS_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:library+ubuntu@rowdy.run:latest';
      const ROLE_ARN = 'arn:aws:iam::123456789012:role/library+ubuntu@rowdy.run';
      const fn = new LambdaFunction('Container', imageService)
        .withImage('ubuntu:noble-20251001')
        .withSecrets('API_KEY=hunter2');
      fn['FunctionUrl'].next('https://abc.lambda-url.us-east-1.on.aws/');
      fn['AliasArn'].next(ALIAS_ARN);
      fn['RoleArn'].next(ROLE_ARN);
      const store = new FakeStore();

      await lastValueFrom(fn['writeStore'](store));

      expect(store.writes).toEqual([
        { FunctionUrl: 'https://abc.lambda-url.us-east-1.on.aws/', AliasArn: ALIAS_ARN, RoleArn: ROLE_ARN },
      ]);
    });
  });
});
