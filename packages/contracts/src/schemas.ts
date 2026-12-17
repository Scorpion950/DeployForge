import { z } from 'zod';
import {
  DEPLOY_TARGET_VALUES,
  ENV_VAR_KEY_REGEX,
  INFRA_OPERATION_TYPE_VALUES,
  RUNTIME_OPERATION_TYPE_VALUES,
  isPublicUnicastIpv4Cidr,
  isSafeCommandString,
  isSafeHealthCheckPath,
  isSafeRepoRelativePath,
  normalizeRepoRelativePath,
} from './constants.js';
import { AWS_DEMO_ALLOWED_INSTANCE_TYPES } from './infra-pricing.js';

export const DisplayNameSchema = z
  .string({ required_error: 'Display name is required.' })
  .trim()
  .min(2, 'Display name must be at least 2 characters.')
  .max(80, 'Display name must be 80 characters or fewer.');

export const EmailSchema = z
  .string({ required_error: 'Email address is required.' })
  .trim()
  .toLowerCase()
  .email('Enter a valid email address.')
  .max(254, 'Email address must be 254 characters or fewer.');

export const PasswordSchema = z
  .string({ required_error: 'Password is required.' })
  .min(8, 'Password must be at least 8 characters.')
  .max(128, 'Password must be 128 characters or fewer.');

export const SignupSchema = z
  .object({
    displayName: DisplayNameSchema,
    email: EmailSchema,
    password: PasswordSchema,
  })
  .strict();

export const LoginSchema = z
  .object({
    email: EmailSchema,
    password: z
      .string({ required_error: 'Password is required.' })
      .min(1, 'Password is required.')
      .max(128, 'Password must be 128 characters or fewer.'),
  })
  .strict();

export const UpdateAccountSchema = z
  .object({
    displayName: DisplayNameSchema,
  })
  .strict();

export const ProjectNameSchema = z
  .string({ required_error: 'Project name is required.' })
  .trim()
  .min(2, 'Project name must be at least 2 characters.')
  .max(80, 'Project name must be 80 characters or fewer.');

export const ProjectDescriptionSchema = z
  .string()
  .trim()
  .max(1000, 'Description must be 1000 characters or fewer.');

export const CreateProjectSchema = z
  .object({
    name: ProjectNameSchema,
    description: ProjectDescriptionSchema.optional().default(''),
  })
  .strict();

export const UpdateProjectSchema = z
  .object({
    name: ProjectNameSchema.optional(),
    description: ProjectDescriptionSchema.optional(),
  })
  .strict()
  .refine(
    (value) => value.name !== undefined || value.description !== undefined,
    { message: 'Provide at least one field to update.' },
  );

export const DeployTargetSchema = z.enum(DEPLOY_TARGET_VALUES);

export const SelectRepositorySchema = z
  .object({
    installationId: z.string().trim().regex(/^\d+$/, 'Installation ID must be numeric.'),
    githubRepoId: z.string().trim().regex(/^\d+$/, 'Repository ID must be numeric.'),
    branch: z.string().trim().min(1, 'Branch name is required.').max(255).optional(),
  })
  .strict();

export const UpdateBranchSchema = z
  .object({
    branch: z.string().trim().min(1, 'Branch name is required.').max(255),
  })
  .strict();

const RepoRootSchema = z
  .string()
  .trim()
  .default('.')
  .refine((val) => isSafeRepoRelativePath(val, true), {
    message: 'Repository root must be "." or a safe repository-relative path.',
  })
  .transform((val) => normalizeRepoRelativePath(val));

const RequiredRelativePathSchema = z
  .string({ required_error: 'Path is required.' })
  .trim()
  .refine((val) => isSafeRepoRelativePath(val, false), {
    message: 'Enter a valid repository-relative path without leading "/" or "..".',
  })
  .transform((val) => normalizeRepoRelativePath(val));

const CommandSchema = z
  .string({ required_error: 'Command is required.' })
  .trim()
  .refine((val) => isSafeCommandString(val), {
    message: 'Enter a single-line command (500 characters or fewer).',
  });

