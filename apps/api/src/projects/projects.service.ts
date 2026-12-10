import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import { Prisma, type Project } from '@deployforge/database';
import {
  type CreateProjectInput,
  type ProjectDto,
  slugifyProjectName,
  type UpdateProjectInput,
} from '@deployforge/contracts';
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
    });
    return projects.map((project) => this.toProjectDto(project));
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

    const result = await this.prisma.project.deleteMany({
      where: { id: projectId, ownerId },
    });

    if (result.count === 0) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project not found.',
      });
    }
  }
}
