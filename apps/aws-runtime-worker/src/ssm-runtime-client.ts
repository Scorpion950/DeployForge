import { AWS_RUNTIME_MIN_SSM_AGENT_VERSION } from '@deployforge/contracts';
import type { CommandRunner } from './command-runner';
import { type AwsRuntimeWorkerConfig, redactAwsRuntimeOutput } from './config';
import type { VerifiedAwsRuntimeSession } from './aws-session';

export class AwsHostCheckError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AwsHostCheckError';
  }
}

export interface VerifiedAwsHostState {
  instanceId: string;
  instanceState: string;
  systemStatus: string | null;
  instanceStatus: string | null;
  publicIp: string | null;
  privateIp: string | null;
  ssmPingStatus: string;
  ssmAgentVersion: string;
  allowedIngressCidr: string | null;
  ecrVerified: boolean;
}

export function isSsmAgentVersionSupported(actual: string, minimum = AWS_RUNTIME_MIN_SSM_AGENT_VERSION): boolean {
  const parse = (v: string) => v.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(actual);
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av > bv) return true;
    if (av < bv) return false;
  }
  return true;
}

export async function inspectAwsHostState(params: {
  config: AwsRuntimeWorkerConfig;
  runner: CommandRunner;
  session: VerifiedAwsRuntimeSession;
  projectId: string;
  stackId: string;
  instanceId: string;
  securityGroupId: string;
  expectedInstanceProfileName: string | null;
  ecrRepositoryName: string | null;
  secretsToRedact: string[];
}): Promise<VerifiedAwsHostState> {
  const { config, runner, session } = params;
  const execOpts = { env: session.scopedAwsEnv, timeoutMs: 20_000 };

  const ec2Res = await runner.exec(
    config.awsBin,
    ['ec2', 'describe-instances', '--instance-ids', params.instanceId, '--output', 'json'],
    execOpts,
  );
  if (ec2Res.exitCode !== 0) {
    throw new AwsHostCheckError(
      'AWS_EC2_DESCRIBE_FAILED',
      `Unable to inspect EC2 instance ${params.instanceId}: ${redactAwsRuntimeOutput(ec2Res.stderr || ec2Res.stdout, params.secretsToRedact).slice(0, 200)}`,
    );
  }

  const ec2Json = JSON.parse(ec2Res.stdout) as {
    Reservations?: Array<{
      Instances?: Array<{
        InstanceId?: string;
        State?: { Name?: string };
        PublicIpAddress?: string;
        PrivateIpAddress?: string;
        IamInstanceProfile?: { Arn?: string };
        Tags?: Array<{ Key?: string; Value?: string }>;
      }>;
    }>;
  };
  const inst = ec2Json.Reservations?.[0]?.Instances?.[0];
  if (!inst) {
    throw new AwsHostCheckError(
      'AWS_EC2_NOT_FOUND',
      `EC2 instance ${params.instanceId} was not found in ${session.region}. Reconcile infrastructure before deploying.`,
    );
  }

  const tagMap = new Map<string, string>();
  for (const t of inst.Tags ?? []) {
    if (t.Key && t.Value !== undefined) tagMap.set(t.Key, t.Value);
  }
  if (
    tagMap.get('ManagedBy') !== 'deployforge-infra-worker' ||
    tagMap.get('ProjectId') !== params.projectId ||
    tagMap.get('StackId') !== params.stackId
  ) {
    throw new AwsHostCheckError(
      'AWS_OWNERSHIP_DRIFT',
      `EC2 instance ${params.instanceId} ownership tags do not match this project/stack.`,
    );
  }

  const instanceState = inst.State?.Name ?? 'unknown';
  if (params.expectedInstanceProfileName) {
    const arn = inst.IamInstanceProfile?.Arn ?? '';
    if (!arn.endsWith(`/${params.expectedInstanceProfileName}`)) {
      throw new AwsHostCheckError(
        'AWS_INSTANCE_PROFILE_MISMATCH',
        `EC2 instance profile does not match expected ${params.expectedInstanceProfileName}.`,
      );
    }
  }

  let systemStatus: string | null = null;
  let instanceStatus: string | null = null;
  if (instanceState === 'running') {
    const statusRes = await runner.exec(
      config.awsBin,
      ['ec2', 'describe-instance-status', '--instance-ids', params.instanceId, '--output', 'json'],
      execOpts,
    );
    if (statusRes.exitCode === 0) {
      const st = JSON.parse(statusRes.stdout) as {
        InstanceStatuses?: Array<{
          SystemStatus?: { Status?: string };
          InstanceStatus?: { Status?: string };
        }>;
      };
      systemStatus = st.InstanceStatuses?.[0]?.SystemStatus?.Status ?? null;
      instanceStatus = st.InstanceStatuses?.[0]?.InstanceStatus?.Status ?? null;
    }
  }

  const ssmRes = await runner.exec(
    config.awsBin,
    [
      'ssm',
      'describe-instance-information',
      '--filters',
      `Key=InstanceIds,Values=${params.instanceId}`,
      '--output',
      'json',
    ],
    execOpts,
  );
  let ssmPingStatus = 'NotRegistered';
  let ssmAgentVersion = '0.0.0.0';
  if (ssmRes.exitCode === 0) {
    const ssm = JSON.parse(ssmRes.stdout) as {
      InstanceInformationList?: Array<{ PingStatus?: string; AgentVersion?: string }>;
    };
    ssmPingStatus = ssm.InstanceInformationList?.[0]?.PingStatus ?? 'NotRegistered';
    ssmAgentVersion = ssm.InstanceInformationList?.[0]?.AgentVersion ?? '0.0.0.0';
  }

  const sgRes = await runner.exec(
    config.awsBin,
    ['ec2', 'describe-security-groups', '--group-ids', params.securityGroupId, '--output', 'json'],
    execOpts,
  );
  if (sgRes.exitCode !== 0) {
    throw new AwsHostCheckError(
      'AWS_SG_DESCRIBE_FAILED',
      `Failed to verify security group ${params.securityGroupId}.`,
    );
  }
  const sgJson = JSON.parse(sgRes.stdout) as {
    SecurityGroups?: Array<{
      IpPermissions?: Array<{
        IpProtocol?: string;
        FromPort?: number;
        ToPort?: number;
        IpRanges?: Array<{ CidrIp?: string }>;
      }>;
    }>;
  };
  const perms = sgJson.SecurityGroups?.[0]?.IpPermissions ?? [];
  let allowedIngressCidr: string | null = null;
  if (perms.length > 0) {
    const httpPerm = perms.find(
      (p) => p.IpProtocol === 'tcp' && p.FromPort === 80 && p.ToPort === 80,
    );
    const firstCidr = httpPerm?.IpRanges?.[0]?.CidrIp ?? null;
    if (perms.length > 1 || !httpPerm || !firstCidr || firstCidr === '0.0.0.0/0') {
      throw new AwsHostCheckError(
        'AWS_SG_POLICY_DRIFT',
        `Security group ${params.securityGroupId} inbound rules drifted outside the approved single /32 HTTP policy.`,
      );
    }
    allowedIngressCidr = firstCidr;
  }

  let ecrVerified = false;
  if (params.ecrRepositoryName) {
    const ecrRes = await runner.exec(
      config.awsBin,
      ['ecr', 'describe-repositories', '--repository-names', params.ecrRepositoryName, '--output', 'json'],
      execOpts,
    );
    if (ecrRes.exitCode !== 0) {
      throw new AwsHostCheckError(
        'AWS_ECR_MISSING',
        `Private ECR repository ${params.ecrRepositoryName} could not be verified in ${session.region}.`,
      );
    }
    ecrVerified = true;
  }

  return {
    instanceId: params.instanceId,
    instanceState,
    systemStatus,
    instanceStatus,
    publicIp: inst.PublicIpAddress ?? null,
    privateIp: inst.PrivateIpAddress ?? null,
    ssmPingStatus,
    ssmAgentVersion,
    allowedIngressCidr,
    ecrVerified,
  };
}