const OptionalCommandSchema = z
  .union([z.string().trim(), z.null()])
  .optional()
  .transform((val) => (val === undefined || val === null || val === '' ? null : val))
  .refine((val) => val === null || isSafeCommandString(val), {
    message: 'Command must be a single line (500 characters or fewer).',
  });

const PortSchema = z
  .number({
    required_error: 'Container port is required.',
    invalid_type_error: 'Container port must be a whole number.',
  })
  .int('Container port must be a whole number.')
  .min(1, 'Container port must be between 1 and 65535.')
  .max(65535, 'Container port must be between 1 and 65535.');

const HealthCheckPathSchema = z
  .string({ required_error: 'Health-check path is required.' })
  .trim()
  .refine((val) => isSafeHealthCheckPath(val), {
    message: 'Health-check path must start with "/" and contain no spaces.',
  });

const OptionalHealthCheckPathSchema = z
  .union([z.string().trim(), z.null()])
  .optional()
  .transform((val) => (val === undefined || val === null || val === '' ? null : val))
  .refine((val) => val === null || isSafeHealthCheckPath(val), {
    message: 'Health-check path must start with "/" and contain no spaces.',
  });

export const SaveAppConfigSchema = z.discriminatedUnion('framework', [
  z
    .object({
      target: DeployTargetSchema,
      framework: z.literal('REACT_VITE'),
      repoRoot: RepoRootSchema,
      buildCommand: CommandSchema,
      outputDirectory: RequiredRelativePathSchema,
    })
    .strict(),
  z
    .object({
      target: DeployTargetSchema,
      framework: z.literal('NODE_SERVICE'),
      repoRoot: RepoRootSchema,
      buildCommand: OptionalCommandSchema,
      startCommand: CommandSchema,
      containerPort: PortSchema,
      healthCheckPath: HealthCheckPathSchema,
    })
    .strict(),
  z
    .object({
      target: DeployTargetSchema,
      framework: z.literal('DOCKERFILE'),
      repoRoot: RepoRootSchema,
      dockerfilePath: RequiredRelativePathSchema,
      containerPort: PortSchema,
      healthCheckPath: OptionalHealthCheckPathSchema,
    })
    .strict(),
]);

export const UpsertVariableSchema = z
  .object({
    target: DeployTargetSchema,
    key: z
      .string({ required_error: 'Variable key is required.' })
      .trim()
      .regex(
        ENV_VAR_KEY_REGEX,
        'Key must start with A-Z or _ and contain only A-Z, 0-9, and _ (max 64 chars).',
      ),
    isSecret: z.boolean(),
    value: z
      .string({ required_error: 'Variable value is required.' })
      .max(4096, 'Variable value must be 4096 characters or fewer.'),
  })
  .strict()
  .refine((val) => !val.isSecret || val.value.length > 0, {
    message: 'Secret variable value cannot be empty.',
    path: ['value'],
  });

export const IdempotencyKeySchema = z
  .string({ required_error: 'Idempotency key is required.' })
  .trim()
  .min(8, 'Idempotency key must be at least 8 characters.')
  .max(128, 'Idempotency key must be 128 characters or fewer.')
  .regex(/^[a-zA-Z0-9._:-]+$/, 'Idempotency key contains invalid characters.');

export const PrepareDeploymentSchema = z
  .object({
    target: DeployTargetSchema,
    idempotencyKey: IdempotencyKeySchema,
  })
  .strict();

export const QueueDeploymentSchema = z
  .object({
    preparedDeploymentId: z
      .string({ required_error: 'Prepared deployment ID is required.' })
      .uuid('Prepared deployment ID must be a valid UUID.'),
    idempotencyKey: IdempotencyKeySchema,
    autoStartBuild: z.boolean().optional().default(true),
    deployAfterBuild: z.boolean().optional().default(false),
  })
  .strict();

export const DeployPreparedSchema = z
  .object({
    preparedDeploymentId: z
      .string({ required_error: 'Prepared deployment ID is required.' })
      .uuid('Prepared deployment ID must be a valid UUID.'),
    idempotencyKey: IdempotencyKeySchema,
  })
  .strict();

