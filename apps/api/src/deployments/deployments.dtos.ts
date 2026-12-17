import {
  DEPLOYMENT_RUN_STATUS_VALUES,
} from '@deployforge/contracts';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class SaveAppConfigBodyDto {
  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'], example: 'LOCAL' })
  target!: 'LOCAL' | 'AWS';

  @ApiProperty({
    type: String,
    enum: ['REACT_VITE', 'NODE_SERVICE', 'DOCKERFILE'],
    example: 'NODE_SERVICE',
  })
  framework!: 'REACT_VITE' | 'NODE_SERVICE' | 'DOCKERFILE';

  @ApiProperty({ type: String, example: 'app' })
  repoRoot!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'npm run build' })
  buildCommand?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'dist' })
  outputDirectory?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'npm start' })
  startCommand?: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 3000 })
  containerPort?: number | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'Dockerfile' })
  dockerfilePath?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: '/health' })
  healthCheckPath?: string | null;
}

export class UpsertVariableBodyDto {
  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'], example: 'LOCAL' })
  target!: 'LOCAL' | 'AWS';

  @ApiProperty({ type: String, example: 'API_BASE_URL' })
  key!: string;

  @ApiProperty({ type: Boolean, example: false })
  isSecret!: boolean;

  @ApiProperty({
    type: String,
    description: 'Write-only when isSecret is true; never returned in API responses or logs.',
    example: 'https://api.example.com',
  })
  value!: string;
}

export class PrepareDeploymentBodyDto {
  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'], example: 'LOCAL' })
  target!: 'LOCAL' | 'AWS';

  @ApiProperty({ type: String, example: 'prep-20261211-001' })
  idempotencyKey!: string;
}

export class ApplicationConfigDocDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: String })
  projectId!: string;

  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'] })
  target!: 'LOCAL' | 'AWS';

  @ApiProperty({ type: Number })
  version!: number;

  @ApiProperty({ type: String, enum: ['REACT_VITE', 'NODE_SERVICE', 'DOCKERFILE'] })
  framework!: 'REACT_VITE' | 'NODE_SERVICE' | 'DOCKERFILE';

  @ApiProperty({ type: String })
  repoRoot!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  buildCommand!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  outputDirectory!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  startCommand!: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  containerPort!: number | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  dockerfilePath!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  healthCheckPath!: string | null;

  @ApiProperty({ type: String })
  updatedAt!: string;
}

export class ProjectVariableDocDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: String })
  projectId!: string;

  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'] })
  target!: 'LOCAL' | 'AWS';

  @ApiProperty({ type: String })
  key!: string;

  @ApiProperty({ type: Boolean })
  isSecret!: boolean;

  @ApiPropertyOptional({ type: String, nullable: true })
  value!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  maskedValue!: string | null;

  @ApiProperty({ type: Number })
  version!: number;

  @ApiProperty({ type: String })
  updatedAt!: string;
}

export class ProjectConfigWorkspaceDocDto {
  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'] })
  target!: 'LOCAL' | 'AWS';

  @ApiPropertyOptional({ type: () => ApplicationConfigDocDto, nullable: true })
  config!: ApplicationConfigDocDto | null;

  @ApiProperty({ type: () => [ProjectVariableDocDto] })
  variables!: ProjectVariableDocDto[];
}

export class PreparedVariableRefDocDto {
  @ApiProperty({ type: String })
  key!: string;

  @ApiProperty({ type: Boolean })
  isSecret!: boolean;

  @ApiProperty({ type: Number })
  version!: number;
}

export class PreparedConfigSnapshotDocDto {
  @ApiProperty({ type: String, enum: ['REACT_VITE', 'NODE_SERVICE', 'DOCKERFILE'] })
  framework!: 'REACT_VITE' | 'NODE_SERVICE' | 'DOCKERFILE';

  @ApiProperty({ type: String })
  repoRoot!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  buildCommand!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  outputDirectory!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  startCommand!: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  containerPort!: number | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  dockerfilePath!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  healthCheckPath!: string | null;
}

export class PreparedDeploymentDocDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: String })
  projectId!: string;

  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'] })
  target!: 'LOCAL' | 'AWS';

  @ApiProperty({ type: String, enum: ['PREPARED'] })
  status!: 'PREPARED';

  @ApiProperty({ type: String })
  githubRepoId!: string;

  @ApiProperty({ type: String })
  repoFullName!: string;

  @ApiProperty({ type: String })
  branch!: string;

  @ApiProperty({ type: String })
  commitSha!: string;

  @ApiProperty({ type: Number })
  configVersion!: number;

  @ApiProperty({ type: () => PreparedConfigSnapshotDocDto })
  configSnapshot!: PreparedConfigSnapshotDocDto;

  @ApiProperty({ type: () => [PreparedVariableRefDocDto] })
  variableRefs!: PreparedVariableRefDocDto[];

  @ApiProperty({ type: String })
  createdAt!: string;
}

export class PreparedDeploymentListDocDto {
  @ApiProperty({ type: () => [PreparedDeploymentDocDto] })
  deployments!: PreparedDeploymentDocDto[];
}

export class QueueDeploymentBodyDto {
  @ApiProperty({
    type: String,
    format: 'uuid',
    example: '22222222-2222-4222-8222-222222222222',
  })
  preparedDeploymentId!: string;

  @ApiProperty({ type: String, example: 'queue-20261216-001' })
  idempotencyKey!: string;

  @ApiPropertyOptional({ type: Boolean, default: true })
  autoStartBuild?: boolean;
}

export class StartBuildBodyDto {
  @ApiPropertyOptional({ type: String, example: 'build-20261216-001' })
  idempotencyKey?: string;
}

export class TrustedRepositoryBodyDto {
  @ApiProperty({ type: String, example: 'Scorpion950/DeployForge' })
  repoFullName!: string;