export async function putReleaseEnvParameter(params: {
  config: AwsRuntimeWorkerConfig;
  runner: CommandRunner;
  session: VerifiedAwsRuntimeSession;
  projectId: string;
  operationId: string;
  envVars: Record<string, string>;
  secretsToRedact: string[];
}): Promise<string> {
  const paramName = `/deployforge/projects/${params.projectId}/releases/${params.operationId}/env`;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(params.envVars)) {
    if (/[\r\n\0]/.test(v)) {
      throw new AwsHostCheckError(
        'UNSUPPORTED_MULTILINE_ENV',
        `Environment variable "${k}" contains newline characters unsupported by single-line container env delivery.`,
      );
    }
    lines.push(`${k}=${v}`);
  }
  const valueStr = lines.join('\n');

  const payload = JSON.stringify({
    Name: paramName,
    Value: valueStr,
    Type: 'SecureString',
    Overwrite: true,
    Tier: 'Standard',
    Description: 'DeployForge ephemeral snapshot-bound runtime variables',
  });

  const res = await params.runner.exec(
    params.config.awsBin,
    ['ssm', 'put-parameter', '--cli-input-json', 'file:///dev/stdin', '--output', 'json'],
    {
      env: params.session.scopedAwsEnv,
      stdin: payload,
      timeoutMs: 20_000,
    },
  );
  if (res.exitCode !== 0) {
    throw new AwsHostCheckError(
      'SSM_PARAM_WRITE_FAILED',
      `Failed to write protected runtime variables to SSM Parameter Store: ${redactAwsRuntimeOutput(res.stderr || res.stdout, params.secretsToRedact).slice(0, 200)}`,
    );
  }
  return paramName;
}