export const DeployArtifactSchema = z
  .object({
    target: DeployTargetSchema.optional(),
    artifactId: z.string().uuid('Artifact ID must be a valid UUID.').optional(),
    deploymentRunId: z.string().uuid('Deployment run ID must be a valid UUID.').optional(),
    imageDigest: z
      .string()
      .trim()
      .regex(/^sha256:[0-9a-f]{64}$/, 'Image digest must be a valid SHA-256 digest.')
      .optional(),
    idempotencyKey: IdempotencyKeySchema,
  })
  .strict()
  .refine(
    (v) => Boolean(v.artifactId || v.deploymentRunId),
    { message: 'Provide either artifactId or deploymentRunId to deploy an existing image.' },
  );

export const RuntimeLifecycleActionSchema = z
  .object({
    target: DeployTargetSchema.optional(),
    idempotencyKey: IdempotencyKeySchema,
  })
  .strict();

export const RuntimeOperationJobPayloadSchema = z
  .object({
    kind: z.literal('RUNTIME_OPERATION'),
    runtimeOperationId: z.string().uuid(),
    runtimeId: z.string().uuid(),
    projectId: z.string().uuid(),
    type: z.enum(RUNTIME_OPERATION_TYPE_VALUES),
    expectedGeneration: z.number().int().nonnegative().optional(),
  })
  .strict();

export const AwsRuntimeOperationJobPayloadSchema = z
  .object({
    kind: z.literal('AWS_RUNTIME_OPERATION'),
    runtimeOperationId: z.string().uuid(),
    runtimeId: z.string().uuid(),
    projectId: z.string().uuid(),
    type: z.enum(RUNTIME_OPERATION_TYPE_VALUES),
    expectedGeneration: z.number().int().nonnegative().optional(),
  })
  .strict();

export const RollbackReleaseSchema = z
  .object({
    target: DeployTargetSchema.optional(),
    expectedCurrentGeneration: z.number().int().nonnegative('Expected generation must be >= 0.'),
    idempotencyKey: IdempotencyKeySchema,
    reason: z.string().trim().max(300).optional().default('Manual rollback requested by owner'),
    confirmRollback: z.literal(true, {
      errorMap: () => ({ message: 'Confirm rollback before switching traffic.' }),
    }),
  })
  .strict();

export const RetireReleaseSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, 'Provide a short reason for retiring rollback eligibility.')
      .max(300),
  })
  .strict();

export const UpdateAutomationRuleSchema = z
  .object({
    target: DeployTargetSchema,
    enabled: z.boolean(),
    branch: z
      .string({ required_error: 'Select the exact branch to deploy automatically.' })
      .trim()
      .min(1, 'Branch is required.')
      .max(120),
    expectedVersion: z.number().int().nonnegative().optional(),
    confirmPolicy: z.boolean().optional().default(false),
    awsOperatorOptIn: z.boolean().optional().default(false),
  })
  .strict();

export const ResumeAutomationRuleSchema = z
  .object({
    target: DeployTargetSchema,
    expectedVersion: z.number().int().nonnegative().optional(),
    confirmResume: z.literal(true, {
      errorMap: () => ({ message: 'Confirm resuming automatic deployments for future pushes.' }),
    }),
  })
  .strict();

export const GitHubPushIntentJobPayloadSchema = z
  .object({
    kind: z.literal('GITHUB_PUSH_INTENT'),
    webhookIntentId: z.string().uuid(),
    projectId: z.string().uuid(),
    ruleId: z.string().uuid(),
    target: DeployTargetSchema,
  })
  .strict();

export const StartBuildSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema.optional(),
  })
  .strict()
  .optional()
  .default({});

export const RetryDeploymentRunSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
  })
  .strict();

export const TrustedRepositorySchema = z
  .object({
    repoFullName: z
      .string({ required_error: 'Repository full name is required.' })
      .trim()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Enter repository as owner/name.'),
    notes: z.string().trim().max(300).optional().default(''),
  })
  .strict();

export const DeploymentJobPayloadSchema = z
  .object({
    deploymentRunId: z.string().uuid(),
    projectId: z.string().uuid(),
    preparedDeploymentId: z.string().uuid(),
    target: DeployTargetSchema,
    action: z.enum(['VALIDATE', 'BUILD']).optional(),
  })
  .strict();

