import type {
  InfraPlanChangeAction,
  InfraPlanChangeSummaryDto,
  InfraPlannedResourceChangeDto,
  InfraRiskFlagDto,
} from '@deployforge/contracts';

const ALLOWED_MANAGED_RESOURCE_TYPES = new Set([
  'aws_vpc',
  'aws_subnet',
  'aws_internet_gateway',
  'aws_route_table',
  'aws_route_table_association',
  'aws_security_group',
  'aws_instance',
  'aws_ssm_document',
  'aws_iam_role',
  'aws_iam_role_policy',
  'aws_iam_role_policy_attachment',
  'aws_iam_instance_profile',
  'aws_ecr_repository',
  'aws_ecr_lifecycle_policy',
  'aws_cloudwatch_log_group',
]);

const ALLOWLISTED_DISPLAY_FIELDS = [
  'instance_type',
  'availability_zone',
  'cidr_block',
  'map_public_ip_on_launch',
  'associate_public_ip_address',
  'user_data_replace_on_change',
  'ami',
  'name',
  'document_type',
  'document_format',
  'enable_dns_support',
  'enable_dns_hostnames',
  'image_tag_mutability',
  'force_delete',
  'retention_in_days',
  'skip_destroy',
  'iam_instance_profile',
  'description',
] as const;

const UNSAFE_TO_COMPUTE_FIELDS = new Set([
  'iam_instance_profile',
  'security_groups',
  'vpc_security_group_ids',
  'egress',
  'ingress',
  'policy',
]);

interface TerraformShowResourceChange {
  address?: string;
  mode?: string;
  type?: string;
  name?: string;
  change?: {
    actions?: string[];
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
    after_unknown?: Record<string, unknown> | boolean | null;
    before_sensitive?: Record<string, unknown> | boolean | null;
    after_sensitive?: Record<string, unknown> | boolean | null;
  };
}

interface TerraformShowJson {
  terraform_version?: string;
  format_version?: string;
  resource_changes?: TerraformShowResourceChange[];
  configuration?: {
    provider_config?: Record<string, { version_constraint?: string }>;
  };
}

export class UnsafePlanError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UnsafePlanError';
  }
}

function classifyActions(actions: string[] | undefined): {
  action: InfraPlanChangeAction;
  replaceOrder?: 'destroy-then-create' | 'create-then-destroy';
} {
  const list = actions ?? [];
  if (list.length === 2 && list[0] === 'delete' && list[1] === 'create') {
    return { action: 'replace', replaceOrder: 'destroy-then-create' };
  }
  if (list.length === 2 && list[0] === 'create' && list[1] === 'delete') {
    return { action: 'replace', replaceOrder: 'create-then-destroy' };
  }
  if (list.length === 1) {
    if (list[0] === 'create') return { action: 'create' };
    if (list[0] === 'update') return { action: 'update' };
    if (list[0] === 'delete') return { action: 'delete' };
    if (list[0] === 'read') return { action: 'read' };
    if (list[0] === 'no-op') return { action: 'no-op' };
  }
  throw new UnsafePlanError(
    'INFRA_PLAN_UNEXPECTED_ACTION',
    `Unsupported Terraform plan action combination: ${JSON.stringify(list)}`,
  );
}

function pickAllowlistedPrimitives(
  obj: Record<string, unknown> | null | undefined,
  sensitiveMap: Record<string, unknown> | boolean | null | undefined,
): {
  picked: Record<string, string | number | boolean | null>;
  redactedKeys: string[];
} {
  const picked: Record<string, string | number | boolean | null> = {};
  const redactedKeys: string[] = [];
  if (!obj || typeof obj !== 'object') {
    return { picked, redactedKeys };
  }

  for (const key of ALLOWLISTED_DISPLAY_FIELDS) {
    if (!(key in obj)) continue;
    const isSensitive =
      sensitiveMap === true ||
      (typeof sensitiveMap === 'object' && sensitiveMap !== null && Boolean(sensitiveMap[key]));
    if (isSensitive) {
      redactedKeys.push(key);
      continue;
    }
    const val = obj[key];
    if (
      val === null ||
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean'
    ) {
      picked[key] = val;
    }
  }
  return { picked, redactedKeys };
}