export async function deleteReleaseEnvParameter(params: {
  config: AwsRuntimeWorkerConfig;
  runner: CommandRunner;
  session: VerifiedAwsRuntimeSession;
  paramName: string;
}): Promise<void> {
  await params.runner
    .exec(
      params.config.awsBin,
      ['ssm', 'delete-parameter', '--name', params.paramName],
      { env: params.session.scopedAwsEnv, timeoutMs: 15_000 },
    )
    .catch(() => undefined);
}

export interface RuntimeSsmCommandParams {
  Action: 'bootstrap_check' | 'deploy' | 'start' | 'stop' | 'restart' | 'remove' | 'status' | 'logs';
  OperationId: string;
  ProjectId: string;
  Generation: string;
  ImageRef?: string;
  InternalPort?: string;
  HealthPath?: string;
  ReleaseMarker?: string;
  EnvParamPath?: string;
  AppFramework?: string;
  LogTail?: string;
}

export interface SsmCommandResult {
  commandId: string;
  status: string;
  statusDetails: string | null;
  stdout: string;
  stderr: string;
  parsedJson: Record<string, unknown> | null;
}

export async function sendAndObserveRuntimeSsmCommand(params: {
  config: AwsRuntimeWorkerConfig;
  runner: CommandRunner;
  session: VerifiedAwsRuntimeSession;
  documentName: string;
  instanceId: string;
  parameters: RuntimeSsmCommandParams;
  secretsToRedact: string[];
  timeoutMs?: number;
  onDispatched?: (commandId: string, deadline: Date) => Promise<void>;
  shouldCancel?: () => Promise<boolean>;
}): Promise<SsmCommandResult> {
  const { config, runner, session } = params;
  const timeoutMs = params.timeoutMs ?? config.commandTimeoutMs;
  const deadline = new Date(Date.now() + timeoutMs);

  const ssmParams: Record<string, string[]> = {
    Action: [params.parameters.Action],
    OperationId: [params.parameters.OperationId],
    ProjectId: [params.parameters.ProjectId],
    Generation: [params.parameters.Generation],
  };
  if (params.parameters.ImageRef) ssmParams.ImageRef = [params.parameters.ImageRef];
  if (params.parameters.InternalPort) ssmParams.InternalPort = [params.parameters.InternalPort];
  if (params.parameters.HealthPath) ssmParams.HealthPath = [params.parameters.HealthPath];
  if (params.parameters.ReleaseMarker) ssmParams.ReleaseMarker = [params.parameters.ReleaseMarker];
  if (params.parameters.EnvParamPath) ssmParams.EnvParamPath = [params.parameters.EnvParamPath];
  if (params.parameters.AppFramework) ssmParams.AppFramework = [params.parameters.AppFramework];
  if (params.parameters.LogTail) ssmParams.LogTail = [params.parameters.LogTail];

  const sendInput = JSON.stringify({
    DocumentName: params.documentName,
    InstanceIds: [params.instanceId],
    TimeoutSeconds: Math.max(60, Math.floor(timeoutMs / 1000)),
    Parameters: ssmParams,
  });

  const sendRes = await runner.exec(
    config.awsBin,
    ['ssm', 'send-command', '--cli-input-json', 'file:///dev/stdin', '--output', 'json'],
    { env: session.scopedAwsEnv, stdin: sendInput, timeoutMs: 25_000 },
  );
  if (sendRes.exitCode !== 0) {
    throw new AwsHostCheckError(
      'SSM_SEND_COMMAND_FAILED',
      `Failed to dispatch SSM document ${params.documentName}: ${redactAwsRuntimeOutput(sendRes.stderr || sendRes.stdout, params.secretsToRedact).slice(0, 240)}`,
    );
  }

  const sendJson = JSON.parse(sendRes.stdout) as { Command?: { CommandId?: string } };
  const commandId = sendJson.Command?.CommandId;
  if (!commandId) {
    throw new AwsHostCheckError(
      'SSM_COMMAND_ID_MISSING',
      'SSM SendCommand succeeded without returning a CommandId.',
    );
  }

  if (params.onDispatched) {
    await params.onDispatched(commandId, deadline);
  }

  return observeExistingSsmCommand({
    config,
    runner,
    session,
    commandId,
    instanceId: params.instanceId,
    deadline,
    secretsToRedact: params.secretsToRedact,
    shouldCancel: params.shouldCancel,
  });
}