  @ApiPropertyOptional({ type: String, example: 'Trusted sample platform repo' })
  notes?: string;
}

export class RetryDeploymentRunBodyDto {
  @ApiProperty({ type: String, example: 'retry-20261216-001' })
  idempotencyKey!: string;
}

export class DeploymentHandoffSummaryDocDto {
  @ApiProperty({ type: String, enum: ['READY_FOR_BUILD'] })
  handoffStatus!: 'READY_FOR_BUILD';

  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'] })
  target!: 'LOCAL' | 'AWS';

  @ApiProperty({ type: String, enum: ['REACT_VITE', 'NODE_SERVICE', 'DOCKERFILE'] })
  framework!: 'REACT_VITE' | 'NODE_SERVICE' | 'DOCKERFILE';

  @ApiProperty({ type: String })
  repoFullName!: string;

  @ApiProperty({ type: String })
  branch!: string;

  @ApiProperty({ type: String })
  commitSha!: string;

  @ApiProperty({ type: Number })
  configVersion!: number;

  @ApiProperty({ type: Number })
  variableCount!: number;

  @ApiProperty({ type: Number })
  secretRefCount!: number;

  @ApiProperty({ type: Boolean })
  installationVerified!: boolean;

  @ApiProperty({ type: Boolean })
  commitVerified!: boolean;

  @ApiProperty({ type: String })
  validatedAt!: string;
}

export class DeploymentRunDocDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: String })
  projectId!: string;

  @ApiProperty({ type: String })
  preparedDeploymentId!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  retryOfRunId!: string | null;

  @ApiProperty({ type: String, enum: ['LOCAL', 'AWS'] })
  target!: 'LOCAL' | 'AWS';

  @ApiProperty({
    type: String,
    enum: [...DEPLOYMENT_RUN_STATUS_VALUES],
  })
  status!: string;

  @ApiProperty({ type: String })
  githubRepoId!: string;

  @ApiProperty({ type: String })
  repoFullName!: string;

  @ApiProperty({ type: String })
  branch!: string;

  @ApiProperty({ type: String })
  commitSha!: string;

  @ApiProperty({ type: Number })
  configVersion!: number;

  @ApiProperty({ type: () => PreparedConfigSnapshotDocDto })
  configSnapshot!: PreparedConfigSnapshotDocDto;

  @ApiProperty({ type: () => [PreparedVariableRefDocDto] })
  variableRefs!: PreparedVariableRefDocDto[];

  @ApiProperty({ type: Number })
  attemptNumber!: number;

  @ApiProperty({ type: Number })
  maxAttempts!: number;

  @ApiPropertyOptional({ type: String, nullable: true })
  cancelRequestedAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  failureCode!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  failureMessage!: string | null;

  @ApiPropertyOptional({ type: Boolean, nullable: true })
  failureRetryable!: boolean | null;

  @ApiPropertyOptional({ type: () => DeploymentHandoffSummaryDocDto, nullable: true })
  handoffSummary!: DeploymentHandoffSummaryDocDto | null;

  @ApiProperty({ type: String })
  queuedAt!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  startedAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  readyForBuildAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  finishedAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  cancelledAt!: string | null;

  @ApiProperty({ type: String })
  createdAt!: string;

  @ApiProperty({ type: String })
  updatedAt!: string;
}

export class DeploymentEventDocDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: Number })
  seq!: number;

  @ApiProperty({ type: String })
  deploymentRunId!: string;

  @ApiProperty({ type: String })
  type!: string;

  @ApiProperty({ type: String, enum: ['INFO', 'WARN', 'ERROR'] })
  level!: 'INFO' | 'WARN' | 'ERROR';

  @ApiProperty({
    type: String,
    enum: [...DEPLOYMENT_RUN_STATUS_VALUES],
  })
  status!: string;

  @ApiProperty({ type: Number })
  attemptNumber!: number;

  @ApiProperty({ type: String })
  message!: string;

  @ApiPropertyOptional({ type: Object, nullable: true })
  metadata!: Record<string, unknown> | null;

  @ApiProperty({ type: String })
  createdAt!: string;
}

export class DeploymentRunListDocDto {
  @ApiProperty({ type: () => [DeploymentRunDocDto] })
  runs!: DeploymentRunDocDto[];
}

export class DeploymentRunDetailDocDto {
  @ApiProperty({ type: () => DeploymentRunDocDto })
  run!: DeploymentRunDocDto;

  @ApiProperty({ type: () => [DeploymentEventDocDto] })
  events!: DeploymentEventDocDto[];

  @ApiProperty({ type: [Object] })
  stages!: unknown[];

  @ApiProperty({ type: [Object] })
  buildAttempts!: unknown[];

  @ApiPropertyOptional({ type: Object, nullable: true })
  latestArtifact!: unknown | null;

  @ApiPropertyOptional({ type: Object, nullable: true })
  latestScan!: unknown | null;

  @ApiProperty({ type: [Object] })
  logs!: unknown[];
}

export class BuildServiceStatusDocDto {
  @ApiProperty({ type: Boolean })
  jenkinsConfigured!: boolean;

  @ApiProperty({ type: Boolean })
  jenkinsAvailable!: boolean;

  @ApiProperty({ type: String })
  jenkinsMessage!: string;

  @ApiProperty({ type: Boolean })
  registryAvailable!: boolean;

  @ApiProperty({ type: Boolean })
  buildkitConfigured!: boolean;

  @ApiPropertyOptional({ type: Boolean })
  executionAuthorizedForRepo?: boolean;

  @ApiPropertyOptional({ type: String, nullable: true })
  executionPolicyReason?: string | null;

  @ApiProperty({ type: [String] })
  trustedRepositories!: string[];
}