export function validateConfigSnapshotForTarget(
  target: z.infer<typeof DeployTargetSchema>,
  snapshot: unknown,
) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return SaveAppConfigSchema.safeParse(null);
  }
  const raw = snapshot as Record<string, unknown>;
  const framework = raw.framework;

  // PreparedConfigSnapshotDto persists unused framework fields as null; normalize null-only
  // unused fields before validating against strict SaveAppConfigSchema.
  if (framework === 'REACT_VITE') {
    if (
      (raw.startCommand !== undefined && raw.startCommand !== null) ||
      (raw.containerPort !== undefined && raw.containerPort !== null) ||
      (raw.dockerfilePath !== undefined && raw.dockerfilePath !== null) ||
      (raw.healthCheckPath !== undefined && raw.healthCheckPath !== null)
    ) {
      return SaveAppConfigSchema.safeParse({ ...raw, target });
    }
    return SaveAppConfigSchema.safeParse({
      target,
      framework,
      repoRoot: raw.repoRoot,
      buildCommand: raw.buildCommand,
      outputDirectory: raw.outputDirectory,
    });
  }

  if (framework === 'NODE_SERVICE') {
    if (
      (raw.outputDirectory !== undefined && raw.outputDirectory !== null) ||
      (raw.dockerfilePath !== undefined && raw.dockerfilePath !== null)
    ) {
      return SaveAppConfigSchema.safeParse({ ...raw, target });
    }
    return SaveAppConfigSchema.safeParse({
      target,
      framework,
      repoRoot: raw.repoRoot,
      buildCommand: raw.buildCommand,
      startCommand: raw.startCommand,
      containerPort: raw.containerPort,
      healthCheckPath: raw.healthCheckPath,
    });
  }

  if (framework === 'DOCKERFILE') {
    if (
      (raw.buildCommand !== undefined && raw.buildCommand !== null) ||
      (raw.outputDirectory !== undefined && raw.outputDirectory !== null) ||
      (raw.startCommand !== undefined && raw.startCommand !== null)
    ) {
      return SaveAppConfigSchema.safeParse({ ...raw, target });
    }
    return SaveAppConfigSchema.safeParse({
      target,
      framework,
      repoRoot: raw.repoRoot,
      dockerfilePath: raw.dockerfilePath,
      containerPort: raw.containerPort,
      healthCheckPath: raw.healthCheckPath,
    });
  }

  return SaveAppConfigSchema.safeParse({
    ...raw,
    target,
  });
}