export async function observeExistingSsmCommand(params: {
  config: AwsRuntimeWorkerConfig;
  runner: CommandRunner;
  session: VerifiedAwsRuntimeSession;
  commandId: string;
  instanceId: string;
  deadline: Date;
  secretsToRedact: string[];
  shouldCancel?: () => Promise<boolean>;
}): Promise<SsmCommandResult> {
  const { config, runner, session, commandId, instanceId, deadline } = params;
  let cancelSent = false;

  while (Date.now() < deadline.getTime()) {
    if (params.shouldCancel && !cancelSent && (await params.shouldCancel())) {
      cancelSent = true;
      await runner
        .exec(
          config.awsBin,
          ['ssm', 'cancel-command', '--command-id', commandId, '--instance-ids', instanceId],
          { env: session.scopedAwsEnv, timeoutMs: 15_000 },
        )
        .catch(() => undefined);
    }

    const inv = await runner.exec(
      config.awsBin,
      [
        'ssm',
        'get-command-invocation',
        '--command-id',
        commandId,
        '--instance-id',
        instanceId,
        '--output',
        'json',
      ],
      { env: session.scopedAwsEnv, timeoutMs: 20_000 },
    );

    if (inv.exitCode !== 0) {
      if (/InvocationDoesNotExist/i.test(inv.stderr)) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw new AwsHostCheckError(
        'SSM_OBSERVE_FAILED',
        `Unable to observe SSM command ${commandId}: ${redactAwsRuntimeOutput(inv.stderr, params.secretsToRedact).slice(0, 200)}`,
      );
    }

    const data = JSON.parse(inv.stdout) as {
      Status?: string;
      StatusDetails?: string;
      StandardOutputContent?: string;
      StandardErrorContent?: string;
    };

    const status = data.Status ?? 'Pending';
    const statusDetails = data.StatusDetails ?? null;
    if (
      status === 'Success' ||
      status === 'Failed' ||
      status === 'TimedOut' ||
      status === 'Cancelled' ||
      status === 'Undeliverable' ||
      status === 'Terminated'
    ) {
      const stdout = redactAwsRuntimeOutput(data.StandardOutputContent || '', params.secretsToRedact);
      const stderr = redactAwsRuntimeOutput(data.StandardErrorContent || '', params.secretsToRedact);
      let parsedJson: Record<string, unknown> | null = null;
      const trimmed = stdout.trim();
      if (trimmed) {
        const lastLine = trimmed.split('\n').pop()?.trim() ?? '';
        try {
          parsedJson = JSON.parse(lastLine) as Record<string, unknown>;
        } catch {
          try {
            parsedJson = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            parsedJson = null;
          }
        }
      }
      return {
        commandId,
        status,
        statusDetails,
        stdout,
        stderr,
        parsedJson,
      };
    }

    await new Promise((r) => setTimeout(r, 2000));
  }

  return {
    commandId,
    status: 'TimedOut',
    statusDetails: 'DeployForge command observation deadline exceeded.',
    stdout: '',
    stderr: '',
    parsedJson: null,
  };
}
