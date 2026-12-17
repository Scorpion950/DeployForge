import type {
  EcrImageInventoryItemDto,
  EcrImageInventoryResponseDto,
} from '@deployforge/contracts';
import type { PrismaClient } from '@deployforge/database';
import type { CommandRunner } from './command-runner';
import type { AwsRuntimeWorkerConfig } from './config';
import { verifyAwsRuntimeSession } from './aws-session';

export async function listEcrImageInventory(params: {
  prisma: PrismaClient;
  config: AwsRuntimeWorkerConfig;
  runner: CommandRunner;
  projectId: string;
  infraEnvironmentId: string;
}): Promise<EcrImageInventoryResponseDto> {
  const { prisma, config, runner, projectId, infraEnvironmentId } = params;
  const env = await prisma.infraEnvironment.findUniqueOrThrow({
    where: { id: infraEnvironmentId },
  });
  const observed = env.observedResources as {
    ecrRepositoryName?: string | null;
    ecrRepositoryUrl?: string | null;
  } | null;
  if (!observed?.ecrRepositoryName || !observed.ecrRepositoryUrl) {
    throw new Error('No managed ECR repository is provisioned for this environment.');
  }

  const session = await verifyAwsRuntimeSession({
    runner,
    config,
    region: env.verifiedRegion || env.region,
    expectedAccountId: env.verifiedAccountId || env.accountId,
  });

  const descRes = await runner.exec(
    config.awsBin,
    [
      'ecr',
      'describe-images',
      '--region',
      session.region,
      '--repository-name',
      observed.ecrRepositoryName,
      '--output',
      'json',
    ],
    { env: session.scopedAwsEnv, timeoutMs: 25_000 },
  );
  if (descRes.exitCode !== 0) {
    throw new Error(`Failed to describe ECR images: ${descRes.stderr.slice(0, 200)}`);
  }

  const ecrData = JSON.parse(descRes.stdout) as {
    imageDetails?: Array<{
      imageDigest?: string;
      imageTags?: string[];
      imagePushedAt?: string;
      imageSizeInBytes?: number;
    }>;
  };

  const [runtime, publications, eligibleReleases] = await Promise.all([
    prisma.applicationRuntime.findUnique({
      where: { projectId_target: { projectId, target: 'AWS' } },
    }),
    prisma.awsArtifactPublication.findMany({
      where: { infraEnvironmentId },
      include: { artifact: { select: { commitSha: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.deploymentRelease.findMany({
      where: {
        projectId,
        target: 'AWS',
        rollbackEligibility: 'ELIGIBLE',
        status: { in: ['ACTIVE', 'RETAINED', 'ROLLED_BACK'] },
      },
      select: { id: true, generation: true, imageDigest: true },
    }),
  ]);

  const activeDigest = runtime?.activeImageDigest?.toLowerCase() ?? null;
  const protectedReleaseDigests = new Set(
    eligibleReleases.map((r) => r.imageDigest.toLowerCase()),
  );
  const priorRecoveryDigest =
    publications.find((p) => p.destinationDigest.toLowerCase() !== activeDigest)?.destinationDigest.toLowerCase() ??
    null;

  const pubByDigest = new Map<string, (typeof publications)[number]>();
  for (const pub of publications) {
    const key = pub.destinationDigest.toLowerCase();
    if (!pubByDigest.has(key)) {
      pubByDigest.set(key, pub);
    }
  }

  const images: EcrImageInventoryItemDto[] = (ecrData.imageDetails ?? [])
    .filter((d) => typeof d.imageDigest === 'string' && d.imageDigest.length > 0)
    .map((detail) => {
      const digest = detail.imageDigest!;
      const lower = digest.toLowerCase();
      const pub = pubByDigest.get(lower);

      const isActive =
        activeDigest === lower &&
        runtime !== null &&
        runtime.observedState !== 'REMOVED' &&
        runtime.observedState !== 'NOT_DEPLOYED';
      const isRecovery =
        !isActive &&
        (protectedReleaseDigests.has(lower) ||
          (priorRecoveryDigest === lower && runtime !== null && runtime.observedState === 'RUNNING'));

      const ownership = isActive
        ? 'ACTIVE_RUNTIME'
        : isRecovery
          ? 'PRIOR_RECOVERY'
          : pub
            ? 'OWNED_RETAINED'
            : 'UNRECOGNIZED';

      return {
        imageDigest: digest,
        imageTags: detail.imageTags ?? [],
        pushedAt: detail.imagePushedAt ?? null,
        imageSizeBytes: detail.imageSizeInBytes ?? 0,
        ownership,
        protected: isActive || isRecovery,
        protectionReason: isActive
          ? 'Referenced by the active AWS application runtime; remove or redeploy before deleting.'
          : isRecovery
            ? 'Retained for verified rollback recovery; retire the release rollback eligibility before deleting.'
            : null,
        publicationId: pub?.id ?? null,
        artifactId: pub?.artifactId ?? null,
        commitSha: pub?.artifact.commitSha ?? null,
      };
    });

  return {
    repositoryName: observed.ecrRepositoryName,
    repositoryUrl: observed.ecrRepositoryUrl,
    images,
    checkedAt: new Date().toISOString(),
  };
}

export async function deleteReviewedEcrImages(params: {
  prisma: PrismaClient;
  config: AwsRuntimeWorkerConfig;
  runner: CommandRunner;
  projectId: string;
  infraEnvironmentId: string;
  imageDigests: string[];
  confirmRepositoryName: string;
}): Promise<{ deletedDigests: string[]; inventory: EcrImageInventoryResponseDto }> {
  const inventory = await listEcrImageInventory(params);
  if (params.confirmRepositoryName !== inventory.repositoryName) {
    throw new Error(
      `Confirmation repository name does not match "${inventory.repositoryName}".`,
    );
  }

  const byDigest = new Map(inventory.images.map((img) => [img.imageDigest.toLowerCase(), img]));
  const requestedSet = Array.from(new Set(params.imageDigests.map((d) => d.trim())));
  for (const digest of requestedSet) {
    const match = byDigest.get(digest.toLowerCase());
    if (!match) {
      throw new Error(`Image digest ${digest} is not present in ${inventory.repositoryName}.`);
    }
    if (match.protected) {
      throw new Error(
        `Refused to delete protected image ${digest}: ${match.protectionReason}`,
      );
    }
  }

  const env = await params.prisma.infraEnvironment.findUniqueOrThrow({
    where: { id: params.infraEnvironmentId },
  });
  const session = await verifyAwsRuntimeSession({
    runner: params.runner,
    config: params.config,
    region: env.verifiedRegion || env.region,
    expectedAccountId: env.verifiedAccountId || env.accountId,
  });

  const imageIdArgs = requestedSet.map((d) => `imageDigest=${d}`);
  const delRes = await params.runner.exec(
    params.config.awsBin,
    [
      'ecr',
      'batch-delete-image',
      '--region',
      session.region,
      '--repository-name',
      inventory.repositoryName,
      '--image-ids',
      ...imageIdArgs,
      '--output',
      'json',
    ],
    { env: session.scopedAwsEnv, timeoutMs: 25_000 },
  );
  if (delRes.exitCode !== 0) {
    throw new Error(`ECR batch-delete-image failed: ${delRes.stderr.slice(0, 240)}`);
  }

  await params.prisma.awsArtifactPublication.updateMany({
    where: {
      infraEnvironmentId: params.infraEnvironmentId,
      destinationDigest: { in: requestedSet },
    },
    data: { status: 'DELETED' },
  });

  const updatedInventory = await listEcrImageInventory(params);
  return {
    deletedDigests: requestedSet,
    inventory: updatedInventory,
  };
}
