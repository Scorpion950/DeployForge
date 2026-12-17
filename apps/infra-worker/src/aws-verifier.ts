import type {
  InfraObservedResourcesDto,
  InfraResidualItemDto,
} from '@deployforge/contracts';
import { type CommandRunner, redactAwsOutput } from './command-runner';
import type { InfraWorkerConfig } from './config';

export interface TerraformOutputsMap {
  vpcId: string | null;
  subnetId: string | null;
  availabilityZone: string | null;
  internetGatewayId: string | null;
  routeTableId: string | null;
  securityGroupId: string | null;
  instanceId: string | null;
  instanceType: string | null;
  amiId: string | null;
  rootVolumeId: string | null;
  privateIp: string | null;
  publicIp: string | null;
  instanceProfileName: string | null;
  instanceProfileArn: string | null;
  ecrRepositoryName: string | null;
  ecrRepositoryArn: string | null;
  ecrRepositoryUrl: string | null;
  ssmDocumentName: string | null;
  appIngressCidr: string | null;
  cloudwatchLogGroupName: string | null;
  cloudwatchLogRetentionDays: number | null;
}

export async function resolveLatestAl2023Ami(params: {
  runner: CommandRunner;
  config: InfraWorkerConfig;
  scopedAwsEnv: Record<string, string>;
  secrets: string[];
}): Promise<string> {
  const res = await params.runner.exec(
    params.config.awsBin,
    [
      'ec2',
      'describe-images',
      '--owners',
      'amazon',
      '--filters',
      'Name=name,Values=al2023-ami-2023*-x86_64',
      'Name=architecture,Values=x86_64',
      'Name=virtualization-type,Values=hvm',
      'Name=root-device-type,Values=ebs',
      'Name=state,Values=available',
      '--query',
      'sort_by(Images,&CreationDate)[-1].ImageId',
      '--output',
      'text',
    ],
    { env: params.scopedAwsEnv, timeoutMs: 25_000 },
  );

  const amiId = res.stdout.trim();
  if (res.exitCode !== 0 || !/^ami-[0-9a-f]{8,17}$/.test(amiId)) {
    throw new Error(
      `Unable to resolve latest Amazon Linux 2023 x86_64 AMI in ${params.scopedAwsEnv.AWS_REGION}: ${redactAwsOutput(res.stderr || res.stdout, params.secrets).slice(0, 200)}`,
    );
  }
  return amiId;
}

export function extractOutputsFromTerraformJson(rawStdout: string): TerraformOutputsMap {
  const raw = JSON.parse(rawStdout) as Record<string, { value?: unknown }>;
  const str = (k: string): string | null => {
    const v = raw[k]?.value;
    return typeof v === 'string' && v.length > 0 ? v : null;
  };
  return {
    vpcId: str('vpc_id'),
    subnetId: str('public_subnet_id'),
    availabilityZone: str('availability_zone'),
    internetGatewayId: str('internet_gateway_id'),
    routeTableId: str('route_table_id'),
    securityGroupId: str('security_group_id'),
    instanceId: str('instance_id'),
    instanceType: str('instance_type'),
    amiId: str('ami_id'),
    rootVolumeId: str('root_volume_id'),
    privateIp: str('instance_private_ip'),
    publicIp: str('instance_public_ip'),
    instanceProfileName: str('instance_profile_name'),
    instanceProfileArn: str('instance_profile_arn'),
    ecrRepositoryName: str('ecr_repository_name'),
    ecrRepositoryArn: str('ecr_repository_arn'),
    ecrRepositoryUrl: str('ecr_repository_url'),
    ssmDocumentName: str('ssm_document_name'),
    appIngressCidr: str('app_ingress_cidr'),
    cloudwatchLogGroupName: str('cloudwatch_log_group_name'),
    cloudwatchLogRetentionDays:
      typeof raw.cloudwatch_log_retention_days?.value === 'number'
        ? raw.cloudwatch_log_retention_days.value
        : null,
  };
}

