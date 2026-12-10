import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  type CreateProjectInput,
  CreateProjectSchema,
  type MessageResponseDto,
  type ProjectDto,
  type ProjectListResponseDto,
  type UpdateProjectInput,
  UpdateProjectSchema,
} from '@deployforge/contracts';
import type { RequestWithAuth } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import {
  CreateProjectBodyDto,
  ProjectListDocDto,
  ProjectResponseDocDto,
  UpdateProjectBodyDto,
} from './projects.dtos';
import { ProjectsService } from './projects.service';

@ApiTags('Projects')
@Controller('projects')
@UseGuards(SessionAuthGuard)
export class ProjectsController {
  constructor(@Inject(ProjectsService) private readonly projectsService: ProjectsService) {}

  @Get()
  @ApiOperation({ summary: 'List projects owned by the authenticated user' })
  @ApiOkResponse({ type: ProjectListDocDto })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  async list(@Req() request: RequestWithAuth): Promise<ProjectListResponseDto> {
    const projects = await this.projectsService.findAllForOwner(request.currentUser!.id);
    return { projects };
  }

  @Post()
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new project owned by the authenticated user' })
  @ApiBody({ type: CreateProjectBodyDto })
  @ApiCreatedResponse({ type: ProjectResponseDocDto })
  @ApiBadRequestResponse({ description: 'Invalid project payload' })
  @ApiConflictResponse({ description: 'Duplicate project name or slug for this owner' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  async create(
    @Req() request: RequestWithAuth,
    @Body(new ZodValidationPipe(CreateProjectSchema)) body: CreateProjectInput,
  ): Promise<ProjectDto> {
    return this.projectsService.createForOwner(request.currentUser!.id, body);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single project owned by the authenticated user' })
  @ApiOkResponse({ type: ProjectResponseDocDto })
  @ApiNotFoundResponse({ description: 'Project not found' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  async findOne(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<ProjectDto> {
    return this.projectsService.findOneForOwner(request.currentUser!.id, id);
  }

  @Patch(':id')
  @UseGuards(CsrfGuard)
  @ApiOperation({ summary: 'Update a project owned by the authenticated user' })
  @ApiBody({ type: UpdateProjectBodyDto })
  @ApiOkResponse({ type: ProjectResponseDocDto })
  @ApiBadRequestResponse({ description: 'Invalid project update payload' })
  @ApiNotFoundResponse({ description: 'Project not found' })
  @ApiConflictResponse({ description: 'Duplicate project name or slug for this owner' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  async update(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateProjectSchema)) body: UpdateProjectInput,
  ): Promise<ProjectDto> {
    return this.projectsService.updateForOwner(request.currentUser!.id, id, body);
  }

  @Delete(':id')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a project owned by the authenticated user' })
  @ApiOkResponse({ description: 'Project deleted' })
  @ApiNotFoundResponse({ description: 'Project not found' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  async remove(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<MessageResponseDto> {
    await this.projectsService.deleteForOwner(request.currentUser!.id, id);
    return { message: 'Project deleted.' };
  }
}