export type SignupInput = z.infer<typeof SignupSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
export type UpdateAccountInput = z.infer<typeof UpdateAccountSchema>;
export type CreateProjectInput = z.infer<typeof CreateProjectSchema>;
export type UpdateProjectInput = z.infer<typeof UpdateProjectSchema>;
export type SelectRepositoryInput = z.infer<typeof SelectRepositorySchema>;
export type UpdateBranchInput = z.infer<typeof UpdateBranchSchema>;
export type SaveAppConfigInput = z.infer<typeof SaveAppConfigSchema>;
export type UpsertVariableInput = z.infer<typeof UpsertVariableSchema>;
export type PrepareDeploymentInput = z.infer<typeof PrepareDeploymentSchema>;
export type QueueDeploymentInput = z.input<typeof QueueDeploymentSchema>;
export type DeployPreparedInput = z.infer<typeof DeployPreparedSchema>;
export type DeployArtifactInput = z.infer<typeof DeployArtifactSchema>;
export type RuntimeLifecycleActionInput = z.infer<typeof RuntimeLifecycleActionSchema>;
export type StartBuildInput = z.input<typeof StartBuildSchema>;
export type RetryDeploymentRunInput = z.infer<typeof RetryDeploymentRunSchema>;
export type TrustedRepositoryInput = z.input<typeof TrustedRepositorySchema>;
export const SaveInfraConfigSchema = z
  .object({
    environmentName: z.literal('aws-demo').default('aws-demo'),
    region: z.literal('ap-south-1').default('ap-south-1'),
    availabilityZone: z
      .string({ required_error: 'Availability zone is required.' })
      .trim()
      .regex(/^ap-south-1[a-z]$/, 'Select a valid Mumbai Availability Zone (e.g. ap-south-1a).'),
    instanceType: z.enum(AWS_DEMO_ALLOWED_INSTANCE_TYPES, {
      errorMap: () => ({ message: 'Choose an approved instance type (t3.micro, t3.small, or c7i-flex.large).' }),
    }),
    vpcCidr: z
      .string()
      .trim()
      .regex(
        /^(10\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[0-1])|192\.168)\.[0-9]{1,3}\.[0-9]{1,3}\/(1[6-9]|2[0-4])$/,
        'Enter an RFC1918 IPv4 CIDR between /16 and /24 (e.g. 10.20.0.0/16).',
      ),
    publicSubnetCidr: z
      .string()
      .trim()
      .regex(
        /^(10\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[0-1])|192\.168)\.[0-9]{1,3}\.[0-9]{1,3}\/(2[0-8])$/,
        'Enter a valid private IPv4 subnet CIDR between /20 and /28.',
      ),
    rootVolumeSizeGb: z
      .number({ invalid_type_error: 'Root EBS size must be a whole number.' })
      .int('Root EBS size must be a whole number.')
      .min(30, 'Amazon Linux 2023 requires at least 30 GiB.')
      .max(80, 'Demo EBS volumes are capped at 80 GiB.'),
    rootVolumeDeleteOnTermination: z.boolean().default(true),
    assignPublicIp: z.boolean().default(true),
    enableEcr: z.boolean().default(true),
    appIngressCidr: z
      .union([z.string().trim(), z.null()])
      .optional()
      .transform((val) => (val === undefined || val === null || val === '' ? null : val))
      .refine((val) => val === null || isPublicUnicastIpv4Cidr(val), {
        message: 'Application ingress CIDR must be empty (closed) or a public unicast IPv4 /32 address (e.g. 203.0.113.25/32).',
      }),
    appHttpDemoAcknowledged: z.boolean().optional().default(false),
    instanceProfileName: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9+=,.@_-]{1,64}$/, 'Instance profile name contains invalid characters.')
      .optional(),
    pinnedAmiId: z
      .string()
      .trim()
      .regex(/^ami-[0-9a-f]{8,17}$/, 'AMI ID must look like ami-0123456789abcdef0.')
      .optional()
      .nullable(),
    estimatedDemoHours: z.number().int().min(1).max(24).default(4),
    enableCloudWatchLogs: z.boolean().optional().default(false),
    cloudWatchLogRetentionDays: z
      .number()
      .int()
      .refine((v) => [1, 3, 5, 7, 14, 30].includes(v), {
        message: 'CloudWatch log retention must be 1, 3, 5, 7, 14, or 30 days.',
      })
      .optional()
      .default(7),
    preflightAcknowledgements: z
      .object({
        confirmedAccountAndBilling: z.boolean(),
        confirmedServiceQuotas: z.boolean(),
        acknowledgedCostAndUnknowns: z.boolean(),
        operatorNotes: z.string().trim().max(500).optional().default(''),
      })
      .strict(),
  })
  .strict()
  .refine((v) => !v.appIngressCidr || v.appHttpDemoAcknowledged, {
    message: 'Acknowledge plain HTTP non-sensitive demo transport before opening an IPv4 /32 ingress rule.',
    path: ['appHttpDemoAcknowledged'],
  });

export const LinkPendingAwsDeploySchema = z
  .object({
    preparedDeploymentId: z.string().uuid('Prepared deployment ID must be a valid UUID.'),
    idempotencyKey: IdempotencyKeySchema,
  })
  .strict();

export const DeleteEcrImagesSchema = z
  .object({
    imageDigests: z
      .array(z.string().trim().regex(/^sha256:[0-9a-f]{64}$/, 'Invalid SHA-256 image digest.'))
      .min(1, 'Select at least one non-active image digest to delete.')
      .max(25, 'Delete at most 25 digests per reviewed action.'),
    confirmRepositoryName: z.string().trim().min(1, 'Type the ECR repository name to confirm deletion.'),
  })
  .strict();

