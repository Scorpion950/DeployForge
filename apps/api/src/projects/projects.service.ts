import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  AppRuntimeState,
  InfraEnvironmentStatus,
  InfraOperationStatus,
  Prisma,
  RuntimeOperationStatus,
  type Project,
} from '@deployforge/database';
import {
  type CreateProjectInput,
  type ProjectDto,
  redactSensitiveText,
  slugifyProjectName,
  type UpdateProjectInput,
} from '@deployforge/contracts';
import { DeployTarget } from '@deployforge/database';
import { PrismaService } from '../prisma/prisma.service';

const UuidSchema = z.string().uuid();

@Injectable()
export class ProjectsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  toProjectDto(project: Project): ProjectDto {
    return {
      id: project.id,
      ownerId: project.ownerId,
      name: project.name,
      slug: project.slug,
      description: project.description,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
    };
  }

  async findAllForOwner(ownerId: string): Promise<ProjectDto[]> {
    const projects = await this.prisma.project.findMany({
      where: { ownerId },
      orderBy: { updatedAt: 'desc' },
      include: {
        repository: {
          select: { fullName: true, selectedBranch: true },
        },
        runtimes: {
          select: {
            target: true,
            observedState: true,
            healthStatus: true,
            activeCommitSha: true,
            activeReleaseMarker: true,
            applicationUrl: true,
            reachabilityStatus: true,
            lastErrorMessage: true,
            updatedAt: true,
          },
        },
        deploymentRuns: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            failureMessage: true,
            target: true,
          },
        },
      },
    });

    return projects.map((project) => {
      const localRt = project.runtimes.find((r) => r.target === DeployTarget.LOCAL) ?? null;
      const awsRt = project.runtimes.find((r) => r.target === DeployTarget.AWS) ?? null;
      const primaryRt =
        (awsRt && awsRt.observedState === AppRuntimeState.RUNNING ? awsRt : null) ??
        localRt ??
        awsRt ??
        null;
      const latestRun = project.deploymentRuns[0] ?? null;
      const rawFailure =
        primaryRt?.lastErrorMessage ||
        (latestRun && (latestRun.status === 'FAILED' || latestRun.status === 'TIMED_OUT')
          ? latestRun.failureMessage
          : null) ||
        null;

      return {
        ...this.toProjectDto(project),
        summary: {
          activeTarget: primaryRt?.target ?? latestRun?.target ?? null,
          observedState: primaryRt?.observedState ?? null,
          healthStatus: primaryRt?.healthStatus ?? null,
          servingShortSha: primaryRt?.activeCommitSha
            ? primaryRt.activeCommitSha.slice(0, 7)
            : null,
          servingReleaseMarker: primaryRt?.activeReleaseMarker ?? null,
          applicationUrl: primaryRt?.applicationUrl ?? null,
          reachabilityStatus: primaryRt?.reachabilityStatus ?? null,
          latestRunStatus: latestRun?.status ?? null,
          latestRunId: latestRun?.id ?? null,
          latestFailureSummary: rawFailure ? redactSensitiveText(rawFailure).slice(0, 180) : null,
          repoFullName: project.repository?.fullName ?? null,
          branch: project.repository?.selectedBranch ?? null,
        },
      };
    });
  }

  async createForOwner(ownerId: string, input: CreateProjectInput): Promise<ProjectDto> {
    const name = input.name.trim();
    const description = (input.description ?? '').trim();
    const baseSlug = slugifyProjectName(name);

    try {
      const created = await this.prisma.project.create({
        data: {
          ownerId,
          name,
          slug: baseSlug,
          description,
        },
      });
      return this.toProjectDto(created);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'PROJECT_ALREADY_EXISTS',
          message: 'You already have a project with that name or slug.',
        });
      }
      throw error;
    }
  }

  async findOneForOwner(ownerId: string, projectId: string): Promise<ProjectDto> {
    if (!UuidSchema.safeParse(projectId).success) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    const project = await this.prisma.project.findFirst({
      where: { id: projectId, ownerId },
    });

    if (!project) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    return this.toProjectDto(project);
  }

  async updateForOwner(
    ownerId: string,
    projectId: string,
    input: UpdateProjectInput,
  ): Promise<ProjectDto> {
    if (!UuidSchema.safeParse(projectId).success) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    const existing = await this.prisma.project.findFirst({
      where: { id: projectId, ownerId },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    const nextSlug = input.name !== undefined ? slugifyProjectName(nextName) : existing.slug;
    const nextDescription =
      input.description !== undefined ? input.description.trim() : existing.description;

    try {
      const updated = await this.prisma.project.update({
        where: { id: existing.id },
        data: {
          name: nextName,
          slug: nextSlug,
          description: nextDescription,
        },
      });
      return this.toProjectDto(updated);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'PROJECT_ALREADY_EXISTS',
          message: 'You already have another project with that name or slug.',
        });
      }
      throw error;
    }
  }

  async deleteForOwner(ownerId: string, projectId: string): Promise<void> {
    if (!UuidSchema.safeParse(projectId).success) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    const existing = await this.prisma.project.findFirst({
      where: { id: projectId, ownerId },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }

    const activeRuntime = await this.prisma.applicationRuntime.findFirst({
      where: {
        projectId,
        OR: [
          {
            observedState: {
              in: [
                AppRuntimeState.DEPLOYING,
                AppRuntimeState.STARTING,
                AppRuntimeState.HEALTH_CHECKING,
                AppRuntimeState.ROUTING,
                AppRuntimeState.RUNNING,
                AppRuntimeState.STOPPED,
                AppRuntimeState.UNHEALTHY,
              ],
            },
          },
          { currentContainerId: { not: null } },
        ],
      },
      select: { id: true, observedState: true },
    });

    const activeOperation = await this.prisma.runtimeOperation.findFirst({
      where: {
        projectId,
        status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
      },
      select: { id: true, type: true },
    });

    if (activeRuntime || activeOperation) {
      throw new ConflictException({
        code: 'PROJECT_HAS_ACTIVE_RUNTIME',
        message:
          'Remove any active or stopped application runtime (Local or AWS) cleanly before deleting this project so no orphaned containers, remote processes, or routes remain.',
      });
    }

    const activeInfra = await this.prisma.infraEnvironment.findFirst({
      where: {
        projectId,
        status: {
          in: [
            InfraEnvironmentStatus.VALIDATING,
            InfraEnvironmentStatus.PLANNING,
            InfraEnvironmentStatus.AWAITING_APPROVAL,
            InfraEnvironmentStatus.APPLYING,
            InfraEnvironmentStatus.VERIFYING,
            InfraEnvironmentStatus.READY,
            InfraEnvironmentStatus.DRIFTED,
            InfraEnvironmentStatus.DESTROYING,
            InfraEnvironmentStatus.NEEDS_RECONCILIATION,
          ],
        },
      },
      select: { id: true, status: true },
    });

    const activeInfraOp = await this.prisma.infraOperation.findFirst({
      where: {
        projectId,
        status: { in: [InfraOperationStatus.QUEUED, InfraOperationStatus.IN_PROGRESS] },
      },
      select: { id: true },
    });

    if (activeInfra || activeInfraOp) {
      throw new ConflictException({
        code: 'PROJECT_HAS_ACTIVE_INFRASTRUCTURE',
        message:
          'Run and execute an approved Destroy plan before deleting this project so no managed AWS infrastructure is orphaned.',
      });
    }

    await this.prisma.project.deleteMany({
      where: { id: projectId, ownerId },
    });
  }
}