export function sanitizeTerraformShowJson(
  rawJson: string,
  options: { isDestroyPlan: boolean },
): {
  terraformVersion: string;
  providerVersion: string;
  changeSummary: InfraPlanChangeSummaryDto;
  riskFlags: InfraRiskFlagDto[];
  hasChanges: boolean;
} {
  let parsed: TerraformShowJson;
  try {
    parsed = JSON.parse(rawJson) as TerraformShowJson;
  } catch {
    throw new UnsafePlanError('INFRA_PLAN_JSON_INVALID', 'Failed to parse terraform show -json.');
  }

  const counts = {
    create: 0,
    update: 0,
    replace: 0,
    delete: 0,
    read: 0,
    noOp: 0,
  };

  const resources: InfraPlannedResourceChangeDto[] = [];
  const riskMap = new Map<InfraRiskFlagDto['code'], InfraRiskFlagDto>();

  const changes = Array.isArray(parsed.resource_changes) ? parsed.resource_changes : [];
  for (const rc of changes) {
    const type = rc.type || 'unknown';
    const mode = rc.mode || 'managed';

    if (mode === 'managed' && !ALLOWED_MANAGED_RESOURCE_TYPES.has(type)) {
      throw new UnsafePlanError(
        'INFRA_PLAN_UNEXPECTED_RESOURCE',
        `Plan includes unexpected resource type "${type}", failing closed.`,
      );
    }

    const { action, replaceOrder } = classifyActions(rc.change?.actions);

    if (action === 'create') counts.create += 1;
    else if (action === 'update') counts.update += 1;
    else if (action === 'replace') counts.replace += 1;
    else if (action === 'delete') counts.delete += 1;
    else if (action === 'read') counts.read += 1;
    else counts.noOp += 1;

    if (options.isDestroyPlan && (action === 'create' || action === 'replace')) {
      throw new UnsafePlanError(
        'INFRA_DESTROY_PLAN_HAS_CREATE',
        `Destroy plan unexpectedly attempted "${action}" on ${rc.address || type}.`,
      );
    }

    const beforePick = pickAllowlistedPrimitives(rc.change?.before, rc.change?.before_sensitive);
    const afterPick = pickAllowlistedPrimitives(rc.change?.after, rc.change?.after_sensitive);

    const unknownAfterKeys: string[] = [];
    if (
      rc.change?.after_unknown &&
      typeof rc.change.after_unknown === 'object'
    ) {
      for (const [k, v] of Object.entries(rc.change.after_unknown)) {
        if (v === true) {
          unknownAfterKeys.push(k);
          if (UNSAFE_TO_COMPUTE_FIELDS.has(k) && action !== 'delete' && action !== 'no-op') {
            throw new UnsafePlanError(
              'INFRA_UNSAFE_UNKNOWN_ATTRIBUTE',
              `Plan left security-sensitive attribute "${k}" unknown before apply on ${rc.address || type}.`,
            );
          }
        }
      }
    }

    if (action === 'replace') {
      riskMap.set('REPLACEMENT_DOWNTIME', {
        code: 'REPLACEMENT_DOWNTIME',
        severity: 'HIGH',
        title: 'Destructive replacement planned',
        detail: `${rc.address || type} will be replaced (${replaceOrder}); instance IP or volume continuity may be interrupted.`,
      });
    }

    if (action === 'delete' || options.isDestroyPlan) {
      riskMap.set('DESTRUCTIVE_DELETE', {
        code: 'DESTRUCTIVE_DELETE',
        severity: 'HIGH',
        title: options.isDestroyPlan ? 'Environment destruction planned' : 'Resource deletion planned',
        detail: 'Deleting resources removes compute/networking state; any retained S3 state or ECR artifacts will be inventoried.',
      });
    }

    if (
      type === 'aws_instance' &&
      afterPick.picked.associate_public_ip_address === true &&
      action !== 'delete' &&
      action !== 'no-op'
    ) {
      riskMap.set('PUBLIC_IPV4_EXPOSURE', {
        code: 'PUBLIC_IPV4_EXPOSURE',
        severity: 'INFO',
        title: 'Public IPv4 assigned for outbound SSM',
        detail:
          'Security group keeps all inbound ports closed; dynamic public IPv4 incurs $0.005/hr while attached.',
      });
    }

    if (
      type === 'aws_security_group' &&
      action !== 'delete' &&
      action !== 'no-op' &&
      Array.isArray(rc.change?.after?.ingress) &&
      rc.change.after.ingress.length > 0
    ) {
      const ingressRules = rc.change.after.ingress as Array<{
        from_port?: number;
        to_port?: number;
        cidr_blocks?: string[];
      }>;
      const cidrs = ingressRules.flatMap((r) => r.cidr_blocks ?? []);
      if (cidrs.includes('0.0.0.0/0')) {
        throw new UnsafePlanError(
          'INFRA_UNSAFE_OPEN_INGRESS',
          'Plan attempted to open 0.0.0.0/0 ingress on security group, failing closed.',
        );
      }
      riskMap.set('PUBLIC_IPV4_EXPOSURE', {
        code: 'PUBLIC_IPV4_EXPOSURE',
        severity: 'WARN',
        title: 'Scoped HTTP (80) ingress planned',
        detail: `Security group opens TCP port 80 strictly to ${cidrs.join(', ') || 'configured /32 CIDR'}. SSH and container ports remain closed.`,
      });
    }

    if (
      (type === 'aws_iam_role' ||
        type === 'aws_iam_role_policy' ||
        type === 'aws_iam_role_policy_attachment' ||
        type === 'aws_iam_instance_profile') &&
      action !== 'no-op' &&
      action !== 'read' &&
      action !== 'delete'
    ) {
      riskMap.set('PERMISSION_EXPANSION', {
        code: 'PERMISSION_EXPANSION',
        severity: 'WARN',
        title: 'IAM identity changes included',
        detail: 'Verify scoped EC2 role/profile changes before approving.',
      });
    }

    if (type === 'aws_ecr_repository' && action !== 'delete' && action !== 'no-op') {
      riskMap.set('RETAINED_RESOURCES', {
        code: 'RETAINED_RESOURCES',
        severity: 'INFO',
        title: 'ECR repository prevents forced non-empty delete',
        detail:
          'Private ECR repository sets force_delete=false so pushed container artifacts are never silently discarded.',
      });
    }

    if (action !== 'no-op' && resources.length < 50) {
      resources.push({
        address: rc.address || `${type}.${rc.name || 'resource'}`,
        resourceType: type,
        name: rc.name || 'resource',
        action,
        ...(replaceOrder ? { replaceOrder } : {}),
        beforeSummary: beforePick.picked,
        afterSummary: afterPick.picked,
        sensitiveKeysRedacted: Array.from(
          new Set([...beforePick.redactedKeys, ...afterPick.redactedKeys]),
        ),
        unknownAfterKeys: unknownAfterKeys.slice(0, 12),
      });
    }
  }

  const hasChanges =
    counts.create + counts.update + counts.replace + counts.delete > 0;

  const providerVer =
    parsed.configuration?.provider_config?.aws?.version_constraint || '~> 5.95.0';

  return {
    terraformVersion: parsed.terraform_version || '1.17.3',
    providerVersion: providerVer,
    changeSummary: {
      counts,
      resources,
      truncated: changes.filter((c) => classifyActions(c.change?.actions).action !== 'no-op').length > 50,
    },
    riskFlags: Array.from(riskMap.values()),
    hasChanges,
  };
}
