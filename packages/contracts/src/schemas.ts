import { z } from 'zod';
import {
  DEPLOY_TARGET_VALUES,
  ENV_VAR_KEY_REGEX,
  isSafeCommandString,
  isSafeHealthCheckPath,
  isSafeRepoRelativePath,
  normalizeRepoRelativePath,
} from './constants.js';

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
  })
  .strict();

export const RetryDeploymentRunSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
  })
  .strict();

export const DeploymentJobPayloadSchema = z
  .object({
    deploymentRunId: z.string().uuid(),
    projectId: z.string().uuid(),
    preparedDeploymentId: z.string().uuid(),
    target: DeployTargetSchema,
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
export type QueueDeploymentInput = z.infer<typeof QueueDeploymentSchema>;
export type RetryDeploymentRunInput = z.infer<typeof RetryDeploymentRunSchema>;
export type DeploymentJobPayload = z.infer<typeof DeploymentJobPayloadSchema>;
