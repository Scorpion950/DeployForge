import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaClient as GeneratedPrismaClient } from './generated/prisma/client.js';

export type DeployForgePrismaClientOptions = Omit<
  ConstructorParameters<typeof GeneratedPrismaClient>[0],
  'adapter'
> & {
  connectionString?: string;
  datasourceUrl?: string;
  datasources?: {
    db?: {
      url?: string;
    };
  };
};

export class PrismaClient extends GeneratedPrismaClient {
  private readonly dfPool: Pool;

  constructor(options: DeployForgePrismaClientOptions = {}) {
    const { connectionString, datasourceUrl, datasources, ...prismaOptions } = options;
    const resolvedUrl =
      connectionString ??
      datasourceUrl ??
      datasources?.db?.url ??
      process.env.DATABASE_URL;

    if (!resolvedUrl) {
      throw new Error('DATABASE_URL is required to initialize PrismaClient.');
    }

    const pool = new Pool({ connectionString: resolvedUrl });
    const adapter = new PrismaPg(pool);
    super({
      ...(prismaOptions as Record<string, unknown>),
      adapter,
    });
    this.dfPool = pool;
  }

  override async $disconnect(): Promise<void> {
    try {
      await super.$disconnect();
    } finally {
      await this.dfPool.end();
    }
  }
}

export {
  AppFramework,
  AppRuntimeState,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  AutomationTriggerStatus,
  BuildLogLevel,
  BuildStageName,
  BuildStageStatus,
  DeploymentEventLevel,
  DeploymentOutboxStatus,
  DeploymentReleaseSource,
  DeploymentReleaseStatus,
  DeploymentRunStatus,
  DeployTarget,
  InfraEnvironmentStatus,
  InfraOperationStatus,
  InfraOperationType,
  InfraPlanApprovalStatus,
  InfraPlanIntent,
  InfraProvider,
  MetricScope,
  MetricSource,
  NotificationCategory,
  NotificationSeverity,
  PreparedDeploymentStatus,
  Prisma,
  Role,
  RollbackEligibility,
  RuntimeDesiredState,
  RuntimeHealthStatus,
  RuntimeOperationStatus,
  RuntimeOperationType,
  RuntimeSlot,
  VulnerabilityPolicyOutcome,
  WebhookDeliveryOutcome,
} from './generated/prisma/client.js';

export type {
  ApplicationConfig,
  ApiRequestMetricBucket,
  ApplicationRuntime,
  AuditLog,
  AwsArtifactPublication,
  BuildArtifact,
  BuildAttempt,
  BuildLogEntry,
  BuildStage,
  DeploymentEvent,
  DeploymentOutbox,
  DeploymentRelease,
  DeploymentRun,
  GitHubConnection,
  GitHubOAuthState,
  GitHubWebhookDelivery,
  InfraEnvironment,
  InfraOperation,
  InfraOperationEvent,
  InfraPlan,
  PendingAwsDeployment,
  PreparedDeployment,
  Project,
  ProjectAutomationRule,
  ProjectMetricSample,
  ProjectRepository,
  ProjectVariable,
  ProjectVariableRevision,
  RuntimeLogEntry,
  RuntimeOperation,
  RuntimeOperationEvent,
  Session,
  TrustedRepository,
  User,
  UserNotification,
  VulnerabilityScanResult,
  WebhookDeploymentIntent,
} from './generated/prisma/client.js';
