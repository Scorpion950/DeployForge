import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateProjectBodyDto {
  @ApiProperty({ type: String, example: 'Sample Web App', minLength: 2, maxLength: 80 })
  name!: string;

  @ApiPropertyOptional({
    type: String,
    example: 'Node.js container service behind Nginx',
    maxLength: 1000,
  })
  description?: string;
}

export class UpdateProjectBodyDto {
  @ApiPropertyOptional({ type: String, example: 'Sample Web App v2', minLength: 2, maxLength: 80 })
  name?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'Updated deployment configuration description',
    maxLength: 1000,
  })
  description?: string;
}

export class ProjectResponseDocDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: String })
  ownerId!: string;

  @ApiProperty({ type: String })
  name!: string;

  @ApiProperty({ type: String })
  slug!: string;

  @ApiProperty({ type: String })
  description!: string;

  @ApiProperty({ type: String })
  createdAt!: string;

  @ApiProperty({ type: String })
  updatedAt!: string;
}

export class ProjectListDocDto {
  @ApiProperty({ type: () => [ProjectResponseDocDto] })
  projects!: ProjectResponseDocDto[];
}