export const EstimateInfraCostSchema = z
  .object({
    instanceType: z.enum(AWS_DEMO_ALLOWED_INSTANCE_TYPES),
    rootVolumeSizeGb: z.number().int().min(30).max(80),
    assignPublicIp: z.boolean(),
    enableEcr: z.boolean(),
    estimatedDemoHours: z.number().int().min(1).max(24).optional().default(4),
  })
  .strict();

export const QueueInfraOperationSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
  })
  .strict();

export const ApproveInfraPlanSchema = z
  .object({
    note: z.string().trim().max(500).optional().default(''),
    confirmCostAcknowledgement: z.literal(true, {
      errorMap: () => ({ message: 'Confirm the cost scenarios and unknown charges before approving.' }),
    }),
  })
  .strict();

export const RejectInfraPlanSchema = z
  .object({
    reason: z
      .string({ required_error: 'Enter a rejection reason.' })
      .trim()
      .min(3, 'Rejection reason must be at least 3 characters.')
      .max(500),
  })
  .strict();

export const ExecuteInfraPlanSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    typedEnvironmentConfirm: z
      .string()
      .trim()
      .max(64)
      .optional(),
  })
  .strict();

export const InfraOperationJobPayloadSchema = z
  .object({
    kind: z.literal('INFRA_OPERATION'),
    infraOperationId: z.string().uuid(),
    environmentId: z.string().uuid(),
    projectId: z.string().uuid(),
    type: z.enum(INFRA_OPERATION_TYPE_VALUES),
    fencingToken: z.string().min(8),
  })
  .strict();

export type SaveInfraConfigInput = z.infer<typeof SaveInfraConfigSchema>;
export type EstimateInfraCostInput = z.infer<typeof EstimateInfraCostSchema>;
export type QueueInfraOperationInput = z.infer<typeof QueueInfraOperationSchema>;
export type ApproveInfraPlanInput = z.infer<typeof ApproveInfraPlanSchema>;
export type RejectInfraPlanInput = z.infer<typeof RejectInfraPlanSchema>;
export type ExecuteInfraPlanInput = z.infer<typeof ExecuteInfraPlanSchema>;
export type InfraOperationJobPayload = z.infer<typeof InfraOperationJobPayloadSchema>;
export type AwsRuntimeOperationJobPayload = z.infer<typeof AwsRuntimeOperationJobPayloadSchema>;
export type GitHubPushIntentJobPayload = z.infer<typeof GitHubPushIntentJobPayloadSchema>;
export type RollbackReleaseInput = z.infer<typeof RollbackReleaseSchema>;
export type RetireReleaseInput = z.infer<typeof RetireReleaseSchema>;
export type UpdateAutomationRuleInput = z.infer<typeof UpdateAutomationRuleSchema>;
export type ResumeAutomationRuleInput = z.infer<typeof ResumeAutomationRuleSchema>;
export type LinkPendingAwsDeployInput = z.infer<typeof LinkPendingAwsDeploySchema>;
export type DeleteEcrImagesInput = z.infer<typeof DeleteEcrImagesSchema>;

export const UpdateMonitoringPreferencesSchema = z
  .object({
    cloudwatchMetricsEnabled: z.boolean().optional(),
    cloudwatchLogsEnabled: z.boolean().optional(),
  })
  .strict();

export type UpdateMonitoringPreferencesInput = z.infer<typeof UpdateMonitoringPreferencesSchema>;

export const MonitoringQuerySchema = z
  .object({
    target: z.enum(['LOCAL', 'AWS']).optional(),
    range: z.enum(['1h', '24h']).optional().default('1h'),
  })
  .strict();

export type DeploymentJobPayload = z.infer<typeof DeploymentJobPayloadSchema>;
export type RuntimeOperationJobPayload = z.infer<typeof RuntimeOperationJobPayloadSchema>;
export type BullMQOrchestrationJobPayload =
  | DeploymentJobPayload
  | RuntimeOperationJobPayload
  | AwsRuntimeOperationJobPayload
  | InfraOperationJobPayload
  | GitHubPushIntentJobPayload;