export function buildConsoleLinks(
  region: string,
  outputs: {
    vpcId?: string | null;
    instanceId?: string | null;
    instanceProfileName?: string | null;
    stateBucket?: string | null;
    ecrRepositoryName?: string | null;
  },
) {
  return {
    vpc: outputs.vpcId
      ? `https://${region}.console.aws.amazon.com/vpcconsole/home?region=${region}#VpcDetails:VpcId=${encodeURIComponent(outputs.vpcId)}`
      : null,
    ec2Instance: outputs.instanceId
      ? `https://${region}.console.aws.amazon.com/ec2/home?region=${region}#InstanceDetails:instanceId=${encodeURIComponent(outputs.instanceId)}`
      : null,
    ssmManagedNodes: outputs.instanceId
      ? `https://${region}.console.aws.amazon.com/systems-manager/fleet-manager/managed-nodes?region=${region}`
      : null,
    iamRoles: outputs.instanceProfileName
      ? `https://console.aws.amazon.com/iam/home#/roles`
      : null,
    stateBucket: outputs.stateBucket
      ? `https://s3.console.aws.amazon.com/s3/buckets/${encodeURIComponent(outputs.stateBucket)}?region=${region}`
      : null,
    ecrRepository: outputs.ecrRepositoryName
      ? `https://${region}.console.aws.amazon.com/ecr/repositories?region=${region}`
      : null,
  };
}

export async function verifyProvisionedAwsResources(params: {
  runner: CommandRunner;
  config: InfraWorkerConfig;
  scopedAwsEnv: Record<string, string>;
  secrets: string[];
  accountId: string;
  region: string;
  stateBucket: string;
  outputs: TerraformOutputsMap;
}): Promise<InfraObservedResourcesDto> {
  const { runner, config, scopedAwsEnv, outputs, region } = params;
  const execOpts = { env: scopedAwsEnv, timeoutMs: 20_000 };

  let sgIngressCount: number | null = null;
  if (outputs.securityGroupId) {
    const sgRes = await runner.exec(
      config.awsBin,
      ['ec2', 'describe-security-groups', '--group-ids', outputs.securityGroupId, '--output', 'json'],
      execOpts,
    );
    if (sgRes.exitCode !== 0) {
      throw new Error(`Security group verification failed: ${redactAwsOutput(sgRes.stderr, params.secrets)}`);
    }
    const parsed = JSON.parse(sgRes.stdout) as {
      SecurityGroups?: Array<{
        IpPermissions?: Array<{
          IpProtocol?: string;
          FromPort?: number;
          ToPort?: number;
          IpRanges?: Array<{ CidrIp?: string }>;
        }>;
      }>;
    };
    const perms = parsed.SecurityGroups?.[0]?.IpPermissions ?? [];
    sgIngressCount = perms.length;
    if (!outputs.appIngressCidr && sgIngressCount > 0) {
      throw new Error(
        `Security group ${outputs.securityGroupId} unexpectedly allows ${sgIngressCount} inbound rules while ingress is closed.`,
      );
    }
    if (outputs.appIngressCidr) {
      const invalidRule = perms.find(
        (p) =>
          p.IpProtocol !== 'tcp' ||
          p.FromPort !== 80 ||
          p.ToPort !== 80 ||
          (p.IpRanges ?? []).some((r) => r.CidrIp !== outputs.appIngressCidr),
      );
      if (sgIngressCount > 1 || invalidRule) {
        throw new Error(
          `Security group ${outputs.securityGroupId} inbound rules do not match approved ${outputs.appIngressCidr} HTTP-only rule.`,
        );
      }
    }
  }

  let instanceState: string | null = null;
  let instanceSystemStatus: string | null = null;
  let instanceStatusCheck: string | null = null;
  let rootVolumeEncrypted: boolean | null = null;

  if (outputs.instanceId) {
    const deadline = Date.now() + config.verifyWaitTimeoutMs;
    while (Date.now() < deadline) {
      const desc = await runner.exec(
        config.awsBin,
        ['ec2', 'describe-instances', '--instance-ids', outputs.instanceId, '--output', 'json'],
        execOpts,
      );
      if (desc.exitCode === 0) {
        const parsed = JSON.parse(desc.stdout) as {
          Reservations?: Array<{ Instances?: Array<{ State?: { Name?: string } }> }>;
        };
        instanceState = parsed.Reservations?.[0]?.Instances?.[0]?.State?.Name ?? null;
        if (instanceState === 'running') {
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 3000));
    }

    if (instanceState !== 'running') {
      throw new Error(
        `EC2 instance ${outputs.instanceId} did not reach running state (observed: ${instanceState ?? 'unknown'}).`,
      );
    }

    const statusRes = await runner.exec(
      config.awsBin,
      ['ec2', 'describe-instance-status', '--instance-ids', outputs.instanceId, '--output', 'json'],
      execOpts,
    );
    if (statusRes.exitCode === 0) {
      const st = JSON.parse(statusRes.stdout) as {
        InstanceStatuses?: Array<{
          SystemStatus?: { Status?: string };
          InstanceStatus?: { Status?: string };
        }>;
      };
      instanceSystemStatus = st.InstanceStatuses?.[0]?.SystemStatus?.Status ?? 'initializing';
      instanceStatusCheck = st.InstanceStatuses?.[0]?.InstanceStatus?.Status ?? 'initializing';
    }
  }

  if (outputs.rootVolumeId) {
    const volRes = await runner.exec(
      config.awsBin,
      ['ec2', 'describe-volumes', '--volume-ids', outputs.rootVolumeId, '--output', 'json'],
      execOpts,
    );
    if (volRes.exitCode === 0) {
      const parsed = JSON.parse(volRes.stdout) as {
        Volumes?: Array<{ Encrypted?: boolean }>;
      };
      rootVolumeEncrypted = Boolean(parsed.Volumes?.[0]?.Encrypted);
      if (!rootVolumeEncrypted) {
        throw new Error(`Root EBS volume ${outputs.rootVolumeId} is not encrypted.`);
      }
    }
  }

  let ssmPingStatus: string | null = 'Pending';
  let ssmLastPingDateTime: string | null = null;
  let ssmAgentVersion: string | null = null;
  let bootstrapVerified: boolean | null = null;
  let bootstrapVersion: string | null = null;
  let dockerVersion: string | null = null;
  let nginxVersion: string | null = null;
  let imdsBlockedVerified: boolean | null = null;
  let bootstrapError: string | null = null;

  if (outputs.instanceId) {
    const ssmDeadline = Date.now() + config.verifyWaitTimeoutMs;
    while (Date.now() < ssmDeadline) {
      const ssmRes = await runner.exec(
        config.awsBin,
        [
          'ssm',
          'describe-instance-information',
          '--filters',
          `Key=InstanceIds,Values=${outputs.instanceId}`,
          '--output',
          'json',
        ],
        execOpts,
      );
      if (ssmRes.exitCode === 0) {
        const ssm = JSON.parse(ssmRes.stdout) as {
          InstanceInformationList?: Array<{
            PingStatus?: string;
            LastPingDateTime?: string;
            AgentVersion?: string;
          }>;
        };
        const info = ssm.InstanceInformationList?.[0];
        ssmPingStatus = info?.PingStatus ?? 'NotRegisteredYet';
        ssmLastPingDateTime = info?.LastPingDateTime ?? null;
        ssmAgentVersion = info?.AgentVersion ?? null;
        if (ssmPingStatus === 'Online') {
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 3000));
    }

    if (ssmPingStatus === 'Online' && outputs.ssmDocumentName) {
      const cmdRes = await runner.exec(
        config.awsBin,
        [
          'ssm',
          'send-command',
          '--document-name',
          outputs.ssmDocumentName,
          '--instance-ids',
          outputs.instanceId,
          '--parameters',
          'Action=bootstrap_check',
          '--timeout-seconds',
          '120',
          '--output',
          'json',
        ],
        execOpts,
      );
      if (cmdRes.exitCode === 0) {
        const cmdJson = JSON.parse(cmdRes.stdout) as { Command?: { CommandId?: string } };
        const commandId = cmdJson.Command?.CommandId;
        if (commandId) {
          const checkDeadline = Date.now() + 60_000;
          while (Date.now() < checkDeadline) {
            const inv = await runner.exec(
              config.awsBin,
              [
                'ssm',
                'get-command-invocation',
                '--command-id',
                commandId,
                '--instance-id',
                outputs.instanceId,
                '--output',
                'json',
              ],
              execOpts,
            );
            if (inv.exitCode === 0) {
              const invJson = JSON.parse(inv.stdout) as {
                Status?: string;
                StandardOutputContent?: string;
                StandardErrorContent?: string;
              };
              const st = invJson.Status ?? 'Pending';
              if (st === 'Success') {
                try {
                  const parsedOut = JSON.parse((invJson.StandardOutputContent || '').trim()) as {
                    ok?: boolean;
                    bootstrapVerified?: boolean;
                    helperVersion?: string;
                    dockerVersion?: string;
                    nginxVersion?: string;
                    ssmAgentVersion?: string;
                    imdsBlocked?: boolean;
                  };
                  bootstrapVerified = Boolean(parsedOut.ok && parsedOut.bootstrapVerified);
                  bootstrapVersion = parsedOut.helperVersion ?? null;
                  dockerVersion = parsedOut.dockerVersion ?? null;
                  nginxVersion = parsedOut.nginxVersion ?? null;
                  ssmAgentVersion = parsedOut.ssmAgentVersion ?? ssmAgentVersion;
                  imdsBlockedVerified = Boolean(parsedOut.imdsBlocked);
                } catch {
                  bootstrapVerified = false;
                  bootstrapError = 'Malformed bootstrap_check JSON output from host.';
                }
                break;
              }
              if (st === 'Failed' || st === 'Cancelled' || st === 'TimedOut' || st === 'Cancelling') {
                bootstrapVerified = false;
                bootstrapError = redactAwsOutput(
                  invJson.StandardErrorContent || invJson.StandardOutputContent || `SSM bootstrap_check ${st}`,
                  params.secrets,
                ).slice(0, 300);
                break;
              }
            }
            await new Promise((r) => setTimeout(r, 2500));
          }
        }
      } else {
        bootstrapVerified = false;
        bootstrapError = redactAwsOutput(cmdRes.stderr || cmdRes.stdout, params.secrets).slice(0, 300);
      }

      if (bootstrapVerified === false) {
        throw new Error(
          `EC2 host bootstrap verification failed (${bootstrapError || 'incomplete host dependencies'}).`,
        );
      }
    } else {
      bootstrapVerified = false;
      bootstrapError = `SSM agent status is "${ssmPingStatus ?? 'Unknown'}" (not Online yet); host bootstrap could not be verified.`;
    }
  }

  if (outputs.ecrRepositoryName) {
    const ecrRes = await runner.exec(
      config.awsBin,
      ['ecr', 'describe-repositories', '--repository-names', outputs.ecrRepositoryName, '--output', 'json'],
      execOpts,
    );
    if (ecrRes.exitCode !== 0) {
      throw new Error(
        `ECR repository ${outputs.ecrRepositoryName} verification failed: ${redactAwsOutput(ecrRes.stderr, params.secrets)}`,
      );
    }
  }

  return {
    accountId: params.accountId,
    region,
    vpcId: outputs.vpcId,
    subnetId: outputs.subnetId,
    availabilityZone: outputs.availabilityZone,
    internetGatewayId: outputs.internetGatewayId,
    routeTableId: outputs.routeTableId,
    securityGroupId: outputs.securityGroupId,
    securityGroupIngressCount: sgIngressCount,
    instanceId: outputs.instanceId,
    instanceType: outputs.instanceType,
    instanceState,
    instanceSystemStatus,
    instanceStatusCheck,
    amiId: outputs.amiId,
    privateIp: outputs.privateIp,
    publicIp: outputs.publicIp,
    rootVolumeId: outputs.rootVolumeId,
    rootVolumeEncrypted,
    instanceProfileName: outputs.instanceProfileName,
    instanceProfileArn: outputs.instanceProfileArn,
    ssmPingStatus,
    ssmLastPingDateTime,
    ecrRepositoryName: outputs.ecrRepositoryName,
    ecrRepositoryArn: outputs.ecrRepositoryArn,
    ecrRepositoryUrl: outputs.ecrRepositoryUrl,
    appIngressCidr: outputs.appIngressCidr,
    ssmDocumentName: outputs.ssmDocumentName,
    bootstrapVerified,
    bootstrapVersion,
    ssmAgentVersion,
    dockerVersion,
    nginxVersion,
    imdsBlockedVerified,
    bootstrapError,
    consoleLinks: buildConsoleLinks(region, {
      vpcId: outputs.vpcId,
      instanceId: outputs.instanceId,
      instanceProfileName: outputs.instanceProfileName,
      stateBucket: params.stateBucket,
      ecrRepositoryName: outputs.ecrRepositoryName,
    }),
  };
}

export async function verifyPostDestroyResiduals(params: {
  runner: CommandRunner;
  config: InfraWorkerConfig;
  scopedAwsEnv: Record<string, string>;
  priorObserved: InfraObservedResourcesDto | null;
  stateBucket: string;
  backendKey: string;
}): Promise<InfraResidualItemDto[]> {
  const { runner, config, scopedAwsEnv, priorObserved } = params;
  const execOpts = { env: scopedAwsEnv, timeoutMs: 15_000 };
  const items: InfraResidualItemDto[] = [];

  if (priorObserved?.instanceId) {
    const ec2 = await runner.exec(
      config.awsBin,
      ['ec2', 'describe-instances', '--instance-ids', priorObserved.instanceId, '--output', 'json'],
      execOpts,
    );
    let status: InfraResidualItemDto['status'] = 'UNKNOWN';
    if (ec2.exitCode === 0) {
      const parsed = JSON.parse(ec2.stdout) as {
        Reservations?: Array<{ Instances?: Array<{ State?: { Name?: string } }> }>;
      };
      const st = parsed.Reservations?.[0]?.Instances?.[0]?.State?.Name;
      status = st === 'terminated' ? 'REMOVED' : st ? 'RETAINED' : 'REMOVED';
    } else if (/InvalidInstanceID\.NotFound/i.test(ec2.stderr)) {
      status = 'REMOVED';
    }
    items.push({
      category: 'EC2 Instance & Public IPv4',
      resourceIdOrName: priorObserved.instanceId,
      status,
      billingImpact: status === 'REMOVED' ? 'Compute and public IPv4 billing stopped.' : 'Verify instance termination in EC2 Console.',
      notes: 'Checked via ec2:DescribeInstances after destroy.',
    });
  } else {
    items.push({
      category: 'EC2 Instance & Public IPv4',
      resourceIdOrName: 'None observed',
      status: 'NOT_APPLICABLE',
      billingImpact: 'None',
      notes: 'No EC2 instance ID recorded before destroy.',
    });
  }

  if (priorObserved?.rootVolumeId) {
    const vol = await runner.exec(
      config.awsBin,
      ['ec2', 'describe-volumes', '--volume-ids', priorObserved.rootVolumeId, '--output', 'json'],
      execOpts,
    );
    const removed = /InvalidVolume\.NotFound/i.test(vol.stderr) || (vol.exitCode === 0 && JSON.parse(vol.stdout).Volumes?.length === 0);
    items.push({
      category: 'Root EBS Volume (gp3)',
      resourceIdOrName: priorObserved.rootVolumeId,
      status: removed ? 'REMOVED' : vol.exitCode === 0 ? 'RETAINED' : 'UNKNOWN',
      billingImpact: removed ? 'No ongoing EBS storage charges.' : 'Retained EBS volumes still bill $0.0912/GB-mo.',
      notes: 'If root_volume_delete_on_termination was false, delete volume manually in EC2 Console.',
    });
  } else {
    items.push({
      category: 'Root EBS Volume & Snapshots',
      resourceIdOrName: 'Managed gp3 root volume',
      status: 'NOT_APPLICABLE',
      billingImpact: 'None',
      notes: 'Check EC2 Snapshots separately if manual snapshots were taken.',
    });
  }

  if (priorObserved?.ecrRepositoryName) {
    const ecr = await runner.exec(
      config.awsBin,
      ['ecr', 'describe-repositories', '--repository-names', priorObserved.ecrRepositoryName, '--output', 'json'],
      execOpts,
    );
    const removed = /RepositoryNotFoundException/i.test(ecr.stderr);
    items.push({
      category: 'Private ECR Repository & Images',
      resourceIdOrName: priorObserved.ecrRepositoryName,
      status: removed ? 'REMOVED' : ecr.exitCode === 0 ? 'RETAINED' : 'UNKNOWN',
      billingImpact: removed ? 'No ongoing ECR storage charges.' : 'Retained non-empty ECR images bill $0.10/GB-mo.',
      notes: 'force_delete=false protects pushed images until emptied explicitly.',
    });
  } else {
    items.push({
      category: 'Private ECR Repository',
      resourceIdOrName: 'Disabled',
      status: 'NOT_APPLICABLE',
      billingImpact: 'None',
      notes: 'ECR was not provisioned for this environment.',
    });
  }

  items.push({
    category: 'S3 State Backend & State File',
    resourceIdOrName: `${params.stateBucket}/${params.backendKey}`,
    status: 'RETAINED',
    billingImpact: 'Minimal state storage (~$0.01–$0.03/mo) remains in shared state bucket.',
    notes: 'Destroy never removes the shared remote state bucket or version history.',
  });

  items.push({
    category: 'NAT Gateways / Load Balancers / Elastic IPs',
    resourceIdOrName: 'Excluded by environment architecture',
    status: 'NOT_APPLICABLE',
    billingImpact: 'Zero',
    notes: 'Never provisioned by environments/aws-demo.',
  });

  return items;
}
